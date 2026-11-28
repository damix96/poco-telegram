import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RawBatteryReading {
  ts: number; // unix ms
  capacity: number; // 0..100
  voltageMv: number | null;
  currentMa: number | null; // negative = discharging, positive = charging
  powerMw: number | null; // abs(V*I) in mW
  tempC: number | null;
  status: string | null;
  chargeBehaviour: string | null;
  designMah: number;
}

export interface BatterySegment {
  id?: number;
  startedAt: number;
  endedAt: number;
  kind: "discharge" | "charge";
  startPct: number;
  endPct: number;
  deltaPct: number;
  coulombMah: number;
  avgPowerMw: number;
  ratePctPerHr: number;
  estCapacityMah: number | null;
  sohPct: number | null;
}

export interface DailyDrainPoint {
  day: string; // YYYY-MM-DD
  dischargeHours: number;
  drainPctPerHr: number;
  avgPowerMw: number;
  avgTempC: number | null;
  maxTempC: number | null;
}

export interface BatteryReport {
  latest: RawBatteryReading | null;
  sampleCount: number;
  trackingHours: number;
  equivalentCycles: number;
  completedSegments: number;
  // Drain rate comparison
  todayDrainPctPerHr: number | null;
  todayAvgPowerMw: number | null;
  todayDischargeHours: number;
  yesterdayDrainPctPerHr: number | null;
  baseline7dDrainPctPerHr: number | null;
  drainDeltaVsYesterdayPct: number | null; // e.g. +20 means 20% faster drain than yesterday
  drainDeltaVs7dPct: number | null;
  estimatedHoursLeft: number | null;
  // Degradation / SOH
  latestCapacityMah: number | null;
  latestSohPct: number | null;
  sohTrendPct: number | null; // latest vs earliest avg
  // Temperature 24h
  minTemp24h: number | null;
  maxTemp24h: number | null;
  // Verdict
  verdictLevel: "ok" | "warn" | "info";
  verdictText: string;
  // Chart series
  dailyDrain: DailyDrainPoint[];
  sohHistory: Array<{ ts: number; estCapacityMah: number; sohPct: number }>;
  recentSamples48h: Array<{ ts: number; capacity: number; tempC: number | null; currentMa: number | null }>;
}

interface OngoingSegment {
  kind: "discharge" | "charge";
  startedAt: number;
  lastTs: number;
  startPct: number;
  lastPct: number;
  coulombMah: number;
  powerMwSum: number;
  powerCount: number;
}

const DEFAULT_DESIGN_MAH = 4000;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

function readTrimmed(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, "utf-8").trim();
  } catch {
    return null;
  }
}

export function readSysfsBattery(nowMs: number = Date.now()): RawBatteryReading | null {
  const base = existsSync("/sys/class/power_supply/qcom-battery/capacity")
    ? "/sys/class/power_supply/qcom-battery"
    : existsSync("/sys/class/power_supply/battery/capacity")
      ? "/sys/class/power_supply/battery"
      : null;

  if (!base) return null;

  const capRaw = readTrimmed(`${base}/capacity`);
  if (!capRaw) return null;
  const capacity = Number.parseInt(capRaw, 10);
  if (!Number.isFinite(capacity)) return null;

  const voltRaw = readTrimmed(`${base}/voltage_now`);
  const voltageMv = voltRaw ? Math.round(Number.parseInt(voltRaw, 10) / 1000) : null;

  const currRaw = readTrimmed(`${base}/current_now`);
  const currentMa = currRaw ? Math.round((Number.parseInt(currRaw, 10) / 1000) * 10) / 10 : null;

  const powerMw =
    voltageMv !== null && currentMa !== null
      ? Math.round((Math.abs(voltageMv * currentMa) / 1000) * 10) / 10
      : null;

  const tempRaw = readTrimmed(`${base}/temp`);
  const tempC = tempRaw ? Math.round(Number.parseInt(tempRaw, 10)) / 10 : null;

  const status = readTrimmed(`${base}/status`);

  const designRaw = readTrimmed(`${base}/charge_full_design`);
  const designMah = designRaw
    ? Math.round(Number.parseInt(designRaw, 10) / 1000)
    : DEFAULT_DESIGN_MAH;

  let chargeBehaviour: string | null = null;
  const cbRaw = readTrimmed("/sys/class/power_supply/pmi8998-charger/charge_behaviour");
  if (cbRaw) {
    const active = cbRaw.match(/\[([^\]]+)\]/);
    chargeBehaviour = active ? active[1]! : cbRaw;
  }

  return {
    ts: nowMs,
    capacity,
    voltageMv: Number.isFinite(voltageMv) ? voltageMv : null,
    currentMa: Number.isFinite(currentMa) ? currentMa : null,
    powerMw: Number.isFinite(powerMw) ? powerMw : null,
    tempC: Number.isFinite(tempC) ? tempC : null,
    status,
    chargeBehaviour,
    designMah: Number.isFinite(designMah) && designMah > 500 ? designMah : DEFAULT_DESIGN_MAH,
  };
}

function dayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export class BatteryTracker {
  private db: Database;
  private ownsDb: boolean;
  private ongoing: OngoingSegment | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(dbOrPath: Database | string = "state/battery.db") {
    if (typeof dbOrPath === "string") {
      if (dbOrPath !== ":memory:") {
        mkdirSync(dirname(dbOrPath), { recursive: true });
      }
      this.db = new Database(dbOrPath, { create: true });
      this.ownsDb = true;
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS battery_samples (
        ts INTEGER PRIMARY KEY,
        capacity INTEGER NOT NULL,
        voltage_mv INTEGER,
        current_ma REAL,
        power_mw REAL,
        temp_c REAL,
        status TEXT,
        charge_behaviour TEXT,
        design_mah INTEGER NOT NULL DEFAULT 4000
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS battery_segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        start_pct INTEGER NOT NULL,
        end_pct INTEGER NOT NULL,
        delta_pct INTEGER NOT NULL,
        coulomb_mah REAL NOT NULL,
        avg_power_mw REAL NOT NULL,
        rate_pct_per_hr REAL NOT NULL,
        est_capacity_mah REAL,
        soh_pct REAL
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS battery_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  private getMetaNum(key: string, fallback: number = 0): number {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM battery_meta WHERE key = ?")
      .get(key);
    if (!row) return fallback;
    const n = Number.parseFloat(row.value);
    return Number.isFinite(n) ? n : fallback;
  }

  private setMetaNum(key: string, val: number): void {
    this.db.run(
      "INSERT OR REPLACE INTO battery_meta (key, value) VALUES (?, ?)",
      [key, String(val)],
    );
  }

  recordSample(reading: RawBatteryReading): void {
    const prev = this.db
      .query<
        { ts: number; capacity: number; current_ma: number | null; power_mw: number | null; design_mah: number },
        []
      >(
        "SELECT ts, capacity, current_ma, power_mw, design_mah FROM battery_samples ORDER BY ts DESC LIMIT 1",
      )
      .get();

    this.db.run(
      `INSERT OR REPLACE INTO battery_samples
       (ts, capacity, voltage_mv, current_ma, power_mw, temp_c, status, charge_behaviour, design_mah)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reading.ts,
        reading.capacity,
        reading.voltageMv,
        reading.currentMa,
        reading.powerMw,
        reading.tempC,
        reading.status,
        reading.chargeBehaviour,
        reading.designMah,
      ],
    );

    if (prev && reading.ts > prev.ts) {
      const dtHours = (reading.ts - prev.ts) / 3_600_000;
      const dPct = reading.capacity - prev.capacity;

      // Accumulate equivalent cycles from positive capacity gains
      if (dPct > 0 && dtHours < 6) {
        const prevTotal = this.getMetaNum("total_charged_pct", 0);
        this.setMetaNum("total_charged_pct", prevTotal + dPct);
      }

      // Segment tracking for SOH / capacity estimation
      if (dtHours <= 0.5) {
        const isCharging =
          reading.chargeBehaviour === "auto"
            ? (reading.currentMa !== null ? reading.currentMa > 25 : dPct > 0)
            : reading.currentMa !== null
              ? reading.currentMa > 25
              : dPct > 0;
        const isDischarging =
          reading.currentMa !== null ? reading.currentMa < -15 : dPct < 0;

        const kind: "charge" | "discharge" | null = isCharging
          ? "charge"
          : isDischarging
            ? "discharge"
            : null;

        if (kind) {
          const avgMa =
            reading.currentMa !== null && prev.current_ma !== null
              ? (Math.abs(reading.currentMa) + Math.abs(prev.current_ma)) / 2
              : Math.abs(reading.currentMa ?? prev.current_ma ?? 0);
          const stepMah = avgMa * dtHours;

          if (this.ongoing && this.ongoing.kind === kind) {
            this.ongoing.lastTs = reading.ts;
            this.ongoing.lastPct = reading.capacity;
            this.ongoing.coulombMah += stepMah;
            if (reading.powerMw !== null) {
              this.ongoing.powerMwSum += reading.powerMw;
              this.ongoing.powerCount += 1;
            }
          } else {
            this.flushOngoingSegment(reading.designMah);
            this.ongoing = {
              kind,
              startedAt: prev.ts,
              lastTs: reading.ts,
              startPct: prev.capacity,
              lastPct: reading.capacity,
              coulombMah: stepMah,
              powerMwSum: reading.powerMw ?? 0,
              powerCount: reading.powerMw !== null ? 1 : 0,
            };
          }
        } else if (this.ongoing) {
          this.flushOngoingSegment(reading.designMah);
          this.ongoing = null;
        }
      } else if (this.ongoing) {
        this.flushOngoingSegment(reading.designMah);
        this.ongoing = null;
      }
    }

    // Prune samples older than 90 days
    this.db.run("DELETE FROM battery_samples WHERE ts < ?", [reading.ts - RETENTION_MS]);
  }

  private flushOngoingSegment(designMah: number): void {
    const seg = this.ongoing;
    if (!seg) return;
    const durationHrs = (seg.lastTs - seg.startedAt) / 3_600_000;
    const deltaPct = Math.abs(seg.lastPct - seg.startPct);
    if (durationHrs < 1 / 6 || deltaPct < 10) return; // need >= 10 min and >= 10% swing

    const ratePctPerHr = Math.round((deltaPct / durationHrs) * 100) / 100;
    const avgPowerMw =
      seg.powerCount > 0 ? Math.round((seg.powerMwSum / seg.powerCount) * 10) / 10 : 0;

    let estCapacityMah: number | null = null;
    let sohPct: number | null = null;
    if (seg.coulombMah > 50) {
      const est = seg.coulombMah / (deltaPct / 100);
      if (est >= 1500 && est <= designMah * 1.15) {
        estCapacityMah = Math.round(est);
        sohPct = Math.round((est / designMah) * 1000) / 10;
      }
    }

    this.db.run(
      `INSERT INTO battery_segments
       (started_at, ended_at, kind, start_pct, end_pct, delta_pct, coulomb_mah, avg_power_mw, rate_pct_per_hr, est_capacity_mah, soh_pct)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        seg.startedAt,
        seg.lastTs,
        seg.kind,
        seg.startPct,
        seg.lastPct,
        deltaPct,
        Math.round(seg.coulombMah * 10) / 10,
        avgPowerMw,
        ratePctPerHr,
        estCapacityMah,
        sohPct,
      ],
    );
  }

  pollNow(): RawBatteryReading | null {
    const reading = readSysfsBattery();
    if (!reading) return null;
    this.recordSample(reading);
    return reading;
  }

  startPolling(intervalMs: number = 2 * 60 * 1000): void {
    if (this.timer) return;
    this.pollNow();
    this.timer = setInterval(() => {
      try {
        this.pollNow();
      } catch {
        // ignore transient sysfs read error
      }
    }, intervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getReport(nowMs: number = Date.now()): BatteryReport {
    const latestRow = this.db
      .query<
        {
          ts: number;
          capacity: number;
          voltage_mv: number | null;
          current_ma: number | null;
          power_mw: number | null;
          temp_c: number | null;
          status: string | null;
          charge_behaviour: string | null;
          design_mah: number;
        },
        []
      >("SELECT * FROM battery_samples ORDER BY ts DESC LIMIT 1")
      .get();

    const latest: RawBatteryReading | null = latestRow
      ? {
          ts: latestRow.ts,
          capacity: latestRow.capacity,
          voltageMv: latestRow.voltage_mv,
          currentMa: latestRow.current_ma,
          powerMw: latestRow.power_mw,
          tempC: latestRow.temp_c,
          status: latestRow.status,
          chargeBehaviour: latestRow.charge_behaviour,
          designMah: latestRow.design_mah,
        }
      : null;

    const statsRow = this.db
      .query<{ cnt: number; min_ts: number | null; max_ts: number | null }, []>(
        "SELECT COUNT(*) AS cnt, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM battery_samples",
      )
      .get();
    const sampleCount = statsRow?.cnt ?? 0;
    const trackingHours =
      statsRow?.min_ts && statsRow?.max_ts
        ? Math.round(((statsRow.max_ts - statsRow.min_ts) / 3_600_000) * 10) / 10
        : 0;

    const equivalentCycles =
      Math.round((this.getMetaNum("total_charged_pct", 0) / 100) * 100) / 100;

    const segCountRow = this.db
      .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM battery_segments")
      .get();
    const completedSegments = segCountRow?.cnt ?? 0;

    // Analyze last 14 days of samples to compute per-day drain rate and 24h vs previous 24h vs 7d baseline
    const since14d = nowMs - 14 * 24 * 3_600_000;
    const samples14d = this.db
      .query<
        {
          ts: number;
          capacity: number;
          current_ma: number | null;
          power_mw: number | null;
          temp_c: number | null;
          charge_behaviour: string | null;
        },
        [number]
      >(
        "SELECT ts, capacity, current_ma, power_mw, temp_c, charge_behaviour FROM battery_samples WHERE ts >= ? ORDER BY ts ASC",
      )
      .all(since14d);

    interface Bucket {
      dischargeHrs: number;
      pctLost: number;
      powerWeighted: number;
      tempSum: number;
      tempCnt: number;
      maxTemp: number | null;
    }
    const newBucket = (): Bucket => ({
      dischargeHrs: 0,
      pctLost: 0,
      powerWeighted: 0,
      tempSum: 0,
      tempCnt: 0,
      maxTemp: null,
    });

    const dailyMap = new Map<string, Bucket>();
    const todayB = newBucket(); // last 24h
    const yestB = newBucket(); // 24h..48h ago
    const base7dB = newBucket(); // 24h..8d ago (excluding today for fair comparison)

    let minTemp24h: number | null = null;
    let maxTemp24h: number | null = null;

    const t24 = nowMs - 24 * 3_600_000;
    const t48 = nowMs - 48 * 3_600_000;
    const t8d = nowMs - 8 * 24 * 3_600_000;

    for (let i = 0; i < samples14d.length; i++) {
      const s = samples14d[i]!;
      const dk = dayKey(s.ts);
      let dbkt = dailyMap.get(dk);
      if (!dbkt) {
        dbkt = newBucket();
        dailyMap.set(dk, dbkt);
      }
      if (s.temp_c !== null) {
        dbkt.tempSum += s.temp_c;
        dbkt.tempCnt += 1;
        dbkt.maxTemp = dbkt.maxTemp === null ? s.temp_c : Math.max(dbkt.maxTemp, s.temp_c);
        if (s.ts >= t24) {
          minTemp24h = minTemp24h === null ? s.temp_c : Math.min(minTemp24h, s.temp_c);
          maxTemp24h = maxTemp24h === null ? s.temp_c : Math.max(maxTemp24h, s.temp_c);
        }
      }

      if (i === 0) continue;
      const p = samples14d[i - 1]!;
      const dtHrs = (s.ts - p.ts) / 3_600_000;
      if (dtHrs <= 0 || dtHrs > 0.5) continue;

      const isDischarging =
        (s.current_ma !== null && s.current_ma < -10) ||
        (s.charge_behaviour === "inhibit-charge" && s.capacity <= p.capacity) ||
        s.capacity < p.capacity;

      if (!isDischarging) continue;
      const pctDrop = Math.max(0, p.capacity - s.capacity);
      const pwr = s.power_mw ?? p.power_mw ?? 0;

      const add = (b: Bucket) => {
        b.dischargeHrs += dtHrs;
        b.pctLost += pctDrop;
        b.powerWeighted += pwr * dtHrs;
      };

      add(dbkt);
      if (s.ts >= t24) add(todayB);
      else if (s.ts >= t48) add(yestB);
      if (s.ts < t24 && s.ts >= t8d) add(base7dB);
    }

    const rateOf = (b: Bucket, minHrs: number = 0.25): number | null =>
      b.dischargeHrs >= minHrs ? Math.round((b.pctLost / b.dischargeHrs) * 100) / 100 : null;
    const pwrOf = (b: Bucket, minHrs: number = 0.25): number | null =>
      b.dischargeHrs >= minHrs ? Math.round((b.powerWeighted / b.dischargeHrs) * 10) / 10 : null;

    const todayDrainPctPerHr = rateOf(todayB, 0.25);
    const todayAvgPowerMw = pwrOf(todayB, 0.25);
    const todayDischargeHours = Math.round(todayB.dischargeHrs * 10) / 10;
    const yesterdayDrainPctPerHr = rateOf(yestB, 0.5);
    const baseline7dDrainPctPerHr = rateOf(base7dB, 1.0);

    const drainDeltaVsYesterdayPct =
      todayDrainPctPerHr !== null && yesterdayDrainPctPerHr !== null && yesterdayDrainPctPerHr > 0.05
        ? Math.round(((todayDrainPctPerHr - yesterdayDrainPctPerHr) / yesterdayDrainPctPerHr) * 100)
        : null;

    const drainDeltaVs7dPct =
      todayDrainPctPerHr !== null && baseline7dDrainPctPerHr !== null && baseline7dDrainPctPerHr > 0.05
        ? Math.round(((todayDrainPctPerHr - baseline7dDrainPctPerHr) / baseline7dDrainPctPerHr) * 100)
        : null;

    const estimatedHoursLeft =
      latest && todayDrainPctPerHr !== null && todayDrainPctPerHr > 0.1
        ? Math.round((latest.capacity / todayDrainPctPerHr) * 10) / 10
        : null;

    const dailyDrain: DailyDrainPoint[] = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, b]) => ({
        day,
        dischargeHours: Math.round(b.dischargeHrs * 10) / 10,
        drainPctPerHr: b.dischargeHrs > 0.1 ? Math.round((b.pctLost / b.dischargeHrs) * 100) / 100 : 0,
        avgPowerMw: b.dischargeHrs > 0.1 ? Math.round(b.powerWeighted / b.dischargeHrs) : 0,
        avgTempC: b.tempCnt > 0 ? Math.round((b.tempSum / b.tempCnt) * 10) / 10 : null,
        maxTempC: b.maxTemp,
      }));

    // SOH history from completed segments
    const sohRows = this.db
      .query<{ ended_at: number; est_capacity_mah: number; soh_pct: number }, []>(
        `SELECT ended_at, est_capacity_mah, soh_pct
         FROM battery_segments
         WHERE est_capacity_mah IS NOT NULL AND soh_pct IS NOT NULL
         ORDER BY ended_at ASC
         LIMIT 60`,
      )
      .all();

    const sohHistory = sohRows.map((r) => ({
      ts: r.ended_at,
      estCapacityMah: r.est_capacity_mah,
      sohPct: r.soh_pct,
    }));

    const latestSoh = sohHistory.length > 0 ? sohHistory[sohHistory.length - 1]! : null;
    const latestCapacityMah = latestSoh ? latestSoh.estCapacityMah : null;
    const latestSohPct = latestSoh ? latestSoh.sohPct : null;
    const sohTrendPct =
      sohHistory.length >= 2
        ? Math.round((sohHistory[sohHistory.length - 1]!.sohPct - sohHistory[0]!.sohPct) * 10) / 10
        : null;

    // Recent 48h samples (downsampled to max ~240 points for chart)
    const since48h = nowMs - 48 * 3_600_000;
    const raw48 = samples14d.filter((s) => s.ts >= since48h);
    const step = Math.max(1, Math.floor(raw48.length / 240));
    const recentSamples48h = raw48
      .filter((_, idx) => idx % step === 0 || idx === raw48.length - 1)
      .map((s) => ({
        ts: s.ts,
        capacity: s.capacity,
        tempC: s.temp_c,
        currentMa: s.current_ma,
      }));

    // Build human-readable Russian verdict
    let verdictLevel: "ok" | "warn" | "info" = "info";
    let verdictText = "⏳ Накапливаем статистику (нужно хотя бы несколько часов наблюдений)";

    const refDelta = drainDeltaVs7dPct ?? drainDeltaVsYesterdayPct;
    const refLabel = drainDeltaVs7dPct !== null ? "к среднему за 7д" : "ко вчера";

    if (maxTemp24h !== null && maxTemp24h >= 43) {
      verdictLevel = "warn";
      verdictText = `🔥 За сутки был нагрев батареи до ${maxTemp24h}°C`;
    } else if (refDelta !== null && todayDischargeHours >= 1) {
      if (refDelta >= 25) {
        verdictLevel = "warn";
        verdictText = `⚠️ Батарейка начала садиться быстрее (+${refDelta}% ${refLabel})`;
      } else if (refDelta <= -15) {
        verdictLevel = "ok";
        verdictText = `🟢 Расход снизился (${refDelta}% ${refLabel})`;
      } else {
        verdictLevel = "ok";
        verdictText = `🟢 Расход стабильный (${refDelta >= 0 ? "+" : ""}${refDelta}% ${refLabel})`;
      }
    } else if (todayDrainPctPerHr !== null) {
      verdictLevel = "ok";
      verdictText = `🟢 Сбор идёт (${trackingHours} ч), текущий расход ${todayDrainPctPerHr}%/ч`;
    }

    return {
      latest,
      sampleCount,
      trackingHours,
      equivalentCycles,
      completedSegments,
      todayDrainPctPerHr,
      todayAvgPowerMw,
      todayDischargeHours,
      yesterdayDrainPctPerHr,
      baseline7dDrainPctPerHr,
      drainDeltaVsYesterdayPct,
      drainDeltaVs7dPct,
      estimatedHoursLeft,
      latestCapacityMah,
      latestSohPct,
      sohTrendPct,
      minTemp24h,
      maxTemp24h,
      verdictLevel,
      verdictText,
      dailyDrain,
      sohHistory,
      recentSamples48h,
    };
  }

  close(): void {
    this.stopPolling();
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
