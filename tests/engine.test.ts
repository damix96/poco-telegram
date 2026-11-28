import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { BatteryTracker } from "../src/core/battery";
import { markdownToTelegramHtml } from "../src/core/format";
import {
  discoverIntercomFromHa,
  IntercomDiscovery,
  matchCameraForRingEvent,
} from "../src/core/intercom-discovery";
import { act, formatZodError, SchemaBuilder, UiSchemaSchema } from "../src/core/schema";
import { UiStore } from "../src/core/store";
import {
  buildAskTemplate,
  buildCarouselTemplate,
  buildControlsTemplate,
  buildIntercomTemplate,
  resolveTemplate,
} from "../src/templates";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SchemaBuilder & Zod validation", () => {
  test("builds valid multi-view schema with carousel and actions", () => {
    const schema = SchemaBuilder.create()
      .meta("custom_demo", { foo: "bar" })
      .ttl(3600)
      .view("main", {
        text: "Welcome",
        buttons: [
          [
            { key: "open_gal", label: "Gallery", action: act.goto("gallery") },
            {
              key: "toggle_light",
              label: "Light",
              action: act.ha("light", "toggle", {
                target: { entity_id: "light.kitchen" },
                refresh: true,
              }),
            },
          ],
          [
            {
              key: "ask_ai",
              label: "Summarize",
              action: act.ask("Summarize today's events", { once: true }),
            },
          ],
        ],
      })
      .carousel("gallery", {
        title: "Snapshots",
        items: [
          {
            media: { type: "photo", source: "/tmp/a.jpg" },
            caption: "First",
            buttons: [[{ key: "item_ask", label: "Inspect", action: act.ask("Who is this?") }]],
          },
          {
            media: { type: "photo", source: "/tmp/b.jpg" },
            caption: "Second",
          },
        ],
        footerButtons: [[{ key: "go_back", label: "Back", action: act.back() }]],
      })
      .start("main")
      .build();

    expect(schema.version).toBe(1);
    expect(schema.start).toBe("main");
    expect(schema.ttlSeconds).toBe(3600);
    expect(schema.templateName).toBe("custom_demo");
    expect(Object.keys(schema.views)).toEqual(["main", "gallery"]);
    expect(schema.views.gallery?.kind).toBe("carousel");
  });

  test("prevents duplicate view names at runtime", () => {
    const builder = SchemaBuilder.create().view("home", { text: "Home" });
    expect(() => {
      // @ts-expect-error compile-time VIEW_ALREADY_EXISTS guard
      builder.view("home", { text: "Duplicate" });
    }).toThrow(/already registered/i);
  });

  test("rejects broken goto targets and missing start view with clear Zod errors", () => {
    const res = UiSchemaSchema.safeParse({
      version: 1,
      start: "nonexistent",
      views: {
        main: {
          kind: "view",
          text: "Hi",
          buttons: [
            [
              {
                key: "bad_goto",
                label: "Broken",
                action: { type: "goto", view: "ghost_view" },
              },
            ],
          ],
        },
      },
    });

    expect(res.success).toBe(false);
    if (!res.success) {
      const formatted = formatZodError(res.error);
      expect(formatted).toContain("nonexistent");
      expect(formatted).toContain("ghost_view");
    }
  });

  test("rejects duplicate button keys within a view and carousel item/footer collisions", () => {
    const res = UiSchemaSchema.safeParse({
      version: 1,
      start: "gal",
      views: {
        gal: {
          kind: "carousel",
          items: [
            {
              media: { type: "photo", source: "file_1" },
              buttons: [[{ key: "dup", label: "A", action: { type: "back" } }]],
            },
          ],
          footerButtons: [[{ key: "dup", label: "B", action: { type: "back" } }]],
        },
      },
    });

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(formatZodError(res.error)).toContain("collides with footerButtons");
    }
  });

  test("infers kind automatically when omitted in raw JSON", () => {
    const parsed = UiSchemaSchema.parse({
      start: "a",
      views: {
        a: { text: "Hello" },
        b: {
          items: [{ media: { type: "photo", source: "https://example.com/1.jpg" } }],
        },
      },
    });

    expect(parsed.views.a?.kind).toBe("view");
    expect(parsed.views.b?.kind).toBe("carousel");
  });
});

describe("UiStore (bun:sqlite)", () => {
  test("saves, retrieves, updates sessions, caches file_ids, and enforces TTL", () => {
    const store = new UiStore(":memory:");
    const schema = buildAskTemplate({
      question: "Continue?",
      options: [{ label: "Yes", prompt: "Yes, continue" }],
    });

    const baseNow = 1_700_000_000_000;
    store.saveSession({
      uid: "abcd1234",
      chatId: "-100123456",
      messageId: 42,
      msgKind: "text",
      schema,
      currentView: "question",
      ttlMs: 1000,
      nowMs: baseNow,
    });

    const active = store.getSession("abcd1234", baseNow + 500);
    expect(active).not.toBeNull();
    expect(active?.messageId).toBe(42);
    expect(active?.currentView).toBe("question");

    // Update history & consumed keys
    const updated = store.updateSession(
      "abcd1234",
      {
        history: [{ view: "question", carouselIndex: 0 }],
        consumedKeys: ["opt_0"],
      },
      baseNow + 500,
    );
    expect(updated?.consumedKeys).toEqual(["opt_0"]);
    expect(updated?.history.length).toBe(1);

    // file_id cache & kv store
    store.setCachedFileId("/tmp/snap.jpg", "photo", "AgACAgIAAxk...");
    expect(store.getCachedFileId("/tmp/snap.jpg")).toBe("AgACAgIAAxk...");

    store.setKv("chat_id", "-100999");
    expect(store.getKv("chat_id")).toBe("-100999");

    // TTL expiry
    const expired = store.getSession("abcd1234", baseNow + 1500);
    expect(expired).toBeNull();
    expect(store.countSessions()).toBe(0);

    store.close();
  });

  test("cleanupExpired removes only expired rows", () => {
    const store = new UiStore(":memory:");
    const schema = buildAskTemplate({
      question: "Q",
      options: [{ label: "A", prompt: "A" }],
    });

    const t0 = 1_700_000_000_000;
    store.saveSession({
      uid: "old11111",
      chatId: "1",
      messageId: 1,
      msgKind: "text",
      schema,
      currentView: "question",
      ttlMs: 100,
      nowMs: t0,
    });
    store.saveSession({
      uid: "new22222",
      chatId: "1",
      messageId: 2,
      msgKind: "text",
      schema,
      currentView: "question",
      ttlMs: 10_000,
      nowMs: t0,
    });

    const removed = store.cleanupExpired(t0 + 500);
    expect(removed).toBe(1);
    expect(store.getSession("old11111", t0 + 500)).toBeNull();
    expect(store.getSession("new22222", t0 + 500)).not.toBeNull();

    store.close();
  });
});

describe("Templates", () => {
  test("ask template supports mixed prompt and HA options", () => {
    const schema = buildAskTemplate({
      question: "What next?",
      columns: 2,
      options: [
        { label: "Run AI", prompt: "Do the thing" },
        {
          label: "Toggle lamp",
          ha: { domain: "light", service: "toggle", target: { entity_id: "light.desk" } },
        },
      ],
    });

    const view = schema.views.question;
    expect(view?.kind).toBe("view");
    if (view?.kind === "view") {
      expect(view.buttons[0]?.length).toBe(2);
      expect(view.buttons[0]?.[0]?.action.type).toBe("ask");
      expect(view.buttons[0]?.[1]?.action.type).toBe("ha");
    }
  });

  test("carousel template validates items and builds gallery view", () => {
    const schema = buildCarouselTemplate({
      title: "Photos",
      items: [
        { media: { type: "photo", source: "https://example.com/1.jpg" }, caption: "One" },
        { media: { type: "video", source: "https://example.com/2.mp4" }, caption: "Two" },
      ],
    });

    expect(schema.start).toBe("gallery");
    const gal = schema.views.gallery;
    expect(gal?.kind).toBe("carousel");
    if (gal?.kind === "carousel") {
      expect(gal.items.length).toBe(2);
    }
  });

  test("intercom template includes auto-discovered unlock buttons and history carousel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poco-intercom-test-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "2026-01-01-1200.jpg"), "fake-jpg-1");
    writeFileSync(join(dir, "2026-01-01-1205.jpg"), "fake-jpg-2");

    const mockHa = {
      hasToken: () => true,
      getStates: async () => [
        {
          entity_id: "camera.front_door_station",
          state: "idle",
          attributes: { friendly_name: "Front Door" },
        },
        {
          entity_id: "camera.courtyard_intercom",
          state: "idle",
          attributes: { friendly_name: "Courtyard" },
        },
        {
          entity_id: "lock.front_door_lock",
          state: "locked",
          attributes: { friendly_name: "Front Entrance" },
        },
        {
          entity_id: "button.intercom_reject_call",
          state: "unknown",
          attributes: { friendly_name: "Reject Call" },
        },
      ],
      getServices: async () => [
        { domain: "hikconnect", services: { unlock_active: {} } },
      ],
      takeSnapshot: async () => {
        throw new Error("skip live snapshot in test");
      },
    };

    const cachePath = join(dir, "intercom-cache.json");
    const discovery = new IntercomDiscovery({
      ha: mockHa as never,
      cachePath,
      log: () => {},
    });

    const schema = await buildIntercomTemplate(
      { callerNote: "Delivery" },
      {
        ha: mockHa as never,
        discovery,
        defaultSnapshotsDir: dir,
        getBotUsername: () => "ExampleBot",
      },
    );

    expect(schema.start).toBe("ring");
    expect(schema.views.ring?.kind).toBe("view");
    if (schema.views.ring?.kind === "view") {
      const flatKeys = schema.views.ring.buttons.flat().map((b) => b.key);
      expect(flatKeys).toContain("open_active");
      expect(flatKeys).toContain("open_door_0");
      expect(flatKeys).toContain("snap_cam_0");
      expect(flatKeys).toContain("snap_cam_1");
      expect(flatKeys).toContain("reject_call");
      expect(flatKeys).toContain("open_live_ic");
    }
    expect(schema.views.history?.kind).toBe("carousel");
    if (schema.views.history?.kind === "carousel") {
      expect(schema.views.history.items.length).toBe(2);
    }
  });

  test("controls template builds live HA views and F1 system view", async () => {
    const mockHa = {
      hasToken: () => true,
      getStates: async () => [
        { entity_id: "light.living_room", state: "on", attributes: { friendly_name: "Зал" } },
        { entity_id: "switch.kettle", state: "off", attributes: { friendly_name: "Чайник" } },
        {
          entity_id: "switch.embedded_net_vis_auto_open",
          state: "on",
          attributes: { friendly_name: "Автооткрытие" },
        },
      ],
    };

    const schema = await buildControlsTemplate(
      { section: "main" },
      {
        ha: mockHa as never,
        getF1Status: () => ({
          batteryPercent: 62,
          batteryTempC: 33.4,
          chargeMin: 40,
          chargeMax: 80,
          pocoAssistOk: true,
        }),
      },
    );

    expect(schema.start).toBe("main");
    expect(Object.keys(schema.views)).toEqual([
      "main",
      "lights",
      "appliances",
      "intercom_cfg",
      "system",
    ]);
    if (schema.views.main?.kind === "view") {
      expect(schema.views.main.text).toContain("62%");
      expect(schema.views.main.text).toContain("1/1 вкл");
    }
  });

  test("resolveTemplate rejects unknown template names", async () => {
    await expect(resolveTemplate("does_not_exist")).rejects.toThrow(/Unknown template/i);
  });
});

describe("Config & IntercomDiscovery", () => {
  test("parses TELEGRAM_ALLOWED_USERS comma-separated numeric IDs and clean defaults", () => {
    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: "tok",
      TELEGRAM_ALLOWED_USERS: "100000001, 100000002 , ",
      TELEGRAM_BOT_USERNAME: "@ExampleBot",
      TELEGRAM_WEBAPP_URL: "https://example.com/webapp/",
    });
    expect(cfg.telegramAllowedUsers.size).toBe(2);
    expect(cfg.telegramAllowedUsers.has(100000001)).toBe(true);
    expect(cfg.telegramAllowedUsers.has(100000002)).toBe(true);
    expect(cfg.telegramAllowedUsers.has(12345)).toBe(false);
    expect(cfg.pocoAssistUrl).toBe("http://127.0.0.1:8140");
    expect(cfg.telegramBotUsername).toBe("ExampleBot");
    expect(cfg.telegramWebappUrl).toBe("https://example.com/webapp");
  });

  test("discovers intercom entities dynamically and falls back to available cameras", () => {
    const fallback = discoverIntercomFromHa([
      { entity_id: "camera.hallway", state: "idle", attributes: { friendly_name: "Hallway" } },
      { entity_id: "lock.main_gate", state: "locked", attributes: { friendly_name: "Main Gate" } },
      { entity_id: "sensor.intercom_call_status", state: "idle", attributes: {} },
    ]);
    expect(fallback.cameras.map((c) => c.entityId)).toEqual(["camera.hallway"]);
    expect(fallback.doors.map((d) => d.entityId)).toEqual(["lock.main_gate"]);
    expect(fallback.callSensorEntityId).toBe("sensor.intercom_call_status");
    expect(fallback.hasUnlockActiveService).toBe(false);

    const matched = matchCameraForRingEvent(fallback, { door_name: "Hallway" });
    expect(matched.camera?.entityId).toBe("camera.hallway");
    expect(matched.sourceLabel).toBe("Hallway");
  });
});

describe("BatteryTracker & Markdown formatting", () => {
  test("computes cycles, SOH, and detects faster drain today vs yesterday", () => {
    const tracker = new BatteryTracker(":memory:");
    const now = Date.now();
    const hr = 3_600_000;

    // Yesterday (30h..26h ago): discharge 4h at 5%/h (80% -> 60%, -180mA -> ~3600 mAh est = 90% SOH)
    for (let i = 0; i <= 16; i++) {
      const ts = now - 30 * hr + i * 15 * 60_000;
      const cap = Math.round(80 - (20 * i) / 16);
      tracker.recordSample({
        ts,
        capacity: cap,
        voltageMv: 3900,
        currentMa: -180,
        powerMw: 702,
        tempC: 31,
        status: "Discharging",
        chargeBehaviour: "inhibit-charge",
        designMah: 4000,
      });
    }

    // Charge 60% -> 80% (+20% = 0.2 cycles) to flush the discharge segment
    for (let i = 1; i <= 4; i++) {
      const ts = now - 26 * hr + i * 15 * 60_000;
      tracker.recordSample({
        ts,
        capacity: 60 + i * 5,
        voltageMv: 4100,
        currentMa: 800,
        powerMw: 3280,
        tempC: 35,
        status: "Charging",
        chargeBehaviour: "auto",
        designMah: 4000,
      });
    }

    // Today (4h..0h ago): discharge 4h at 10%/h (80% -> 40%, twice as fast!)
    for (let i = 0; i <= 16; i++) {
      const ts = now - 4 * hr + i * 15 * 60_000;
      const cap = Math.round(80 - (40 * i) / 16);
      tracker.recordSample({
        ts,
        capacity: cap,
        voltageMv: 3850,
        currentMa: -360,
        powerMw: 1386,
        tempC: 34,
        status: "Discharging",
        chargeBehaviour: "inhibit-charge",
        designMah: 4000,
      });
    }

    const report = tracker.getReport(now);
    expect(report.equivalentCycles).toBeCloseTo(0.2, 2);
    expect(report.latestSohPct).toBeGreaterThan(80);
    expect(report.latestSohPct).toBeLessThan(100);
    expect(report.todayDrainPctPerHr).toBeGreaterThan(8);
    expect(report.yesterdayDrainPctPerHr).toBeLessThan(6);
    expect(report.drainDeltaVsYesterdayPct).toBeGreaterThan(50);
    expect(report.verdictLevel).toBe("warn");
    expect(report.verdictText).toContain("быстрее");

    tracker.close();
  });

  test("markdownToTelegramHtml converts bold, code, lists, and escapes HTML", () => {
    const html = markdownToTelegramHtml("Запустил (`cve`).\n- **Частота:** 3ч <тест>");
    expect(html).toContain("<code>cve</code>");
    expect(html).toContain("• <b>Частота:</b> 3ч &lt;тест&gt;");
  });
});
