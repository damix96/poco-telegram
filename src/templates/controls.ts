import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { BatteryTracker } from "../core/battery";
import type { HaClient, HaState } from "../core/ha";
import { act, type BuilderButton, SchemaBuilder, type UiSchema } from "../core/schema";
import { getSystemHealth } from "../core/sysmon";

export const ControlsTemplateParamsSchema = z.object({
  section: z.enum(["main", "lights", "appliances", "intercom_cfg", "system"]).optional(),
});

export type ControlsTemplateParams = z.input<typeof ControlsTemplateParamsSchema>;

export interface F1StatusInfo {
  batteryPercent: number | null;
  batteryTempC: number | null;
  batteryStatus?: string | null;
  chargeBehaviour?: string | null;
  voiceActive?: boolean | null;
  voiceTitle?: string | null;
  chargeMin: number | null;
  chargeMax: number | null;
  pocoAssistOk: boolean | null;
}

export interface ControlsTemplateDeps {
  ha?: HaClient;
  getF1Status?: () => Promise<F1StatusInfo> | F1StatusInfo;
  chargeLimitConf?: string;
  battery?: BatteryTracker;
  getBotUsername?: () => string | null;
  webappUrl?: string | null;
}

export function readChargeLimits(confPath: string = "/etc/poco-charge-limit.conf"): {
  chargeMin: number | null;
  chargeMax: number | null;
} {
  if (!existsSync(confPath)) {
    return { chargeMin: null, chargeMax: null };
  }
  try {
    const raw = readFileSync(confPath, "utf-8");
    const minMatch = raw.match(/CHARGE_MIN\s*=\s*(\d+)/);
    const maxMatch = raw.match(/CHARGE_MAX\s*=\s*(\d+)/);
    return {
      chargeMin: minMatch ? Number.parseInt(minMatch[1]!, 10) : null,
      chargeMax: maxMatch ? Number.parseInt(maxMatch[1]!, 10) : null,
    };
  } catch {
    return { chargeMin: null, chargeMax: null };
  }
}

function firstExistingPath(paths: string[]): string | null {
  for (const p of paths) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function readLocalF1Status(confPath?: string): F1StatusInfo {
  const { chargeMin, chargeMax } = readChargeLimits(confPath);
  let batteryPercent: number | null = null;
  let batteryTempC: number | null = null;
  let batteryStatus: string | null = null;
  let chargeBehaviour: string | null = null;

  try {
    const capPath = firstExistingPath([
      "/sys/class/power_supply/qcom-battery/capacity",
      "/sys/class/power_supply/battery/capacity",
    ]);
    if (capPath) {
      batteryPercent = Number.parseInt(readFileSync(capPath, "utf-8").trim(), 10);
    }
  } catch {
    // non-Linux / unavailable
  }

  try {
    const tempPath = firstExistingPath([
      "/sys/class/power_supply/qcom-battery/temp",
      "/sys/class/power_supply/battery/temp",
    ]);
    if (tempPath) {
      const rawTemp = Number.parseInt(readFileSync(tempPath, "utf-8").trim(), 10);
      if (Number.isFinite(rawTemp)) {
        batteryTempC = Math.round(rawTemp) / 10;
      }
    }
  } catch {
    // non-Linux / unavailable
  }

  try {
    const stPath = firstExistingPath([
      "/sys/class/power_supply/qcom-battery/status",
      "/sys/class/power_supply/battery/status",
    ]);
    if (stPath) {
      batteryStatus = readFileSync(stPath, "utf-8").trim() || null;
    }
  } catch {
    // ignore
  }

  try {
    const cbPath = "/sys/class/power_supply/pmi8998-charger/charge_behaviour";
    if (existsSync(cbPath)) {
      const raw = readFileSync(cbPath, "utf-8").trim();
      const active = raw.match(/\[([^\]]+)\]/);
      chargeBehaviour = active ? active[1]! : raw;
    }
  } catch {
    // ignore
  }

  let voiceActive: boolean | null = null;
  let voiceTitle: string | null = null;
  try {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
    const voiceJson = `${runtimeDir}/poco-voice.json`;
    if (existsSync(voiceJson)) {
      const parsed = JSON.parse(readFileSync(voiceJson, "utf-8")) as {
        stage?: string;
        title?: string;
      };
      voiceActive = true;
      voiceTitle = parsed.title?.trim() || parsed.stage?.trim() || "активен";
    } else if (existsSync("/sys/class/power_supply/qcom-battery/capacity")) {
      voiceActive = false;
    }
  } catch {
    // ignore
  }

  return {
    batteryPercent: Number.isFinite(batteryPercent) ? batteryPercent : null,
    batteryTempC,
    batteryStatus,
    chargeBehaviour,
    voiceActive,
    voiceTitle,
    chargeMin,
    chargeMax,
    pocoAssistOk: null,
  };
}

function friendlyName(st: HaState): string {
  const name = st.attributes.friendly_name;
  return typeof name === "string" && name.trim() ? name.trim() : st.entity_id;
}

function stateBadge(state: string): string {
  if (state === "on") return "🟢";
  if (state === "off") return "⚫";
  if (state === "unavailable" || state === "unknown") return "⚠️";
  return "🔹";
}

function buildToggleRows(
  entities: HaState[],
  domain: string,
  keyPrefix: string,
  maxItems: number = 12,
  singleColumn: boolean = false,
): BuilderButton<never>[][] {
  const rows: BuilderButton<never>[][] = [];
  const slice = entities.slice(0, maxItems);
  const useSingle = singleColumn || slice.some((e) => friendlyName(e).length > 18);
  if (useSingle) {
    for (let i = 0; i < slice.length; i++) {
      const ent = slice[i]!;
      const name = friendlyName(ent);
      rows.push([
        {
          key: `${keyPrefix}_${i}`,
          label: `${stateBadge(ent.state)} ${name.slice(0, 48)}`,
          action: act.ha(domain, "toggle", {
            target: { entity_id: ent.entity_id },
            toast: `Переключаю: ${name}`,
            refresh: true,
          }),
        },
      ]);
    }
    return rows;
  }

  for (let i = 0; i < slice.length; i += 2) {
    const pair = slice.slice(i, i + 2);
    rows.push(
      pair.map((ent, j) => ({
        key: `${keyPrefix}_${i + j}`,
        label: `${stateBadge(ent.state)} ${friendlyName(ent).slice(0, 26)}`,
        action: act.ha(domain, "toggle", {
          target: { entity_id: ent.entity_id },
          toast: `Переключаю: ${friendlyName(ent)}`,
          refresh: true,
        }),
      })),
    );
  }
  return rows;
}

export async function buildControlsTemplate(
  rawParams: ControlsTemplateParams = {},
  deps: ControlsTemplateDeps = {},
): Promise<UiSchema> {
  const params = ControlsTemplateParamsSchema.parse(rawParams);

  let states: HaState[] = [];
  let haError: string | null = null;
  if (deps.ha?.hasToken()) {
    try {
      states = await deps.ha.getStates();
    } catch (err) {
      haError = err instanceof Error ? err.message : String(err);
    }
  }

  const lights = states.filter((s) => s.entity_id.startsWith("light."));
  const climates = states.filter(
    (s) => s.entity_id.startsWith("climate.") && s.state !== "unavailable" && s.state !== "unknown",
  );
  const allSwitches = states.filter(
    (s) =>
      s.entity_id.startsWith("switch.") &&
      !/intercom|vis_|embedded_net_vis/i.test(s.entity_id),
  );
  const switches = allSwitches.filter(
    (s) => s.state !== "unavailable" && s.state !== "unknown",
  );
  const unavailableSwitchesCount = allSwitches.length - switches.length;
  const intercomAuto = states.filter(
    (s) =>
      (s.entity_id.startsWith("switch.") || s.entity_id.startsWith("input_boolean.")) &&
      /intercom|vis_|embedded_net_vis|auto.?open|автооткр/i.test(
        `${s.entity_id} ${String(s.attributes.friendly_name ?? "")}`,
      ),
  );

  const f1 = deps.getF1Status
    ? await deps.getF1Status()
    : readLocalF1Status(deps.chargeLimitConf);

  const lightsOn = lights.filter((l) => l.state === "on").length;
  const switchesOn = switches.filter((s) => s.state === "on").length;
  const climatesOn = climates.filter((c) => c.state !== "off").length;

  const batteryLine =
    f1.batteryPercent !== null
      ? `🔋 F1: ${f1.batteryPercent}%${f1.batteryStatus ? ` (${f1.batteryStatus})` : ""}${
          f1.batteryTempC !== null ? ` · ${f1.batteryTempC}°C` : ""
        }${
          f1.chargeMin !== null && f1.chargeMax !== null
            ? ` [${f1.chargeMin}-${f1.chargeMax}%${f1.chargeBehaviour ? `, ${f1.chargeBehaviour}` : ""}]`
            : ""
        }`
      : "🔋 F1: нет данных батареи";

  const intercomDoor = states.find((s) => s.entity_id === "input_select.intercom_door");
  const intercomCount = states.find((s) => s.entity_id === "input_number.intercom_open_count");
  const intercomLabel = states.find((s) => s.entity_id === "input_text.intercom_label");

  const formatIntercomSummary = (): string => {
    if (intercomAuto.length === 0) return "не настроено";
    if (intercomAuto.length === 1) {
      const ent = intercomAuto[0]!;
      if (ent.state !== "on") {
        return ent.state === "off" ? "⚫ выкл" : `${stateBadge(ent.state)} ${ent.state}`;
      }
      const details: string[] = [];
      if (intercomDoor?.state && intercomDoor.state !== "unknown") {
        details.push(intercomDoor.state);
      }
      const countNum = intercomCount ? Number.parseFloat(intercomCount.state) : NaN;
      if (Number.isFinite(countNum) && countNum > 0) {
        details.push(`ост. ${Math.round(countNum)}`);
      }
      const labelTxt = intercomLabel?.state?.trim();
      if (labelTxt && labelTxt !== "unknown" && labelTxt !== "unavailable") {
        details.push(`«${labelTxt}»`);
      }
      return details.length > 0 ? `🟢 вкл (${details.join(", ")})` : "🟢 вкл";
    }
    return intercomAuto
      .map((e) => `${friendlyName(e)}: ${e.state === "on" ? "🟢 вкл" : e.state === "off" ? "⚫ выкл" : e.state}`)
      .join(", ");
  };

  const intercomSummary = formatIntercomSummary();

  const mainLines = [
    "🎛 Быстрый пульт POCO Assist",
    `💡 Свет: ${lightsOn}/${lights.length} вкл`,
    ...(climates.length > 0 ? [`❄️ Климат: ${climatesOn}/${climates.length} вкл`] : []),
    `🔌 Приборы: ${switchesOn}/${switches.length} вкл`,
    `🚪 Автооткрытие домофона: ${intercomSummary}`,
    batteryLine,
  ];
  if (haError) {
    mainLines.push(`⚠️ HA: ${haError.slice(0, 120)}`);
  }

  const climateRows: BuilderButton<never>[][] = climates.map((cl, idx) => {
    const isOn = cl.state !== "off";
    const curT = cl.attributes.current_temperature;
    const tgtT = cl.attributes.temperature;
    const tempPart =
      curT !== undefined && tgtT !== undefined
        ? ` · ${curT}°→${tgtT}°`
        : curT !== undefined
          ? ` · ${curT}°`
          : "";
    const modeLabel = isOn ? `${cl.state}${tempPart}` : "выкл";
    return [
      {
        key: `cl_${idx}`,
        label: `${isOn ? "🟢" : "⚫"} ${friendlyName(cl).slice(0, 30)} (${modeLabel})`,
        action: act.ha("climate", isOn ? "turn_off" : "turn_on", {
          target: { entity_id: cl.entity_id },
          toast: `${isOn ? "Выключаю" : "Включаю"}: ${friendlyName(cl)}`,
          refresh: true,
        }),
      },
    ];
  });

  const lightRows = buildToggleRows(lights, "light", "lt");
  const switchRows = buildToggleRows(switches, "switch", "sw", 12, true);
  const intercomRows = intercomAuto.map((ent, idx) => {
    const dom = ent.entity_id.split(".")[0] || "switch";
    const isSingle = intercomAuto.length === 1;
    const statusText = ent.state === "on" ? "вкл" : ent.state === "off" ? "выкл" : ent.state;
    const label = isSingle
      ? `${stateBadge(ent.state)} Автооткрытие: ${statusText}`
      : `${stateBadge(ent.state)} ${friendlyName(ent).slice(0, 34)} (${statusText})`;
    return [
      {
        key: `ic_${idx}`,
        label,
        action: act.ha(dom, "toggle", {
          target: { entity_id: ent.entity_id },
          toast: ent.state === "on" ? "Выключаю автооткрытие..." : "Включаю автооткрытие...",
          refresh: true,
        }),
      },
    ];
  });

  const voiceLine =
    f1.voiceActive === true
      ? `🎙 Микрофон: 🟢 слушает (${f1.voiceTitle ?? "активен"})`
      : f1.voiceActive === false
        ? "🎙 Микрофон: ⚫ выключен"
        : "🎙 Микрофон: неизвестно";

  const batReport = deps.battery ? deps.battery.getReport() : null;
  const batExtraLines: string[] = [];
  if (batReport) {
    const ratePart =
      batReport.todayDrainPctPerHr !== null ? `расход ${batReport.todayDrainPctPerHr}%/ч` : "сбор данных";
    const sohPart = batReport.latestSohPct !== null ? ` · SOH ${batReport.latestSohPct}%` : "";
    batExtraLines.push(`📉 Циклы: ${batReport.equivalentCycles.toFixed(2)} · ${ratePart}${sohPart}`);
    batExtraLines.push(batReport.verdictText);
  }

  const sys = getSystemHealth(false);
  const sysBits = [
    `load ${sys.load1.toFixed(2)} (5м: ${sys.load5.toFixed(2)})`,
    ...(sys.cpuMaxTempC !== null ? [`CPU ${sys.cpuMaxTempC}°C`] : []),
    ...(sys.memUsedPct !== null ? [`RAM ${sys.memUsedPct}%`] : []),
    ...(sys.diskUsedPct !== null ? [`диск ${sys.diskUsedPct}%`] : []),
  ];

  const systemLines = [
    "📱 Статус POCO F1",
    `🖥 Система: ${sysBits.join(" · ")}`,
    batteryLine,
    ...batExtraLines,
    `⚙️ poco-assist: ${
      f1.pocoAssistOk === null ? "неизвестно" : f1.pocoAssistOk ? "🟢 работает" : "🔴 недоступен"
    }`,
    voiceLine,
    `🏠 Home Assistant: ${haError ? "🔴 ошибка" : deps.ha?.hasToken() ? "🟢 подключён" : "⚪ токен не задан"}`,
  ];

  const botUsername = deps.getBotUsername?.()?.trim().replace(/^@+/, "");
  const liveVideoUrl = botUsername
    ? `https://t.me/${botUsername}/live?startapp=back`
    : deps.webappUrl?.trim()
      ? `${deps.webappUrl.trim().replace(/\/+$/, "")}?cam=back`
      : null;

  const mainFooterRow: BuilderButton<never>[] = [
    ...(liveVideoUrl
      ? [
          {
            key: "open_live_video",
            label: "📹 Живое видео",
            action: act.url(liveVideoUrl),
          },
        ]
      : []),
    {
      key: "refresh_main",
      label: "🔄 Обновить",
      action: act.template("controls", { section: "main" }, "Обновляю пульт..."),
    },
  ];

  const builder = SchemaBuilder.create()
    .meta("controls", rawParams as unknown as Record<string, unknown>)
    .view("main", {
      text: mainLines.join("\n"),
      buttons: [
        [
          { key: "go_lights", label: `💡 Свет (${lightsOn})`, action: act.goto("lights") },
          {
            key: "go_appliances",
            label: `🔌 Приборы (${switchesOn})`,
            action: act.goto("appliances"),
          },
        ],
        [
          { key: "go_intercom", label: "🚪 Домофон", action: act.goto("intercom_cfg") },
          { key: "go_system", label: "📱 F1 статус", action: act.goto("system") },
        ],
        mainFooterRow,
      ],
    })
    .view("lights", {
      text:
        lights.length > 0
          ? `💡 Свет (${lightsOn}/${lights.length} вкл)`
          : "💡 В Home Assistant не найдено объектов light.*",
      buttons: [
        ...lightRows,
        [
          { key: "lights_back", label: "⬅ Назад", action: act.back() },
          {
            key: "lights_refresh",
            label: "🔄",
            action: act.template("controls", { section: "lights" }, "Обновляю..."),
          },
        ],
      ],
    })
    .view("appliances", {
      text:
        switches.length > 0 || climates.length > 0
          ? `🔌 Приборы (${switchesOn + climatesOn}/${switches.length + climates.length} вкл)${
              unavailableSwitchesCount > 0 ? `\nСкрыто недоступных: ${unavailableSwitchesCount}` : ""
            }`
          : "🔌 В Home Assistant не найдено доступных приборов",
      buttons: [
        ...climateRows,
        ...switchRows,
        [
          { key: "sw_back", label: "⬅ Назад", action: act.back() },
          {
            key: "sw_refresh",
            label: "🔄",
            action: act.template("controls", { section: "appliances" }, "Обновляю..."),
          },
        ],
      ],
    })
    .view("intercom_cfg", {
      text:
        intercomAuto.length > 0
          ? `🚪 Домофон\nАвтооткрытие: ${intercomSummary}`
          : "🚪 Домофон\nАвтооткрытие не настроено в Home Assistant",
      buttons: [
        ...intercomRows,
        [
          {
            key: "open_intercom_card",
            label: "📸 Камера домофона",
            action: act.template("intercom", {}, "Открываю домофон..."),
          },
        ],
        [{ key: "ic_back", label: "⬅ Назад", action: act.back() }],
      ],
    })
    .view("system", {
      text: systemLines.join("\n"),
      buttons: [
        [
          {
            key: "open_battery_chart",
            label: "📈 График батареи и деградации",
            action: act.template("battery", {}, "Строю график батареи..."),
          },
        ],
        [
          { key: "sys_back", label: "⬅ Назад", action: act.back() },
          {
            key: "sys_refresh",
            label: "🔄 Обновить",
            action: act.template("controls", { section: "system" }, "Обновляю метрики..."),
          },
        ],
      ],
    });

  return builder.start(params.section ?? "main").build();
}
