import { existsSync } from "node:fs";
import { type Bot, InputFile } from "grammy";
import { z } from "zod";
import type { AppConfig } from "./config";
import type { UiEngine } from "./core/engine";
import type { HaClient } from "./core/ha";
import type { IntercomDiscovery } from "./core/intercom-discovery";
import { formatZodError, ParseModeSchema, UiSchemaSchema } from "./core/schema";
import { getSystemHealth } from "./core/sysmon";
import { AVAILABLE_TEMPLATES, type TemplateRegistryDeps, resolveTemplate } from "./templates";
import { issueStreamToken, verifyStreamToken, verifyTelegramInitData } from "./webapp/auth";
import { captureStillPhoto, createMjpegStreamResponse, type PocoCameraSide } from "./webapp/camera";
import { renderWebAppHtml } from "./webapp/page";

export interface McpServerOptions {
  host: string;
  port: number;
  bot: Bot;
  engine: UiEngine;
  getDefaultChatId: () => string | null;
  templateDeps?: TemplateRegistryDeps;
  config?: AppConfig;
  ha?: HaClient;
  intercomDiscovery?: IntercomDiscovery;
  log?: (msg: string) => void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const NotifyBodySchema = z.object({
  text: z.string().min(1).max(4096),
  silent: z.boolean().default(false),
  parseMode: ParseModeSchema.optional(),
  chatId: z.union([z.string(), z.number()]).optional(),
  source: z.string().optional(),
  media: z
    .object({
      type: z.enum(["photo", "video", "document", "audio"]),
      path: z.string().min(1),
    })
    .optional(),
});

const SendMediaArgsSchema = z.object({
  type: z.enum(["photo", "video", "document", "audio"]),
  path: z.string().min(1),
  caption: z.string().max(1024).optional(),
  chat_id: z.union([z.string(), z.number()]).optional(),
  silent: z.boolean().optional(),
});

const SendTemplateArgsSchema = z.object({
  name: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  chat_id: z.union([z.string(), z.number()]).optional(),
  silent: z.boolean().optional(),
});

const SendSchemaArgsSchema = z.object({
  schema: z.unknown(),
  chat_id: z.union([z.string(), z.number()]).optional(),
  silent: z.boolean().optional(),
});

const MCP_TOOLS = [
  {
    name: "telegram_send_template",
    description: `Send a reusable interactive UI template to the Telegram group. Available templates: ${AVAILABLE_TEMPLATES.join(", ")}.`,
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          enum: [...AVAILABLE_TEMPLATES],
          description: "Template name",
        },
        params: {
          type: "object",
          description: "Template-specific parameters (see SCHEMA_GUIDE.md)",
        },
        chat_id: {
          type: "string",
          description: "Optional override chat ID (defaults to bound group)",
        },
        silent: {
          type: "boolean",
          description: "Send without notification sound",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "telegram_send_schema",
    description:
      "Validate and send a custom dynamic UI JSON schema (views, carousels, local/HA/AI buttons) to the Telegram group. Returns exact Zod validation errors if invalid.",
    inputSchema: {
      type: "object",
      properties: {
        schema: {
          type: "object",
          description: "UiSchema JSON matching SCHEMA_GUIDE.md",
        },
        chat_id: {
          type: "string",
          description: "Optional override chat ID (defaults to bound group)",
        },
        silent: {
          type: "boolean",
          description: "Send without notification sound",
        },
      },
      required: ["schema"],
    },
  },
  {
    name: "telegram_send_media",
    description: "Send a photo, video, document, or audio file to the Telegram group.",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["photo", "video", "document", "audio"],
        },
        path: {
          type: "string",
          description: "Local file path, HTTP URL, or Telegram file_id",
        },
        caption: {
          type: "string",
          description: "Optional caption (max 1024 chars)",
        },
        chat_id: {
          type: "string",
          description: "Optional override chat ID",
        },
        silent: {
          type: "boolean",
          description: "Send without notification sound",
        },
      },
      required: ["type", "path"],
    },
  },
];

function jsonRpcResult(id: string | number | null | undefined, result: unknown): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  });
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  data?: unknown,
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    },
    { status: 200 },
  );
}

function mcpToolText(text: string, isError: boolean = false) {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

async function sendTelegramMedia(
  bot: Bot,
  chatId: string,
  type: "photo" | "video" | "document" | "audio",
  source: string,
  opts: { caption?: string; silent?: boolean; parseMode?: "HTML" | "MarkdownV2" } = {},
) {
  const input =
    /^https?:\/\//i.test(source) || !existsSync(source) ? source : new InputFile(source);
  const common = {
    caption: opts.caption?.slice(0, 1024),
    parse_mode: opts.parseMode,
    disable_notification: opts.silent ?? false,
  };

  switch (type) {
    case "photo":
      return bot.api.sendPhoto(chatId, input, common);
    case "video":
      return bot.api.sendVideo(chatId, input, common);
    case "document":
      return bot.api.sendDocument(chatId, input, common);
    case "audio":
      return bot.api.sendAudio(chatId, input, common);
  }
}

export function startMcpServer(opts: McpServerOptions) {
  const log = opts.log ?? ((msg: string) => console.log(`[mcp] ${msg}`));
  const startedAt = Date.now();

  const resolveChatId = (override?: string | number): string => {
    const id = override !== undefined ? String(override) : opts.getDefaultChatId();
    if (!id) {
      throw new Error(
        "No Telegram chat_id configured yet. Set TELEGRAM_CHAT_ID or send /start in the group.",
      );
    }
    return id;
  };

  const server = Bun.serve({
    hostname: opts.host,
    port: opts.port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const isExternalProxy = Boolean(
        req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for"),
      );

      // --- Public (Cloudflare-tunneled) Telegram Mini App routes ---
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/webapp")) {
        return new Response(renderWebAppHtml(), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/api/webapp/auth") {
        if (!opts.config) {
          return Response.json({ ok: false, error: "Not configured" }, { status: 500 });
        }
        let body: { initData?: string };
        try {
          body = (await req.json()) as { initData?: string };
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
        }
        const user = verifyTelegramInitData(
          body.initData ?? "",
          opts.config.telegramBotToken,
          opts.config.telegramAllowedUsers,
        );
        if (!user) {
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 403 });
        }
        const token = issueStreamToken(user.id, opts.config.telegramBotToken);
        return Response.json({ ok: true, token, userId: user.id });
      }

      if (url.pathname.startsWith("/api/webapp/")) {
        if (!opts.config) {
          return Response.json({ ok: false, error: "Not configured" }, { status: 500 });
        }
        const tok = url.searchParams.get("t");
        const uid = verifyStreamToken(
          tok,
          opts.config.telegramBotToken,
          opts.config.telegramAllowedUsers,
        );
        if (uid === null) {
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 403 });
        }

        if (req.method === "GET" && url.pathname === "/api/webapp/stream") {
          const cam: PocoCameraSide = url.searchParams.get("cam") === "front" ? "front" : "back";
          return createMjpegStreamResponse(cam, (m) => log(`[webapp] ${m}`));
        }

        if (req.method === "POST" && url.pathname === "/api/webapp/snap") {
          const cam: PocoCameraSide = url.searchParams.get("cam") === "front" ? "front" : "back";
          try {
            const path = await captureStillPhoto(cam);
            const chatId = resolveChatId();
            await opts.bot.api.sendPhoto(chatId, new InputFile(path), {
              caption: cam === "front" ? "🤳 Кадр с фронтальной камеры POCO F1" : "📷 Кадр с задней камеры POCO F1",
            });
            return Response.json({ ok: true });
          } catch (err) {
            return Response.json(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }

        if (req.method === "GET" && url.pathname === "/api/webapp/intercom-config") {
          if (!opts.intercomDiscovery) {
            return Response.json({
              ok: true,
              config: {
                discoveredAt: 0,
                callSensorEntityId: null,
                cameras: [],
                doors: [],
                rejectAction: null,
                hasUnlockActiveService: false,
              },
            });
          }
          const forceRefresh = url.searchParams.get("refresh") === "1";
          const discovered = await opts.intercomDiscovery.getConfig(forceRefresh);
          return Response.json({ ok: true, config: discovered });
        }

        if (req.method === "GET" && url.pathname === "/api/webapp/intercom.jpg") {
          if (!opts.ha?.hasToken()) {
            return new Response("HA unavailable", { status: 503 });
          }
          const discovered = opts.intercomDiscovery
            ? await opts.intercomDiscovery.getConfig()
            : null;
          const which = url.searchParams.get("cam");
          let cams: string[] = [];
          if (which && discovered) {
            const matched = discovered.cameras.find(
              (c) => c.id === which || c.entityId === which,
            );
            if (matched) {
              cams = [matched.entityId];
            }
          }
          if (cams.length === 0 && discovered) {
            cams = discovered.cameras.map((c) => c.entityId);
          }
          if (cams.length === 0) {
            return new Response("No intercom cameras discovered", { status: 404 });
          }
          for (const cam of cams) {
            try {
              const bytes = await opts.ha.takeSnapshot(cam);
              return new Response(Buffer.from(bytes), {
                headers: {
                  "Content-Type": "image/jpeg",
                  "Cache-Control": "no-store",
                },
              });
            } catch {
              // try fallback camera
            }
          }
          return new Response("Intercom snapshot timeout", { status: 504 });
        }

        if (req.method === "POST" && url.pathname === "/api/webapp/intercom-action") {
          if (!opts.ha?.hasToken()) {
            return Response.json({ ok: false, error: "HA unavailable" }, { status: 503 });
          }
          const discovered = opts.intercomDiscovery
            ? await opts.intercomDiscovery.getConfig()
            : null;
          const actName = url.searchParams.get("action") ?? "";
          try {
            if (actName === "unlock_active") {
              if (!discovered?.hasUnlockActiveService) {
                return Response.json(
                  { ok: false, error: "unlock_active service not available" },
                  { status: 404 },
                );
              }
              await opts.ha.callService("hikconnect", "unlock_active");
            } else if (actName === "reject") {
              if (!discovered?.rejectAction) {
                return Response.json(
                  { ok: false, error: "No reject action discovered" },
                  { status: 404 },
                );
              }
              await opts.ha.callService(
                discovered.rejectAction.domain,
                discovered.rejectAction.service,
                undefined,
                { entity_id: discovered.rejectAction.entityId },
              );
            } else {
              const door = discovered?.doors.find(
                (d) => d.id === actName || d.entityId === actName,
              );
              if (!door) {
                return Response.json({ ok: false, error: "Unknown action" }, { status: 400 });
              }
              await opts.ha.callService(door.domain, door.service, undefined, {
                entity_id: door.entityId,
              });
            }
            return Response.json({ ok: true });
          } catch (err) {
            return Response.json(
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }

        return Response.json({ ok: false, error: "Not Found" }, { status: 404 });
      }

      if (req.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          chatId: opts.getDefaultChatId(),
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        });
      }

      // Block external Cloudflare-proxied requests from reaching local-only /mcp, /notify, /sysmon
      if (isExternalProxy) {
        return new Response("Forbidden", { status: 403 });
      }

      if (req.method === "GET" && url.pathname === "/sysmon") {
        return Response.json({
          ok: true,
          ...getSystemHealth(true),
          battery: opts.templateDeps?.battery?.battery?.getReport() ?? null,
        });
      }

      if (req.method === "POST" && url.pathname === "/notify") {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
        }

        const parsed = NotifyBodySchema.safeParse(body);
        if (!parsed.success) {
          return Response.json(
            { ok: false, error: formatZodError(parsed.error) },
            { status: 400 },
          );
        }

        try {
          const chatId = resolveChatId(parsed.data.chatId);
          const prefix = parsed.data.source ? `[${parsed.data.source}]\n` : "";
          const fullText = `${prefix}${parsed.data.text}`.slice(0, 4096);

          if (parsed.data.media) {
            const msg = await sendTelegramMedia(
              opts.bot,
              chatId,
              parsed.data.media.type,
              parsed.data.media.path,
              {
                caption: fullText,
                silent: parsed.data.silent,
                parseMode: parsed.data.parseMode,
              },
            );
            return Response.json({ ok: true, chatId, messageId: msg.message_id });
          }

          const msg = await opts.bot.api.sendMessage(chatId, fullText, {
            parse_mode: parsed.data.parseMode,
            disable_notification: parsed.data.silent,
          });
          return Response.json({ ok: true, chatId, messageId: msg.message_id });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return Response.json({ ok: false, error: message }, { status: 500 });
        }
      }

      if (req.method === "POST" && url.pathname === "/mcp") {
        let rpc: JsonRpcRequest;
        try {
          rpc = (await req.json()) as JsonRpcRequest;
        } catch {
          return jsonRpcError(null, -32700, "Parse error: invalid JSON");
        }

        const method = rpc.method ?? "";
        const id = rpc.id;

        if (method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }

        if (method === "ping") {
          return jsonRpcResult(id, {});
        }

        if (method === "initialize") {
          const clientProto =
            typeof rpc.params?.protocolVersion === "string"
              ? rpc.params.protocolVersion
              : "2025-03-26";
          return jsonRpcResult(id, {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: { name: "poco-telegram", version: "0.1.0" },
          });
        }

        if (method === "tools/list") {
          return jsonRpcResult(id, { tools: MCP_TOOLS });
        }

        if (method === "tools/call") {
          const toolName = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;

          try {
            if (toolName === "telegram_send_template") {
              const parsed = SendTemplateArgsSchema.safeParse(args);
              if (!parsed.success) {
                return jsonRpcResult(
                  id,
                  mcpToolText(
                    `Invalid arguments for telegram_send_template:\n${formatZodError(parsed.error)}`,
                    true,
                  ),
                );
              }
              const chatId = resolveChatId(parsed.data.chat_id);
              const schema = await resolveTemplate(
                parsed.data.name,
                parsed.data.params,
                opts.templateDeps,
              );
              const sent = await opts.engine.sendSchema(chatId, schema, {
                silent: parsed.data.silent,
              });
              return jsonRpcResult(
                id,
                mcpToolText(JSON.stringify({ ok: true, template: parsed.data.name, ...sent })),
              );
            }

            if (toolName === "telegram_send_schema") {
              const parsedArgs = SendSchemaArgsSchema.safeParse(args);
              if (!parsedArgs.success) {
                return jsonRpcResult(
                  id,
                  mcpToolText(
                    `Invalid arguments for telegram_send_schema:\n${formatZodError(parsedArgs.error)}`,
                    true,
                  ),
                );
              }
              const parsedSchema = UiSchemaSchema.safeParse(parsedArgs.data.schema);
              if (!parsedSchema.success) {
                return jsonRpcResult(
                  id,
                  mcpToolText(
                    `Schema validation failed. Fix these issues and retry:\n${formatZodError(parsedSchema.error)}`,
                    true,
                  ),
                );
              }
              const chatId = resolveChatId(parsedArgs.data.chat_id);
              const sent = await opts.engine.sendSchema(chatId, parsedSchema.data, {
                silent: parsedArgs.data.silent,
              });
              return jsonRpcResult(id, mcpToolText(JSON.stringify({ ok: true, ...sent })));
            }

            if (toolName === "telegram_send_media") {
              const parsed = SendMediaArgsSchema.safeParse(args);
              if (!parsed.success) {
                return jsonRpcResult(
                  id,
                  mcpToolText(
                    `Invalid arguments for telegram_send_media:\n${formatZodError(parsed.error)}`,
                    true,
                  ),
                );
              }
              const chatId = resolveChatId(parsed.data.chat_id);
              const msg = await sendTelegramMedia(
                opts.bot,
                chatId,
                parsed.data.type,
                parsed.data.path,
                { caption: parsed.data.caption, silent: parsed.data.silent },
              );
              return jsonRpcResult(
                id,
                mcpToolText(
                  JSON.stringify({ ok: true, chatId, messageId: msg.message_id }),
                ),
              );
            }

            return jsonRpcError(id, -32601, `Unknown tool: ${toolName}`);
          } catch (err) {
            const msg =
              err instanceof z.ZodError
                ? `Validation failed:\n${formatZodError(err)}`
                : err instanceof Error
                  ? err.message
                  : String(err);
            return jsonRpcResult(id, mcpToolText(msg, true));
          }
        }

        return jsonRpcError(id, -32601, `Method not found: ${method}`);
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  log(`Listening on http://${opts.host}:${opts.port} (/mcp, /notify, /health)`);
  return server;
}
