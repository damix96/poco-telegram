import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { Bot, GrammyError } from "grammy";
import { type AppConfig, loadConfig } from "./config";
import { BatteryTracker } from "./core/battery";
import { UiEngine } from "./core/engine";
import { markdownToTelegramHtml } from "./core/format";
import { HaClient } from "./core/ha";
import { IntercomDiscovery, matchCameraForRingEvent } from "./core/intercom-discovery";
import { UiStore } from "./core/store";
import { getSystemHealth } from "./core/sysmon";
import { startMcpServer } from "./mcp";
import {
  buildBatteryTemplate,
  buildControlsTemplate,
  buildIntercomTemplate,
  resolveTemplate,
  type TemplateRegistryDeps,
} from "./templates";
import { type F1StatusInfo, readLocalF1Status } from "./templates/controls";

const STREAM_EDIT_INTERVAL_MS = 800;
const TELEGRAM_TEXT_LIMIT = 4096;

function log(scope: string, msg: string): void {
  console.log(`[${new Date().toISOString()}] [${scope}] ${msg}`);
}

function getSenderName(from?: {
  first_name?: string;
  last_name?: string;
  username?: string;
}): string {
  return (
    [from?.first_name, from?.last_name].filter(Boolean).join(" ") ||
    from?.username ||
    "Пользователь"
  );
}

function isNotModifiedError(err: unknown): boolean {
  if (err instanceof GrammyError) {
    return err.description.toLowerCase().includes("message is not modified");
  }
  return String(err).toLowerCase().includes("message is not modified");
}

function pocoAuthHeaders(config: AppConfig, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(config.pocoToken ? { Authorization: `Bearer ${config.pocoToken}` } : {}),
    ...extra,
  };
}

async function checkPocoAssistHealth(config: AppConfig): Promise<boolean> {
  try {
    const res = await fetch(`${config.pocoAssistUrl}/api/metrics`, {
      headers: pocoAuthHeaders(config),
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function downloadTelegramFile(
  bot: Bot,
  token: string,
  fileId: string,
  destPath: string,
): Promise<string> {
  const file = await bot.api.getFile(fileId);
  if (!file.file_path) {
    throw new Error(`Telegram file_path missing for file_id ${fileId}`);
  }
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download Telegram file (${res.status})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  mkdirSync(join(destPath, ".."), { recursive: true });
  writeFileSync(destPath, bytes);
  return destPath;
}

async function convertOggToPcm16k(oggPath: string, pcmPath: string): Promise<void> {
  const proc = Bun.spawn(
    ["ffmpeg", "-y", "-i", oggPath, "-ar", "16000", "-ac", "1", "-f", "s16le", pcmPath],
    { stdout: "ignore", stderr: "pipe" },
  );
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`ffmpeg failed (${exitCode}): ${stderr.slice(0, 300)}`);
  }
}

async function transcribePcmViaGigaAm(config: AppConfig, pcmPath: string): Promise<string> {
  const pcmBytes = await Bun.file(pcmPath).arrayBuffer();
  const res = await fetch(`${config.pocoAssistUrl}/api/transcribe`, {
    method: "POST",
    headers: pocoAuthHeaders(config, { "Content-Type": "application/octet-stream" }),
    body: pcmBytes,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`/api/transcribe failed (${res.status}): ${body}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const data = (await res.json()) as { text?: string; transcript?: string };
    return (data.text ?? data.transcript ?? "").trim();
  }
  return (await res.text()).trim();
}

function parseStreamChunk(line: string): { delta?: string; tool?: string; full?: string; done?: boolean } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(":")) return null;
  const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
  if (payload === "[DONE]") return { done: true };

  if (payload.startsWith("{")) {
    try {
      const obj = JSON.parse(payload) as Record<string, unknown>;
      if (obj.type === "delta" && typeof obj.text === "string") return { delta: obj.text };
      if (obj.type === "tool" && typeof obj.text === "string") return { tool: obj.text };
      if (obj.type === "done" || obj.done === true) {
        return {
          done: true,
          ...(typeof obj.text === "string" ? { full: obj.text } : {}),
        };
      }
      if (obj.type === "error" && typeof obj.error === "string") {
        throw new Error(obj.error);
      }
      if (typeof obj.delta === "string") return { delta: obj.delta };
      if (typeof obj.chunk === "string") return { delta: obj.chunk };
      if (typeof obj.content === "string") return { delta: obj.content };
      if (typeof obj.text === "string") return { full: obj.text };
      if (typeof obj.response === "string") return { full: obj.response };
      return null;
    } catch (err) {
      if (err instanceof Error && !err.message.includes("JSON")) throw err;
      return { delta: payload };
    }
  }

  return { delta: payload };
}

function escapeHtmlInline(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function sendFormattedReply(
  bot: Bot,
  chatId: string,
  rawText: string,
  replyToMessageId?: number,
): Promise<void> {
  const replyOpts = replyToMessageId ? { reply_parameters: { message_id: replyToMessageId } } : {};
  const html = markdownToTelegramHtml(rawText);
  try {
    await bot.api.sendMessage(chatId, html, { parse_mode: "HTML", ...replyOpts });
  } catch {
    await bot.api.sendMessage(chatId, rawText, replyOpts);
  }
}

async function streamPromptToTelegram(
  bot: Bot,
  config: AppConfig,
  chatId: string,
  formattedMessage: string,
  replyToMessageId?: number,
): Promise<void> {
  const placeholder = await bot.api.sendMessage(chatId, "⏳ Думаю...", {
    ...(replyToMessageId ? { reply_parameters: { message_id: replyToMessageId } } : {}),
  });

  let intentionText = "";
  let hadTool = false;
  let lastTool = "";
  let finalText = "";
  let lastStatusKey = "⏳ Думаю...";
  let lastEditAt = 0;

  const flushStatus = async (force: boolean = false) => {
    if (!force && Date.now() - lastEditAt < STREAM_EDIT_INTERVAL_MS) return;
    const base = intentionText.trim() || (hadTool ? "⏳ Выполняю..." : "⏳ Думаю...");
    const statusKey = `${base}\nTOOL:${lastTool}`;
    if (statusKey === lastStatusKey) return;

    const htmlBody = lastTool
      ? `${markdownToTelegramHtml(base)}\n<code>🔧 ${escapeHtmlInline(lastTool)}</code>`
      : markdownToTelegramHtml(base);

    try {
      await bot.api.editMessageText(chatId, placeholder.message_id, htmlBody.slice(0, TELEGRAM_TEXT_LIMIT), {
        parse_mode: "HTML",
      });
      lastStatusKey = statusKey;
      lastEditAt = Date.now();
    } catch (err) {
      if (isNotModifiedError(err)) {
        lastStatusKey = statusKey;
        lastEditAt = Date.now();
        return;
      }
      const plain = lastTool ? `${base}\n🔧 ${lastTool}` : base;
      await bot.api
        .editMessageText(chatId, placeholder.message_id, plain.slice(0, TELEGRAM_TEXT_LIMIT))
        .catch(() => {});
      lastStatusKey = statusKey;
      lastEditAt = Date.now();
    }
  };

  try {
    const res = await fetch(`${config.pocoAssistUrl}/api/message/stream`, {
      method: "POST",
      headers: pocoAuthHeaders(config, {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson, text/event-stream, text/plain",
      }),
      body: JSON.stringify({ text: formattedMessage }),
    });

    if (!res.ok || !res.body) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`poco-assist returned ${res.status}: ${errBody.slice(0, 300)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleParsed = async (parsed: { delta?: string; tool?: string; full?: string; done?: boolean } | null) => {
      if (!parsed) return;
      if (parsed.tool !== undefined) {
        hadTool = true;
        lastTool = parsed.tool;
        await flushStatus(true);
        return;
      }
      if (parsed.full !== undefined) {
        finalText = parsed.full;
        return;
      }
      if (parsed.delta !== undefined) {
        if (!hadTool) {
          intentionText += parsed.delta;
          await flushStatus(false);
        } else {
          finalText += parsed.delta;
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        await handleParsed(parseStreamChunk(line));
      }
    }

    if (buffer.trim()) {
      await handleParsed(parseStreamChunk(buffer));
    }

    const resolvedFinal = (finalText.trim() || intentionText.trim() || "✅ Готово.");

    if (hadTool) {
      // Keep status message (intention + last tool call), send final answer as a separate reply
      await flushStatus(true);
      for (let offset = 0; offset < resolvedFinal.length; offset += TELEGRAM_TEXT_LIMIT) {
        const chunk = resolvedFinal.slice(offset, offset + TELEGRAM_TEXT_LIMIT);
        await sendFormattedReply(bot, chatId, chunk, offset === 0 ? replyToMessageId : undefined);
      }
    } else {
      // Simple text reply (no tools): edit placeholder in-place with HTML formatting
      const firstChunk = resolvedFinal.slice(0, TELEGRAM_TEXT_LIMIT);
      try {
        await bot.api.editMessageText(chatId, placeholder.message_id, markdownToTelegramHtml(firstChunk), {
          parse_mode: "HTML",
        });
      } catch (err) {
        if (!isNotModifiedError(err)) {
          await bot.api.editMessageText(chatId, placeholder.message_id, firstChunk).catch(() => {});
        }
      }
      if (resolvedFinal.length > TELEGRAM_TEXT_LIMIT) {
        for (let offset = TELEGRAM_TEXT_LIMIT; offset < resolvedFinal.length; offset += TELEGRAM_TEXT_LIMIT) {
          const chunk = resolvedFinal.slice(offset, offset + TELEGRAM_TEXT_LIMIT);
          await sendFormattedReply(bot, chatId, chunk);
        }
      }
    }
  } catch (err) {
    const errText = `⚠️ Ошибка POCO Assist: ${err instanceof Error ? err.message : String(err)}`;
    await bot.api
      .editMessageText(chatId, placeholder.message_id, errText.slice(0, TELEGRAM_TEXT_LIMIT))
      .catch(() => {});
  }
}

function startProactiveWatchers(deps: {
  config: AppConfig;
  bot: Bot;
  store: UiStore;
  ha: HaClient;
  intercomDiscovery: IntercomDiscovery;
  callSensorEntityId: string | null;
  engine: UiEngine;
  getChatId: () => string | null;
  templateDeps: TemplateRegistryDeps;
}) {
  const { config, bot, store, ha, intercomDiscovery, callSensorEntityId, engine, getChatId, templateDeps } = deps;

  // 1. Intercom ring watcher
  const intercomHandle = ha.watchIntercomCalls(
    async (event) => {
      const chatId = getChatId();
      if (!chatId) return;
      const discovered = await intercomDiscovery.getConfig();
      const { camera, sourceLabel } = matchCameraForRingEvent(discovered, event.attributes ?? {});
      const title = `🔔 Звонок: ${sourceLabel}!`;
      log("intercom", `Ring detected on ${event.entityId} (${sourceLabel})`);

      const dmTargets = Array.from(config.telegramAllowedUsers).map(String);
      try {
        const schema = await buildIntercomTemplate(
          {
            title,
            ...(camera ? { cameraEntity: camera.entityId } : {}),
          },
          { ha, ...templateDeps.intercom },
        );
        await engine.sendSchema(chatId, schema);
        // Also send directly to allowed users' private chats so push notification always rings
        for (const uid of dmTargets) {
          if (uid !== chatId) {
            await engine.sendSchema(uid, schema).catch((err) => {
              log("intercom", `DM to ${uid} skipped: ${String(err)}`);
            });
          }
        }
      } catch (err) {
        log("intercom", `Failed to send intercom card: ${String(err)}`);
        await bot.api
          .sendMessage(chatId, `${title} (не удалось получить снимок)`)
          .catch(() => {});
        for (const uid of dmTargets) {
          if (uid !== chatId) {
            await bot.api.sendMessage(uid, title).catch(() => {});
          }
        }
      }
    },
    { entityId: callSensorEntityId, log: (m) => log("ha-ws", m) },
  );

  // 2. poco-assist metrics watcher (every 60s -> alert every 15 turns_total)
  const metricsTimer = setInterval(async () => {
    const chatId = getChatId();
    if (!chatId) return;
    try {
      const res = await fetch(`${config.pocoAssistUrl}/api/metrics`, {
        headers: pocoAuthHeaders(config),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;
      const metrics = (await res.json()) as {
        turns_total?: number;
        tokens_total?: number;
        input_tokens?: number;
        output_tokens?: number;
        context_tokens?: number;
        context_size?: number;
      };
      const turns = Number(metrics.turns_total ?? 0);
      if (!Number.isFinite(turns) || turns < 15) return;

      const bucket = Math.floor(turns / 15);
      const lastBucket = Number.parseInt(store.getKv("last_turns_alert_bucket") ?? "0", 10);
      if (bucket > lastBucket) {
        store.setKv("last_turns_alert_bucket", String(bucket));
        const tokensStr =
          metrics.tokens_total !== undefined
            ? `Токены: ${metrics.tokens_total}`
            : metrics.input_tokens !== undefined || metrics.output_tokens !== undefined
              ? `Токены: in=${metrics.input_tokens ?? 0} / out=${metrics.output_tokens ?? 0}`
              : null;
        const ctxVal = metrics.context_tokens ?? metrics.context_size;
        const ctxStr = ctxVal !== undefined ? `Контекст: ${ctxVal}` : null;

        const lines = [
          `📊 Счётчик запросов agy: ${turns}`,
          ...(tokensStr ? [tokensStr] : []),
          ...(ctxStr ? [ctxStr] : []),
        ];
        await bot.api.sendMessage(chatId, lines.join("\n"), { disable_notification: true });
      }
    } catch {
      // ignore transient network errors
    }
  }, 60_000);

  // 3. F1 health & battery watcher (every 2min)
  let lastAlertKey = "";
  let lastAlertAt = 0;
  const ALERT_COOLDOWN_MS = 15 * 60 * 1000;

  const healthTimer = setInterval(async () => {
    const chatId = getChatId();
    if (!chatId) return;

    const status = readLocalF1Status(config.chargeLimitConf);
    const pocoOk = await checkPocoAssistHealth(config);
    const issues: string[] = [];

    if (
      status.batteryPercent !== null &&
      status.chargeMin !== null &&
      status.batteryPercent < status.chargeMin
    ) {
      issues.push(
        `🔋 Низкий заряд F1: ${status.batteryPercent}% (порог CHARGE_MIN=${status.chargeMin}%)`,
      );
    }
    if (
      status.batteryPercent !== null &&
      status.chargeMax !== null &&
      status.batteryPercent > status.chargeMax
    ) {
      issues.push(
        `🔋 Превышен заряд F1: ${status.batteryPercent}% (порог CHARGE_MAX=${status.chargeMax}%)`,
      );
    }
    if (status.batteryTempC !== null && status.batteryTempC >= 45) {
      issues.push(`🌡 Перегрев батареи F1: ${status.batteryTempC}°C`);
    }
    if (!pocoOk) {
      issues.push("🔴 Служба poco-assist.service недоступна");
    }

    if (issues.length === 0) {
      lastAlertKey = "";
      return;
    }

    const key = issues.join("|");
    if (key === lastAlertKey && Date.now() - lastAlertAt < ALERT_COOLDOWN_MS) {
      return;
    }

    lastAlertKey = key;
    lastAlertAt = Date.now();
    await bot.api
      .sendMessage(chatId, `⚠️ Состояние POCO F1:\n${issues.join("\n")}`)
      .catch(() => {});
  }, 2 * 60_000);

  // 4. Battery drain-anomaly watcher (every 30 min, respects quiet hours 00:00–08:00, max 1/day)
  const batteryAlertTimer = setInterval(async () => {
    const chatId = getChatId();
    const tracker = templateDeps.battery?.battery;
    if (!chatId || !tracker) return;
    const hour = new Date().getHours();
    if (hour < 8) return; // Quiet hours 00:00-08:00

    const report = tracker.getReport();
    if (report.verdictLevel !== "warn" || report.todayDischargeHours < 2) return;

    const lastSent = Number.parseInt(store.getKv("last_battery_warn_at") ?? "0", 10);
    if (Date.now() - lastSent < 24 * 3_600_000) return;

    store.setKv("last_battery_warn_at", String(Date.now()));
    try {
      const schema = await buildBatteryTemplate({}, templateDeps.battery);
      await engine.sendSchema(chatId, schema);
    } catch (err) {
      log("battery", `Failed to send battery anomaly alert: ${String(err)}`);
    }
  }, 30 * 60_000);

  // 5. Hardware CPU / temperature / disk watcher (every 2 min, 0 LLM quota)
  let highLoadStreak = 0;
  let overheatStreak = 0;
  let lastSysAlertAt = 0;
  const SYS_ALERT_COOLDOWN_MS = 2 * 3_600_000;

  const sysmonTimer = setInterval(async () => {
    const chatId = getChatId();
    if (!chatId) return;
    const snap = getSystemHealth(false);

    if (snap.load5 > 2.5) highLoadStreak += 1;
    else highLoadStreak = 0;

    const isHot =
      (snap.cpuMaxTempC !== null && snap.cpuMaxTempC >= 65) ||
      (snap.batteryTempC !== null && snap.batteryTempC >= 41);
    if (isHot) overheatStreak += 1;
    else overheatStreak = 0;

    const isCriticalHeat =
      (snap.cpuMaxTempC !== null && snap.cpuMaxTempC >= 70) ||
      (snap.batteryTempC !== null && snap.batteryTempC >= 43);

    const sysIssues: string[] = [];
    if (overheatStreak >= 3) {
      sysIssues.push(
        `🔥 Перегрев: CPU ${snap.cpuMaxTempC ?? "?"}°C, батарея ${snap.batteryTempC ?? "?"}°C`,
      );
    }
    if (highLoadStreak >= 5) {
      sysIssues.push(`⚡ Устойчивая нагрузка CPU: load5=${snap.load5} (>10 мин)`);
    }
    if (snap.diskUsedPct !== null && snap.diskUsedPct >= 90) {
      sysIssues.push(`💾 Мало места на диске: занято ${snap.diskUsedPct}% (свободно ${snap.diskAvailGb ?? "?"} ГБ)`);
    }

    if (sysIssues.length === 0) return;

    const hour = new Date().getHours();
    if (hour < 8 && !isCriticalHeat) return; // Respect quiet hours unless critical overheat
    if (Date.now() - lastSysAlertAt < SYS_ALERT_COOLDOWN_MS) return;

    lastSysAlertAt = Date.now();
    const withProcs = getSystemHealth(true);
    const topStr = withProcs.topProcesses
      .slice(0, 3)
      .map((p) => `• ${p.comm} (PID ${p.pid}): ${p.cpuPct}% CPU, ${p.memPct}% RAM`)
      .join("\n");

    const msg = [
      "⚠️ Мониторинг железа POCO F1:",
      ...sysIssues,
      ...(topStr ? ["\nТоп процессов по CPU:", topStr] : []),
    ].join("\n");

    await bot.api.sendMessage(chatId, msg).catch(() => {});
  }, 2 * 60_000);

  return () => {
    intercomHandle.stop();
    clearInterval(metricsTimer);
    clearInterval(healthTimer);
    clearInterval(batteryAlertTimer);
    clearInterval(sysmonTimer);
  };
}

async function main() {
  const config = loadConfig();
  if (!config.telegramBotToken) {
    throw new Error("TELEGRAM_BOT_TOKEN is required. Copy .env.example to .env and configure it.");
  }

  const store = new UiStore(config.stateDbPath);
  store.startCleanupTimer();

  const battery = new BatteryTracker("state/battery.db");
  battery.startPolling(2 * 60_000);

  const ha = new HaClient({ baseUrl: config.haUrl, token: config.haToken });
  const intercomDiscovery = new IntercomDiscovery({
    ha,
    cachePath: config.intercomCachePath,
    log: (m) => log("intercom-discovery", m),
  });
  const initialIntercom = await intercomDiscovery.getConfig();
  const callSensorEntityId = config.intercomCallSensor ?? initialIntercom.callSensorEntityId;

  const bot = new Bot(config.telegramBotToken);

  const getChatId = (): string | null => config.telegramChatId ?? store.getKv("chat_id");
  const getBotUsername = (): string | null =>
    bot.botInfo?.username ?? config.telegramBotUsername ?? null;

  const getF1Status = async (): Promise<F1StatusInfo> => {
    const local = readLocalF1Status(config.chargeLimitConf);
    local.pocoAssistOk = await checkPocoAssistHealth(config);
    return local;
  };

  const templateDeps: TemplateRegistryDeps = {
    ha,
    intercom: {
      discovery: intercomDiscovery,
      defaultSnapshotsDir: config.intercomSnapshotsDir,
      getBotUsername,
      webappUrl: config.telegramWebappUrl,
    },
    controls: {
      chargeLimitConf: config.chargeLimitConf,
      getF1Status,
      battery,
      getBotUsername,
      webappUrl: config.telegramWebappUrl,
    },
    battery: {
      battery,
    },
  };

  const engine = new UiEngine({
    bot,
    store,
    ha,
    resolveTemplate: (name, params) => resolveTemplate(name, params, templateDeps),
    onAsk: async ({ chatId, userName, prompt }) => {
      const formatted = `[Канал: Telegram, от: ${userName}]\n${prompt}`;
      await streamPromptToTelegram(bot, config, chatId, formatted);
    },
    log: (m) => log("ui-engine", m),
  });

  // Group & user whitelist middleware (with auto-capture on first /start if chat_id is unset)
  bot.use(async (ctx, next) => {
    if (config.telegramAllowedUsers.size > 0) {
      const userId = ctx.from?.id;
      if (userId === undefined || !config.telegramAllowedUsers.has(userId)) {
        return; // Ignore messages and callback_queries from non-allowed users
      }
    }

    const incomingChatId = ctx.chat?.id !== undefined ? String(ctx.chat.id) : null;
    if (!incomingChatId) return;

    const boundChatId = getChatId();
    if (!boundChatId) {
      const text = ctx.message?.text ?? "";
      if (text.startsWith("/start")) {
        store.setKv("chat_id", incomingChatId);
        log("bot", `Bound TELEGRAM_CHAT_ID=${incomingChatId} from /start`);
        await ctx.reply(
          `✅ Группа привязана (chat_id: ${incomingChatId}).\nДоступные команды: /controls, /intercom`,
        );
        return;
      }
      log("bot", `Ignoring message from ${incomingChatId} until /start binds the group`);
      return;
    }

    if (incomingChatId !== boundChatId) {
      // Allow whitelisted owners to use /live in private chat to open Mini App directly
      const isPrivateAllowed =
        ctx.chat?.type === "private" &&
        ctx.from?.id !== undefined &&
        config.telegramAllowedUsers.has(ctx.from.id) &&
        (Boolean(ctx.callbackQuery) ||
          ctx.message?.text?.startsWith("/live") ||
          ctx.message?.text?.startsWith("/start"));
      if (!isPrivateAllowed) {
        return; // Ignore all non-whitelisted chats silently
      }
    }

    return next();
  });

  engine.registerCallbacks(bot);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "🤖 POCO Assist на связи.\nПишите текст, отправляйте голос или файлы — отвечаю прямо сюда.\nКоманды: /controls, /intercom",
    );
  });

  bot.command(["menu", "controls"], async (ctx) => {
    const schema = await buildControlsTemplate({}, { ha, ...templateDeps.controls });
    await engine.sendSchema(ctx.chat.id, schema);
  });

  bot.command("intercom", async (ctx) => {
    const schema = await buildIntercomTemplate({}, { ha, ...templateDeps.intercom });
    await engine.sendSchema(ctx.chat.id, schema);
  });

  bot.command("battery", async (ctx) => {
    const schema = await buildBatteryTemplate({}, templateDeps.battery);
    await engine.sendSchema(ctx.chat.id, schema);
  });

  bot.command("live", async (ctx) => {
    const isPrivate = ctx.chat.type === "private";
    const baseWeb = config.telegramWebappUrl;
    const botUsername = getBotUsername();
    if (isPrivate && baseWeb) {
      await ctx.reply("📹 Живое видео POCO F1 (запускается только пока открыто окно):", {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📷 Задняя (IMX363)", web_app: { url: `${baseWeb}?cam=back` } },
              { text: "🤳 Фронталка (S5K3T1)", web_app: { url: `${baseWeb}?cam=front` } },
            ],
            [{ text: "🚪 Домофон", web_app: { url: `${baseWeb}?cam=intercom` } }],
          ],
        },
      });
      return;
    }

    if (botUsername) {
      await ctx.reply("📹 Живое видео POCO F1 (запускается только пока открыто окно):", {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📷 Задняя (IMX363)", url: `https://t.me/${botUsername}/live?startapp=back` },
              { text: "🤳 Фронталка (S5K3T1)", url: `https://t.me/${botUsername}/live?startapp=front` },
            ],
            [{ text: "🚪 Домофон", url: `https://t.me/${botUsername}/live?startapp=intercom` }],
          ],
        },
      });
      return;
    }

    if (baseWeb) {
      await ctx.reply("📹 Живое видео POCO F1:", {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "📷 Задняя (IMX363)", url: `${baseWeb}?cam=back` },
              { text: "🤳 Фронталка (S5K3T1)", url: `${baseWeb}?cam=front` },
            ],
            [{ text: "🚪 Домофон", url: `${baseWeb}?cam=intercom` }],
          ],
        },
      });
      return;
    }

    await ctx.reply(
      "⚠️ Mini App не настроен: укажите TELEGRAM_WEBAPP_URL или TELEGRAM_BOT_USERNAME в .env.",
    );
  });

  // Text messages
  bot.on("message:text", async (ctx) => {
    if (ctx.message.text.startsWith("/")) return;
    const sender = getSenderName(ctx.from);
    const formatted = `[Канал: Telegram, от: ${sender}]\n${ctx.message.text}`;
    await streamPromptToTelegram(
      bot,
      config,
      String(ctx.chat.id),
      formatted,
      ctx.message.message_id,
    );
  });

  // Voice messages -> ffmpeg -> 16kHz s16le mono PCM -> GigaAM -> agy -> text reply
  bot.on("message:voice", async (ctx) => {
    const sender = getSenderName(ctx.from);
    const stamp = `${Date.now()}-${ctx.message.message_id}`;
    const oggPath = join(tmpdir(), `poco-voice-${stamp}.ogg`);
    const pcmPath = join(tmpdir(), `poco-voice-${stamp}.pcm`);

    try {
      await downloadTelegramFile(bot, config.telegramBotToken, ctx.message.voice.file_id, oggPath);
      await convertOggToPcm16k(oggPath, pcmPath);
      const transcript = await transcribePcmViaGigaAm(config, pcmPath);
      if (!transcript) {
        await ctx.reply("🎙 Не удалось распознать речь.", {
          reply_parameters: { message_id: ctx.message.message_id },
        });
        return;
      }

      const formatted = `[Канал: Telegram (голос), от: ${sender}]\n${transcript}`;
      await streamPromptToTelegram(
        bot,
        config,
        String(ctx.chat.id),
        formatted,
        ctx.message.message_id,
      );
    } catch (err) {
      await ctx.reply(
        `⚠️ Ошибка обработки голосового: ${err instanceof Error ? err.message : String(err)}`,
        { reply_parameters: { message_id: ctx.message.message_id } },
      );
    } finally {
      for (const p of [oggPath, pcmPath]) {
        try {
          unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
  });

  // Photo / Video / Document -> save to INBOX_DIR -> pass path + caption to agy
  bot.on(["message:photo", "message:video", "message:document"], async (ctx) => {
    const sender = getSenderName(ctx.from);
    mkdirSync(config.inboxDir, { recursive: true });

    let fileId: string;
    let fileName: string;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");

    if (ctx.message.photo && ctx.message.photo.length > 0) {
      const largest = ctx.message.photo[ctx.message.photo.length - 1]!;
      fileId = largest.file_id;
      fileName = `photo-${stamp}.jpg`;
    } else if (ctx.message.video) {
      fileId = ctx.message.video.file_id;
      const ext = extname(ctx.message.video.file_name ?? "") || ".mp4";
      fileName = `video-${stamp}${ext}`;
    } else if (ctx.message.document) {
      fileId = ctx.message.document.file_id;
      const safeOriginal = (ctx.message.document.file_name ?? `file-${stamp}`).replace(
        /[^a-zA-Z0-9._-]/g,
        "_",
      );
      fileName = `${stamp}-${safeOriginal}`;
    } else {
      return;
    }

    const destPath = join(config.inboxDir, fileName);
    try {
      await downloadTelegramFile(bot, config.telegramBotToken, fileId, destPath);
      const caption = ctx.message.caption?.trim() ?? "";
      const formatted = [
        `[Канал: Telegram, от: ${sender}]`,
        `[Файл: ${destPath}]`,
        ...(caption ? [caption] : []),
      ].join("\n");

      await streamPromptToTelegram(
        bot,
        config,
        String(ctx.chat.id),
        formatted,
        ctx.message.message_id,
      );
    } catch (err) {
      await ctx.reply(
        `⚠️ Не удалось сохранить файл: ${err instanceof Error ? err.message : String(err)}`,
        { reply_parameters: { message_id: ctx.message.message_id } },
      );
    }
  });

  bot.catch((err) => {
    log("bot", `Unhandled grammY error: ${String(err.error)}`);
  });

  const mcpServer = startMcpServer({
    host: config.mcpHost,
    port: config.mcpPort,
    bot,
    engine,
    getDefaultChatId: getChatId,
    templateDeps,
    config,
    ha,
    intercomDiscovery,
    log: (m) => log("mcp", m),
  });

  const stopWatchers = startProactiveWatchers({
    config,
    bot,
    store,
    ha,
    intercomDiscovery,
    callSensorEntityId,
    engine,
    getChatId,
    templateDeps,
  });

  const shutdown = () => {
    log("bot", "Shutting down...");
    stopWatchers();
    battery.close();
    mcpServer.stop();
    bot.stop();
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  log("bot", `Starting Telegram long polling (bound chat_id: ${getChatId() ?? "unbound"})`);
  await bot.start();
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
