import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { loadavg } from "node:os";

export interface TopProcess {
  pid: number;
  cpuPct: number;
  memPct: number;
  comm: string;
}

export interface SystemHealthSnapshot {
  load1: number;
  load5: number;
  load15: number;
  cpuMaxTempC: number | null;
  batteryTempC: number | null;
  memTotalMb: number | null;
  memAvailMb: number | null;
  memUsedPct: number | null;
  diskUsedPct: number | null;
  diskAvailGb: number | null;
  topProcesses: TopProcess[];
}

export function readCpuMaxTempC(): number | null {
  const base = "/sys/class/thermal";
  if (!existsSync(base)) return null;
  let maxC: number | null = null;
  try {
    for (const entry of readdirSync(base)) {
      if (!entry.startsWith("thermal_zone")) continue;
      const typePath = `${base}/${entry}/type`;
      const tempPath = `${base}/${entry}/temp`;
      if (!existsSync(typePath) || !existsSync(tempPath)) continue;
      const tType = readFileSync(typePath, "utf-8").trim().toLowerCase();
      if (!tType.startsWith("cpu")) continue;
      const raw = Number.parseInt(readFileSync(tempPath, "utf-8").trim(), 10);
      if (Number.isFinite(raw) && raw > 0 && raw < 130_000) {
        const c = Math.round(raw / 100) / 10;
        maxC = maxC === null ? c : Math.max(maxC, c);
      }
    }
  } catch {
    // ignore
  }
  return maxC;
}

export function readBatteryTempC(): number | null {
  for (const p of [
    "/sys/class/power_supply/qcom-battery/temp",
    "/sys/class/power_supply/battery/temp",
  ]) {
    if (!existsSync(p)) continue;
    try {
      const raw = Number.parseInt(readFileSync(p, "utf-8").trim(), 10);
      if (Number.isFinite(raw)) return Math.round(raw) / 10;
    } catch {
      // ignore
    }
  }
  return null;
}

export function readMemInfo(): {
  memTotalMb: number | null;
  memAvailMb: number | null;
  memUsedPct: number | null;
} {
  if (!existsSync("/proc/meminfo")) {
    return { memTotalMb: null, memAvailMb: null, memUsedPct: null };
  }
  try {
    const raw = readFileSync("/proc/meminfo", "utf-8");
    const totalMatch = raw.match(/^MemTotal:\s+(\d+)\s+kB/m);
    const availMatch = raw.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (!totalMatch || !availMatch) {
      return { memTotalMb: null, memAvailMb: null, memUsedPct: null };
    }
    const totalMb = Math.round(Number.parseInt(totalMatch[1]!, 10) / 1024);
    const availMb = Math.round(Number.parseInt(availMatch[1]!, 10) / 1024);
    const usedPct = totalMb > 0 ? Math.round(((totalMb - availMb) / totalMb) * 100) : null;
    return { memTotalMb: totalMb, memAvailMb: availMb, memUsedPct: usedPct };
  } catch {
    return { memTotalMb: null, memAvailMb: null, memUsedPct: null };
  }
}

export function readRootDiskUsage(): { diskUsedPct: number | null; diskAvailGb: number | null } {
  if (process.platform === "win32") {
    return { diskUsedPct: null, diskAvailGb: null };
  }
  const res = spawnSync("df", ["-Pk", "/"], { encoding: "utf-8", timeout: 3000 });
  if (res.status !== 0 || !res.stdout) {
    return { diskUsedPct: null, diskAvailGb: null };
  }
  const lines = res.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return { diskUsedPct: null, diskAvailGb: null };
  const cols = lines[1]!.trim().split(/\s+/);
  // Filesystem 1024-blocks Used Available Capacity Mounted
  const availKb = Number.parseInt(cols[3] ?? "", 10);
  const capPct = Number.parseInt((cols[4] ?? "").replace("%", ""), 10);
  return {
    diskUsedPct: Number.isFinite(capPct) ? capPct : null,
    diskAvailGb: Number.isFinite(availKb) ? Math.round((availKb / (1024 * 1024)) * 10) / 10 : null,
  };
}

export function readTopProcesses(limit: number = 5): TopProcess[] {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid,pcpu,pmem,comm", "--sort=-pcpu"], {
    encoding: "utf-8",
    timeout: 3000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const out: TopProcess[] = [];
  const lines = res.stdout.trim().split(/\r?\n/).slice(1);
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const comm = parts.slice(3).join(" ");
    if (comm === "ps") continue;
    const pid = Number.parseInt(parts[0]!, 10);
    const cpuPct = Number.parseFloat(parts[1]!);
    const memPct = Number.parseFloat(parts[2]!);
    if (Number.isFinite(pid) && Number.isFinite(cpuPct)) {
      out.push({ pid, cpuPct, memPct: Number.isFinite(memPct) ? memPct : 0, comm });
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function getSystemHealth(includeProcesses: boolean = false): SystemHealthSnapshot {
  const [l1, l5, l15] = loadavg();
  const { memTotalMb, memAvailMb, memUsedPct } = readMemInfo();
  const { diskUsedPct, diskAvailGb } = readRootDiskUsage();
  return {
    load1: Math.round(l1 * 100) / 100,
    load5: Math.round(l5 * 100) / 100,
    load15: Math.round(l15 * 100) / 100,
    cpuMaxTempC: readCpuMaxTempC(),
    batteryTempC: readBatteryTempC(),
    memTotalMb,
    memAvailMb,
    memUsedPct,
    diskUsedPct,
    diskAvailGb,
    topProcesses: includeProcesses ? readTopProcesses(5) : [],
  };
}
