import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { HaClient } from "../core/ha";
import {
  type DiscoveredIntercomConfig,
  discoverIntercomFromHa,
  emptyIntercomConfig,
  type IntercomDiscovery,
} from "../core/intercom-discovery";
import { act, type BuilderButton, SchemaBuilder, type UiSchema } from "../core/schema";

export const IntercomTemplateParamsSchema = z.object({
  snapshotPath: z.string().min(1).optional(),
  title: z.string().max(256).optional(),
  callerNote: z.string().max(512).optional(),
  cameraEntity: z.string().min(1).optional(),
  snapshotsDir: z.string().min(1).optional(),
  maxHistory: z.number().int().min(1).max(20).default(10),
  refreshDiscovery: z.boolean().optional(),
});

export type IntercomTemplateParams = z.input<typeof IntercomTemplateParamsSchema>;

export interface IntercomTemplateDeps {
  ha?: HaClient;
  discovery?: IntercomDiscovery;
  defaultSnapshotsDir?: string;
  getBotUsername?: () => string | null;
  webappUrl?: string | null;
}

export function listRecentSnapshots(dir: string | undefined, maxCount: number): string[] {
  if (!dir || !existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
      .map((f) => {
        const full = join(dir, f);
        return { full, mtime: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, maxCount)
      .map((entry) => entry.full);
  } catch {
    return [];
  }
}

async function resolveDiscoveredConfig(
  deps: IntercomTemplateDeps,
  forceRefresh: boolean = false,
): Promise<DiscoveredIntercomConfig> {
  if (deps.discovery) {
    return deps.discovery.getConfig(forceRefresh);
  }
  if (deps.ha?.hasToken()) {
    try {
      const [states, services] = await Promise.all([
        deps.ha.getStates(),
        deps.ha.getServices().catch(() => []),
      ]);
      return discoverIntercomFromHa(states, services);
    } catch {
      return emptyIntercomConfig();
    }
  }
  return emptyIntercomConfig();
}

function buildMiniAppUrl(
  deps: IntercomTemplateDeps,
  startParam: string,
): string | null {
  const botUsername = deps.getBotUsername?.()?.trim().replace(/^@+/, "");
  if (botUsername) {
    return `https://t.me/${botUsername}/live?startapp=${encodeURIComponent(startParam)}`;
  }
  const webUrl = deps.webappUrl?.trim().replace(/\/+$/, "");
  if (webUrl) {
    return `${webUrl}?cam=${encodeURIComponent(startParam)}`;
  }
  return null;
}

export async function buildIntercomTemplate(
  rawParams: IntercomTemplateParams = {},
  deps: IntercomTemplateDeps = {},
): Promise<UiSchema> {
  const params = IntercomTemplateParamsSchema.parse(rawParams);
  const discovered = await resolveDiscoveredConfig(deps, Boolean(params.refreshDiscovery));
  const snapshotsDir = params.snapshotsDir ?? deps.defaultSnapshotsDir;

  let snapshotPath = params.snapshotPath;
  let snapshotError: string | null = null;
  if (!snapshotPath && deps.ha?.hasToken() && snapshotsDir) {
    const candidates = params.cameraEntity
      ? [params.cameraEntity]
      : discovered.cameras.map((c) => c.entityId);

    for (const cam of candidates) {
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const target = join(snapshotsDir, `intercom-${stamp}.jpg`);
        await deps.ha.takeSnapshot(cam, target);
        snapshotPath = target;
        snapshotError = null;
        break;
      } catch (err) {
        snapshotError = `${cam}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  const recentSnapshots = listRecentSnapshots(snapshotsDir, params.maxHistory);
  // Never silently substitute an old cached snapshot from another door/call if live capture failed
  if (!snapshotPath && !snapshotError && recentSnapshots.length > 0 && !deps.ha?.hasToken()) {
    snapshotPath = recentSnapshots[0];
  }

  const timeLabel = new Date().toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const header = params.title ?? `🔔 Домофон (${timeLabel})`;
  const lines = [header];
  if (params.callerNote) lines.push(params.callerNote);
  if (!snapshotPath && snapshotError) {
    lines.push("⚠️ Кадр с камеры сейчас не получен (таймаут Home Assistant)");
  } else if (!snapshotPath && discovered.cameras.length === 0 && deps.ha?.hasToken()) {
    lines.push("ℹ️ Камеры домофона не найдены в Home Assistant");
  }
  const text = lines.join("\n");

  const mainButtons: BuilderButton<"ring">[][] = [];

  if (discovered.hasUnlockActiveService) {
    mainButtons.push([
      {
        key: "open_active",
        label: "🔓 Открыть звонящего",
        action: act.ha("hikconnect", "unlock_active", {
          toast: "Открываю звонящую дверь...",
        }),
      },
    ]);
  }

  // Discovered door/lock buttons (2 per row, up to 6)
  const visibleDoors = discovered.doors.slice(0, 6);
  for (let i = 0; i < visibleDoors.length; i += 2) {
    const pair = visibleDoors.slice(i, i + 2);
    mainButtons.push(
      pair.map((door) => ({
        key: `open_${door.id}`,
        label: `🔓 ${door.name.slice(0, 26)}`,
        action: act.ha(door.domain, door.service, {
          target: { entity_id: door.entityId },
          toast: `Открываю: ${door.name}...`,
        }),
      })),
    );
  }

  // Discovered camera buttons (2 per row, up to 6)
  const visibleCameras = discovered.cameras.slice(0, 6);
  for (let i = 0; i < visibleCameras.length; i += 2) {
    const pair = visibleCameras.slice(i, i + 2);
    mainButtons.push(
      pair.map((cam) => ({
        key: `snap_${cam.id}`,
        label: `📸 ${cam.name.slice(0, 26)}`,
        action: act.template(
          "intercom",
          { title: params.title, cameraEntity: cam.entityId },
          `Снимаю кадр (${cam.name})...`,
        ),
      })),
    );
  }

  // Reject + Back to controls row
  const navRow: BuilderButton<"ring">[] = [];
  if (discovered.rejectAction) {
    navRow.push({
      key: "reject_call",
      label: "❌ Сбросить",
      action: act.ha(discovered.rejectAction.domain, discovered.rejectAction.service, {
        target: { entity_id: discovered.rejectAction.entityId },
        toast: "Звонок сброшен",
      }),
    });
  }
  navRow.push({
    key: "to_controls",
    label: "⬅ В пульт",
    action: act.template("controls", { section: "main" }, "Возвращаюсь в пульт..."),
  });
  mainButtons.push(navRow);

  const liveUrl = buildMiniAppUrl(deps, "intercom");
  if (liveUrl) {
    mainButtons.push([
      {
        key: "open_live_ic",
        label: "📹 Открыть в Mini App",
        action: act.url(liveUrl),
      },
    ]);
  }

  if (recentSnapshots.length > 0) {
    mainButtons.push([
      {
        key: "open_history",
        label: `🖼 История (${recentSnapshots.length})`,
        action: act.goto("history", "Открываю историю кадров"),
      },
    ]);
  }

  const builder = SchemaBuilder.create()
    .meta("intercom", rawParams as unknown as Record<string, unknown>)
    .view("ring", {
      text,
      ...(snapshotPath ? { media: { type: "photo", source: snapshotPath } } : {}),
      buttons: mainButtons,
    });

  if (recentSnapshots.length > 0) {
    const primaryDoor = discovered.doors[0];
    return builder
      .carousel("history", {
        title: "🖼 Последние кадры домофона",
        items: recentSnapshots.map((filePath) => ({
          media: { type: "photo", source: filePath },
          caption: basename(filePath),
          ...(primaryDoor
            ? {
                buttons: [
                  [
                    {
                      key: "hist_unlock",
                      label: `🔓 ${primaryDoor.name.slice(0, 26)}`,
                      action: act.ha(primaryDoor.domain, primaryDoor.service, {
                        target: { entity_id: primaryDoor.entityId },
                        toast: `Открываю: ${primaryDoor.name}...`,
                      }),
                    },
                  ],
                ],
              }
            : {}),
        })),
        footerButtons: [
          [
            {
              key: "hist_back",
              label: "⬅ Назад",
              action: act.back(),
            },
          ],
        ],
      })
      .start("ring")
      .build();
  }

  return builder.start("ring").build();
}
