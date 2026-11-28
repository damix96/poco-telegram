import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { BatteryReport, BatteryTracker } from "../core/battery";
import { act, SchemaBuilder, type UiSchema } from "../core/schema";

export interface BatteryTemplateDeps {
  battery?: BatteryTracker;
  chartOutputPath?: string;
  renderScriptPath?: string;
}

export function renderBatteryChartPng(
  report: BatteryReport,
  outPath: string,
  scriptPath: string = resolve(process.cwd(), "scripts/render_battery_chart.py"),
): string | null {
  if (!existsSync(scriptPath)) return null;
  const pythonBin = process.platform === "win32" ? "python" : "python3";
  const res = spawnSync(pythonBin, [scriptPath, outPath], {
    input: JSON.stringify(report),
    encoding: "utf-8",
    timeout: 10_000,
  });
  if (res.status !== 0 || !existsSync(outPath)) {
    return null;
  }
  return outPath;
}

export function formatBatteryText(report: BatteryReport): string {
  const lines: string[] = ["🔋 Аналитика батареи POCO F1"];

  if (report.latest) {
    const l = report.latest;
    const currStr = l.currentMa !== null ? `${l.currentMa > 0 ? "+" : ""}${l.currentMa} мА` : "";
    const pwrStr = l.powerMw !== null ? `${Math.round(l.powerMw)} мВт` : "";
    const tempStr = l.tempC !== null ? `${l.tempC}°C` : "";
    const bits = [`${l.capacity}%`, l.chargeBehaviour ?? l.status ?? "", currStr, pwrStr, tempStr].filter(
      Boolean,
    );
    lines.push(`Сейчас: ${bits.join(" · ")}`);
  }

  lines.push(`Вердикт: ${report.verdictText}`);

  // Drain rate comparison
  const drainParts: string[] = [];
  if (report.todayDrainPctPerHr !== null) {
    drainParts.push(`сегодня ${report.todayDrainPctPerHr}%/ч`);
  }
  if (report.yesterdayDrainPctPerHr !== null) {
    const diff =
      report.drainDeltaVsYesterdayPct !== null
        ? ` (${report.drainDeltaVsYesterdayPct >= 0 ? "+" : ""}${report.drainDeltaVsYesterdayPct}%)`
        : "";
    drainParts.push(`вчера ${report.yesterdayDrainPctPerHr}%/ч${diff}`);
  }
  if (report.baseline7dDrainPctPerHr !== null) {
    drainParts.push(`средн. 7д ${report.baseline7dDrainPctPerHr}%/ч`);
  }
  lines.push(
    `📉 Скорость разряда: ${drainParts.length > 0 ? drainParts.join(" · ") : "накапливаем данные"}`,
  );

  if (report.estimatedHoursLeft !== null) {
    lines.push(`⏱ Запас при текущем расходе: ~${report.estimatedHoursLeft} ч`);
  }

  lines.push(
    `🔄 Эквив. циклов: ${report.equivalentCycles.toFixed(2)} (замеров: ${report.sampleCount}, ${report.trackingHours} ч)`,
  );

  if (report.latestCapacityMah !== null && report.latestSohPct !== null) {
    const trend =
      report.sohTrendPct !== null
        ? ` (тренд: ${report.sohTrendPct >= 0 ? "+" : ""}${report.sohTrendPct}%)`
        : "";
    lines.push(`🩺 Здоровье (SOH): ${report.latestSohPct}% (~${report.latestCapacityMah} / 4000 мАч)${trend}`);
  } else {
    lines.push("🩺 Здоровье (SOH): ждём первый проход разряда/заряда ≥10%");
  }

  if (report.minTemp24h !== null && report.maxTemp24h !== null) {
    lines.push(`🌡 Температура за 24ч: ${report.minTemp24h}–${report.maxTemp24h}°C`);
  }

  return lines.join("\n");
}

export async function buildBatteryTemplate(
  _rawParams: Record<string, unknown> = {},
  deps: BatteryTemplateDeps = {},
): Promise<UiSchema> {
  if (!deps.battery) {
    return SchemaBuilder.create()
      .meta("battery", {})
      .view("main", {
        text: "🔋 Трекер батареи не подключён.",
        buttons: [
          [{ key: "back_sys", label: "⬅ В статус F1", action: act.template("controls", { section: "system" }) }],
        ],
      })
      .start("main")
      .build();
  }

  deps.battery.pollNow();
  const report = deps.battery.getReport();
  const text = formatBatteryText(report);

  const chartPath = deps.chartOutputPath ?? resolve(process.cwd(), "state/battery-chart.png");
  const renderedPng = renderBatteryChartPng(report, chartPath, deps.renderScriptPath);

  return SchemaBuilder.create()
    .meta("battery", {})
    .view("main", {
      text,
      ...(renderedPng ? { media: { type: "photo", source: renderedPng } } : {}),
      buttons: [
        [
          {
            key: "refresh_bat",
            label: "🔄 Обновить график",
            action: act.template("battery", {}, "Строю свежий график..."),
          },
          {
            key: "to_f1_status",
            label: "⬅ В статус F1",
            action: act.template("controls", { section: "system" }, "Возвращаюсь..."),
          },
        ],
      ],
    })
    .start("main")
    .build();
}
