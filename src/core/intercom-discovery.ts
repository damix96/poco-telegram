import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { HaClient, HaState } from "./ha";

export interface DiscoveredCamera {
  id: string;
  entityId: string;
  name: string;
  isPrimary: boolean;
}

export interface DiscoveredDoor {
  id: string;
  entityId: string;
  name: string;
  domain: string;
  service: string;
}

export interface DiscoveredRejectAction {
  entityId: string;
  name: string;
  domain: string;
  service: string;
}

export interface DiscoveredIntercomConfig {
  discoveredAt: number;
  callSensorEntityId: string | null;
  cameras: DiscoveredCamera[];
  doors: DiscoveredDoor[];
  rejectAction: DiscoveredRejectAction | null;
  hasUnlockActiveService: boolean;
}

export interface IntercomDiscoveryOptions {
  ha?: HaClient;
  cachePath?: string;
  ttlMs?: number;
  log?: (msg: string) => void;
}

const INTERCOM_CAMERA_RE =
  /outdoor|door|intercom|station|entry|entrance|gate|hikconnect|vis_|doorbell|домофон|вход|подъезд|двор/i;
const INTERCOM_LOCK_RE =
  /outdoor|door|intercom|station|entry|entrance|gate|hikconnect|vis_|doorbell|домофон|вход|подъезд|двор|замок/i;
const INTERCOM_OPEN_BTN_RE =
  /open.?door|unlock|intercom.*open|vis_.*open|домофон.*откр|открыт.*двер/i;
const INTERCOM_REJECT_RE =
  /reject.?call|cancel.?call|hang.?up|decline.?call|сброс.*звон/i;
const INTERCOM_CALL_SENSOR_RE =
  /call.?status|intercom.*call|vis_.*call|doorbell.*call|звонок/i;
const INTERCOM_AUTO_RE = /auto.?open|автооткр/i;

function entityDomain(entityId: string): string {
  return entityId.split(".")[0] || "button";
}

export function defaultServiceForEntity(entityId: string): { domain: string; service: string } {
  const domain = entityDomain(entityId);
  if (domain === "lock") return { domain, service: "unlock" };
  if (domain === "button") return { domain, service: "press" };
  if (domain === "switch") return { domain, service: "turn_on" };
  if (domain === "script") return { domain, service: "turn_on" };
  return { domain, service: "press" };
}

function getFriendlyName(st: HaState): string {
  const raw = st.attributes?.friendly_name;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  const [, objectId = st.entity_id] = st.entity_id.split(".");
  return objectId.replace(/_/g, " ");
}

function isAvailable(st: HaState): boolean {
  const s = (st.state ?? "").toLowerCase();
  return s !== "unavailable" && s !== "unknown";
}

function combinedText(st: HaState): string {
  return `${st.entity_id} ${String(st.attributes?.friendly_name ?? "")}`;
}

export function emptyIntercomConfig(): DiscoveredIntercomConfig {
  return {
    discoveredAt: 0,
    callSensorEntityId: null,
    cameras: [],
    doors: [],
    rejectAction: null,
    hasUnlockActiveService: false,
  };
}

/**
 * Pure discovery function over Home Assistant states and services.
 */
export function discoverIntercomFromHa(
  states: HaState[],
  services: Array<{ domain: string; services: Record<string, unknown> }> = [],
  nowMs: number = Date.now(),
): DiscoveredIntercomConfig {
  // 1. Cameras: prefer intercom-matching cameras, fall back to all available cameras
  const allCameras = states.filter((s) => s.entity_id.startsWith("camera."));
  const matchedCameras = allCameras.filter((s) => INTERCOM_CAMERA_RE.test(combinedText(s)));
  const selectedCameras = matchedCameras.length > 0 ? matchedCameras : allCameras;

  selectedCameras.sort((a, b) => {
    const availDiff = Number(isAvailable(b)) - Number(isAvailable(a));
    if (availDiff !== 0) return availDiff;
    return a.entity_id.localeCompare(b.entity_id);
  });

  const cameras: DiscoveredCamera[] = selectedCameras.map((st, idx) => ({
    id: `cam_${idx}`,
    entityId: st.entity_id,
    name: getFriendlyName(st),
    isPrimary: idx === 0,
  }));

  // 2. Doors / unlock entities: locks matching intercom keywords (or all locks), plus open-door buttons/scripts
  const allLocks = states.filter((s) => s.entity_id.startsWith("lock."));
  const matchedLocks = allLocks.filter((s) => INTERCOM_LOCK_RE.test(combinedText(s)));
  const chosenLocks = matchedLocks.length > 0 ? matchedLocks : allLocks;

  const openButtons = states.filter(
    (s) =>
      (s.entity_id.startsWith("button.") ||
        s.entity_id.startsWith("switch.") ||
        s.entity_id.startsWith("script.")) &&
      INTERCOM_OPEN_BTN_RE.test(combinedText(s)) &&
      !INTERCOM_REJECT_RE.test(combinedText(s)) &&
      !INTERCOM_AUTO_RE.test(combinedText(s)),
  );

  const seenDoorEntities = new Set<string>();
  const rawDoors: HaState[] = [];
  for (const st of [...chosenLocks, ...openButtons]) {
    if (seenDoorEntities.has(st.entity_id)) continue;
    seenDoorEntities.add(st.entity_id);
    rawDoors.push(st);
  }

  rawDoors.sort((a, b) => {
    const availDiff = Number(isAvailable(b)) - Number(isAvailable(a));
    if (availDiff !== 0) return availDiff;
    return a.entity_id.localeCompare(b.entity_id);
  });

  const doors: DiscoveredDoor[] = rawDoors.map((st, idx) => {
    const svc = defaultServiceForEntity(st.entity_id);
    return {
      id: `door_${idx}`,
      entityId: st.entity_id,
      name: getFriendlyName(st),
      domain: svc.domain,
      service: svc.service,
    };
  });

  // 3. Reject / cancel call button
  const rejectCandidate = states.find(
    (s) =>
      (s.entity_id.startsWith("button.") || s.entity_id.startsWith("script.")) &&
      INTERCOM_REJECT_RE.test(combinedText(s)),
  );
  const rejectAction: DiscoveredRejectAction | null = rejectCandidate
    ? {
        entityId: rejectCandidate.entity_id,
        name: getFriendlyName(rejectCandidate),
        ...defaultServiceForEntity(rejectCandidate.entity_id),
      }
    : null;

  // 4. Call status sensor
  const callSensor = states.find(
    (s) =>
      (s.entity_id.startsWith("sensor.") || s.entity_id.startsWith("binary_sensor.")) &&
      INTERCOM_CALL_SENSOR_RE.test(combinedText(s)),
  );

  // 5. hikconnect.unlock_active service availability
  const hikDomain = services.find((d) => d.domain === "hikconnect");
  const hasUnlockActiveService = Boolean(
    hikDomain && Object.prototype.hasOwnProperty.call(hikDomain.services, "unlock_active"),
  );

  return {
    discoveredAt: nowMs,
    callSensorEntityId: callSensor?.entity_id ?? null,
    cameras,
    doors,
    rejectAction,
    hasUnlockActiveService,
  };
}

/**
 * Pick the best matching discovered camera for an incoming intercom ring event.
 */
export function matchCameraForRingEvent(
  config: DiscoveredIntercomConfig,
  attributes: Record<string, unknown> = {},
): { camera: DiscoveredCamera | null; sourceLabel: string } {
  if (config.cameras.length === 0) {
    return { camera: null, sourceLabel: "Домофон" };
  }

  // Try matching by string attributes (e.g. door_name, device_name, station_name, source)
  const hintStrings = [
    attributes.door_name,
    attributes.device_name,
    attributes.station_name,
    attributes.source,
    attributes.caller,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  for (const hint of hintStrings) {
    const found = config.cameras.find(
      (c) =>
        c.name.toLowerCase().includes(hint) ||
        c.entityId.toLowerCase().includes(hint) ||
        hint.includes(c.name.toLowerCase()),
    );
    if (found) {
      return { camera: found, sourceLabel: found.name };
    }
  }

  // Try matching by numeric device_number index if valid
  const devNum = Number(attributes.device_number);
  if (Number.isInteger(devNum) && devNum >= 0 && devNum < config.cameras.length) {
    const cam = config.cameras[devNum]!;
    return { camera: cam, sourceLabel: cam.name };
  }

  const primary = config.cameras[0]!;
  return { camera: primary, sourceLabel: primary.name };
}

export class IntercomDiscovery {
  private readonly ha?: HaClient;
  private readonly cachePath?: string;
  private readonly ttlMs: number;
  private readonly log: (msg: string) => void;
  private cached: DiscoveredIntercomConfig | null = null;
  private inflight: Promise<DiscoveredIntercomConfig> | null = null;

  constructor(opts: IntercomDiscoveryOptions = {}) {
    this.ha = opts.ha;
    this.cachePath = opts.cachePath;
    this.ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
    this.log = opts.log ?? ((msg: string) => console.log(`[intercom-discovery] ${msg}`));
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.cachePath || !existsSync(this.cachePath)) return;
    try {
      const raw = readFileSync(this.cachePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<DiscoveredIntercomConfig>;
      if (parsed && Array.isArray(parsed.cameras) && Array.isArray(parsed.doors)) {
        this.cached = {
          discoveredAt: typeof parsed.discoveredAt === "number" ? parsed.discoveredAt : 0,
          callSensorEntityId:
            typeof parsed.callSensorEntityId === "string" ? parsed.callSensorEntityId : null,
          cameras: parsed.cameras,
          doors: parsed.doors,
          rejectAction: parsed.rejectAction ?? null,
          hasUnlockActiveService: Boolean(parsed.hasUnlockActiveService),
        };
      }
    } catch {
      // ignore corrupted cache
    }
  }

  private saveToDisk(cfg: DiscoveredIntercomConfig): void {
    if (!this.cachePath) return;
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      writeFileSync(this.cachePath, JSON.stringify(cfg, null, 2), "utf-8");
    } catch (err) {
      this.log(`Failed to write intercom cache to ${this.cachePath}: ${String(err)}`);
    }
  }

  getCached(): DiscoveredIntercomConfig {
    return this.cached ?? emptyIntercomConfig();
  }

  async getConfig(forceRefresh: boolean = false): Promise<DiscoveredIntercomConfig> {
    const now = Date.now();
    if (!forceRefresh && this.cached && now - this.cached.discoveredAt < this.ttlMs) {
      return this.cached;
    }

    if (!this.ha?.hasToken()) {
      return this.cached ?? emptyIntercomConfig();
    }

    if (this.inflight) {
      return this.inflight;
    }

    this.inflight = (async () => {
      try {
        const [states, services] = await Promise.all([
          this.ha!.getStates(),
          this.ha!.getServices().catch(() => []),
        ]);
        const discovered = discoverIntercomFromHa(states, services, Date.now());
        this.cached = discovered;
        this.saveToDisk(discovered);
        this.log(
          `Discovered ${discovered.cameras.length} camera(s), ${discovered.doors.length} door(s), callSensor=${discovered.callSensorEntityId ?? "none"}, unlockActive=${discovered.hasUnlockActiveService}`,
        );
        return discovered;
      } catch (err) {
        this.log(`Discovery refresh failed, using cached config: ${String(err)}`);
        return this.cached ?? emptyIntercomConfig();
      } finally {
        this.inflight = null;
      }
    })();

    return this.inflight;
  }
}
