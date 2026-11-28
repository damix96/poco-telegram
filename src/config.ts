import { homedir } from "node:os";
import { resolve } from "node:path";

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return resolve(homedir(), inputPath.slice(2));
  }
  return resolve(inputPath);
}

export interface AppConfig {
  telegramBotToken: string;
  telegramChatId: string | null;
  telegramAllowedUsers: Set<number>;
  telegramBotUsername: string | null;
  telegramWebappUrl: string | null;
  pocoAssistUrl: string;
  pocoToken: string;
  haUrl: string;
  haToken: string | null;
  intercomCallSensor: string | null;
  intercomCachePath: string;
  mcpHost: string;
  mcpPort: number;
  stateDbPath: string;
  inboxDir: string;
  intercomSnapshotsDir: string;
  chargeLimitConf: string;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const portRaw = env.MCP_PORT ?? "8141";
  const mcpPort = Number.parseInt(portRaw, 10);
  if (!Number.isFinite(mcpPort) || mcpPort <= 0 || mcpPort > 65535) {
    throw new Error(`Invalid MCP_PORT: ${portRaw}`);
  }

  const allowedUsers = new Set<number>();
  if (env.TELEGRAM_ALLOWED_USERS?.trim()) {
    for (const part of env.TELEGRAM_ALLOWED_USERS.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const num = Number.parseInt(trimmed, 10);
      if (Number.isFinite(num)) {
        allowedUsers.add(num);
      }
    }
  }

  const rawBotUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@+/, "") || null;
  const rawWebappUrl = env.TELEGRAM_WEBAPP_URL?.trim().replace(/\/+$/, "") || null;

  return {
    telegramBotToken: (env.TELEGRAM_BOT_TOKEN ?? "").trim(),
    telegramChatId: env.TELEGRAM_CHAT_ID?.trim() || null,
    telegramAllowedUsers: allowedUsers,
    telegramBotUsername: rawBotUsername,
    telegramWebappUrl: rawWebappUrl,
    pocoAssistUrl: (env.POCO_ASSIST_URL ?? env.POCO_URL ?? "http://127.0.0.1:8140").replace(/\/+$/, ""),
    pocoToken: (env.POCO_TOKEN ?? "").trim(),
    haUrl: (env.HA_URL ?? "http://127.0.0.1:8123").replace(/\/+$/, ""),
    haToken: env.HA_TOKEN?.trim() || null,
    intercomCallSensor: env.INTERCOM_CALL_SENSOR?.trim() || null,
    intercomCachePath: env.INTERCOM_CACHE_PATH?.trim() || "state/intercom-cache.json",
    mcpHost: env.MCP_HOST?.trim() || "127.0.0.1",
    mcpPort,
    stateDbPath: env.STATE_DB_PATH?.trim() || "state/telegram.db",
    inboxDir: expandHome(env.INBOX_DIR?.trim() || "~/poco-assist/workspace/inbox"),
    intercomSnapshotsDir: expandHome(
      env.INTERCOM_SNAPSHOTS_DIR?.trim() || "~/poco-assist/workspace/intercom",
    ),
    chargeLimitConf: env.CHARGE_LIMIT_CONF?.trim() || "/etc/poco-charge-limit.conf",
  };
}
