import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

export interface IntercomRingEvent {
  entityId: string;
  oldState: string | null;
  newState: string;
  attributes: Record<string, unknown>;
  timestamp: string;
}

export interface WatchHandle {
  stop: () => void;
}

function extractTokenFromMcpConfig(configPath: string): string | null {
  if (!existsSync(configPath)) return null;
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw) as {
      mcpServers?: Record<
        string,
        {
          env?: Record<string, string>;
          headers?: Record<string, string>;
          args?: string[];
        }
      >;
    };

    const servers = parsed.mcpServers ?? {};
    for (const [name, srv] of Object.entries(servers)) {
      const isHaLike = /home.?assistant|hass|ha\b/i.test(name);
      if (srv.env) {
        for (const key of ["HA_TOKEN", "HOME_ASSISTANT_TOKEN", "HASS_TOKEN", "HA_ACCESS_TOKEN"]) {
          if (srv.env[key]?.trim()) return srv.env[key].trim();
        }
      }
      if (srv.headers) {
        const auth = srv.headers.Authorization ?? srv.headers.authorization;
        if (auth && isHaLike) {
          const match = auth.match(/^Bearer\s+(.+)$/i);
          if (match?.[1]?.trim()) return match[1].trim();
        }
      }
    }

    // Fallback: scan any server header with Bearer token if server name wasn't HA-like
    for (const srv of Object.values(servers)) {
      const auth = srv.headers?.Authorization ?? srv.headers?.authorization;
      if (auth) {
        const match = auth.match(/^Bearer\s+(.+)$/i);
        if (match?.[1]?.trim()) return match[1].trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveHaToken(explicitToken?: string | null): string | null {
  if (explicitToken?.trim()) return explicitToken.trim();
  if (process.env.HA_TOKEN?.trim()) return process.env.HA_TOKEN.trim();
  const mcpConfigPath = join(homedir(), ".gemini", "config", "mcp_config.json");
  return extractTokenFromMcpConfig(mcpConfigPath);
}

export class HaClient {
  readonly baseUrl: string;
  private token: string | null;

  constructor(opts: { baseUrl?: string; token?: string | null } = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://127.0.0.1:8123").replace(/\/+$/, "");
    this.token = resolveHaToken(opts.token);
  }

  hasToken(): boolean {
    return Boolean(this.token);
  }

  private getHeaders(extra: Record<string, string> = {}): Record<string, string> {
    if (!this.token) {
      throw new Error(
        "Home Assistant token is not configured (set HA_TOKEN or ~/.gemini/config/mcp_config.json)",
      );
    }
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  async callService(
    domain: string,
    service: string,
    data?: Record<string, unknown>,
    target?: Record<string, unknown>,
  ): Promise<unknown> {
    const payload: Record<string, unknown> = {
      ...(data ?? {}),
      ...(target ?? {}),
    };
    const res = await fetch(`${this.baseUrl}/api/services/${domain}/${service}`, {
      method: "POST",
      headers: this.getHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HA callService ${domain}.${service} failed (${res.status}): ${body}`);
    }

    return res.json().catch(() => ({}));
  }

  async getStates(): Promise<HaState[]> {
    const res = await fetch(`${this.baseUrl}/api/states`, {
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HA getStates failed (${res.status}): ${body}`);
    }
    return (await res.json()) as HaState[];
  }

  async getServices(): Promise<Array<{ domain: string; services: Record<string, unknown> }>> {
    const res = await fetch(`${this.baseUrl}/api/services`, {
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HA getServices failed (${res.status}): ${body}`);
    }
    return (await res.json()) as Array<{ domain: string; services: Record<string, unknown> }>;
  }

  async getState(entityId: string): Promise<HaState | null> {
    const res = await fetch(`${this.baseUrl}/api/states/${encodeURIComponent(entityId)}`, {
      headers: this.getHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HA getState(${entityId}) failed (${res.status}): ${body}`);
    }
    return (await res.json()) as HaState;
  }

  async takeSnapshot(cameraEntity: string, savePath?: string): Promise<Uint8Array> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(
        `${this.baseUrl}/api/camera_proxy/${encodeURIComponent(cameraEntity)}`,
        {
          headers: this.getHeaders(),
          signal: AbortSignal.timeout(25_000),
        },
      );
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (savePath) {
          mkdirSync(dirname(savePath), { recursive: true });
          writeFileSync(savePath, bytes);
        }
        return bytes;
      }
      const body = await res.text().catch(() => "");
      lastErr = new Error(`HA takeSnapshot(${cameraEntity}) failed (${res.status}): ${body}`);
      // Cold Hik-Connect stream can hit HA's 10s proxy edge on attempt 1 while warming up; retry once
      if (res.status !== 500) break;
    }
    throw lastErr!;
  }

  watchIntercomCalls(
    onRing: (event: IntercomRingEvent) => void | Promise<void>,
    options: { entityId?: string | null; log?: (msg: string) => void } = {},
  ): WatchHandle {
    const entityId = options.entityId?.trim() || null;
    const log = options.log ?? ((msg: string) => console.log(`[ha-ws] ${msg}`));
    if (!entityId) {
      log("No intercom call sensor configured or discovered; skipping intercom WebSocket watcher");
      return { stop: () => {} };
    }
    let stopped = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 2000;
    let msgId = 1;

    const wsUrl = this.baseUrl.replace(/^http/i, "ws") + "/api/websocket";

    const scheduleReconnect = () => {
      if (stopped) return;
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      reconnectTimer = setTimeout(connect, delay);
    };

    const connect = () => {
      if (stopped) return;
      if (!this.token) {
        log("No HA token configured; skipping intercom WebSocket watcher");
        return;
      }

      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        log(`WebSocket init failed: ${String(err)}`);
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        backoffMs = 2000;
      };

      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === "auth_required") {
          ws?.send(JSON.stringify({ type: "auth", access_token: this.token }));
          return;
        }

        if (msg.type === "auth_ok") {
          log(`Authenticated to HA WebSocket; subscribing to ${entityId}`);
          ws?.send(
            JSON.stringify({
              id: msgId++,
              type: "subscribe_events",
              event_type: "state_changed",
            }),
          );
          return;
        }

        if (msg.type === "auth_invalid") {
          log(`HA WebSocket auth_invalid: ${String(msg.message ?? "")}`);
          stopped = true;
          ws?.close();
          return;
        }

        if (msg.type === "event") {
          const event = msg.event as
            | {
                data?: {
                  entity_id?: string;
                  old_state?: { state?: string } | null;
                  new_state?: { state?: string; attributes?: Record<string, unknown> } | null;
                };
                time_fired?: string;
              }
            | undefined;
          const data = event?.data;
          if (!data || data.entity_id !== entityId) return;
          const oldState = data.old_state?.state ?? null;
          const newState = data.new_state?.state ?? "";
          if (newState.toLowerCase() === "ringing" && oldState?.toLowerCase() !== "ringing") {
            void Promise.resolve(
              onRing({
                entityId,
                oldState,
                newState,
                attributes: data.new_state?.attributes ?? {},
                timestamp: event?.time_fired ?? new Date().toISOString(),
              }),
            ).catch((err) => log(`onRing callback error: ${String(err)}`));
          }
        }
      };

      ws.onerror = () => {
        // onclose will trigger reconnect
      };

      ws.onclose = () => {
        ws = null;
        if (!stopped) {
          log(`Disconnected from HA WebSocket; reconnecting in ${backoffMs}ms`);
          scheduleReconnect();
        }
      };
    };

    connect();

    return {
      stop: () => {
        stopped = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        ws?.close();
        ws = null;
      },
    };
  }
}
