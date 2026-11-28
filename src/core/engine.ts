import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { Bot, GrammyError, InlineKeyboard, InputFile, InputMediaBuilder } from "grammy";
import type { Message } from "grammy/types";
import type { HaClient } from "./ha";
import {
  type AnyView,
  type Button,
  type ButtonRow,
  type CarouselView,
  type MediaRef,
  type ParseMode,
  type UiSchema,
  UiSchemaSchema,
  type View,
} from "./schema";
import type { MsgKind, UiSession, UiStore } from "./store";

export interface AskCallbackEvent {
  chatId: string;
  userName: string;
  prompt: string;
  uid: string;
  key: string;
}

export type TemplateResolver = (
  name: string,
  params?: Record<string, unknown>,
) => Promise<UiSchema> | UiSchema;

export interface UiEngineOptions {
  bot: Bot;
  store: UiStore;
  ha?: HaClient;
  onAsk?: (event: AskCallbackEvent) => void | Promise<void>;
  resolveTemplate?: TemplateResolver;
  log?: (msg: string) => void;
}

export interface RenderedView {
  msgKind: MsgKind;
  text: string;
  parseMode?: ParseMode;
  media?: MediaRef;
  keyboard: InlineKeyboard;
}

const CALLBACK_PREFIX = /^ui:([a-f0-9]+):([a-zA-Z0-9_-]+)$/;
const KEY_PREV = "__prev";
const KEY_NEXT = "__next";
const KEY_NOOP = "__noop";

function isMessageNotModifiedError(err: unknown): boolean {
  if (err instanceof GrammyError) {
    return err.description.toLowerCase().includes("message is not modified");
  }
  return String(err).toLowerCase().includes("message is not modified");
}

function isUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}

function extractFileIdFromMessage(msg: Message): string | null {
  if ("photo" in msg && msg.photo && msg.photo.length > 0) {
    return msg.photo[msg.photo.length - 1]!.file_id;
  }
  if ("video" in msg && msg.video) {
    return msg.video.file_id;
  }
  return null;
}

export class UiEngine {
  private bot: Bot;
  private store: UiStore;
  private ha?: HaClient;
  private onAsk?: (event: AskCallbackEvent) => void | Promise<void>;
  private resolveTemplate?: TemplateResolver;
  private log: (msg: string) => void;

  constructor(opts: UiEngineOptions) {
    this.bot = opts.bot;
    this.store = opts.store;
    this.ha = opts.ha;
    this.onAsk = opts.onAsk;
    this.resolveTemplate = opts.resolveTemplate;
    this.log = opts.log ?? ((msg: string) => console.log(`[ui-engine] ${msg}`));
  }

  private resolveMediaInput(
    media: MediaRef,
    sessionFileIds?: Record<string, string>,
  ): string | InputFile {
    const fromSession = sessionFileIds?.[media.source];
    if (fromSession) return fromSession;

    const fromCache = this.store.getCachedFileId(media.source);
    if (fromCache) return fromCache;

    if (isUrl(media.source)) {
      return media.source;
    }

    if (existsSync(media.source)) {
      return new InputFile(media.source);
    }

    // Assume Telegram file_id directly
    return media.source;
  }

  buildRenderedView(
    uid: string,
    view: AnyView,
    carouselIndex: number,
    consumedKeys: string[],
  ): RenderedView {
    const consumed = new Set(consumedKeys);
    const keyboard = new InlineKeyboard();

    const appendRows = (rows: ButtonRow[]) => {
      for (const row of rows) {
        if (row.length === 0) continue;
        for (const btn of row) {
          if (btn.action.type === "url") {
            keyboard.url(btn.label, btn.action.url);
            continue;
          }
          const isConsumed = btn.action.type === "ask" && btn.action.once && consumed.has(btn.key);
          const label = isConsumed ? `✓ ${btn.label}` : btn.label;
          keyboard.text(label, `ui:${uid}:${btn.key}`);
        }
        keyboard.row();
      }
    };

    if (view.kind === "view") {
      appendRows(view.buttons);
      const msgKind: MsgKind = view.media ? view.media.type : "text";
      return {
        msgKind,
        text: view.text,
        parseMode: view.parseMode,
        media: view.media,
        keyboard,
      };
    }

    // Carousel view
    const total = view.items.length;
    const safeIdx = ((carouselIndex % total) + total) % total;
    const item = view.items[safeIdx]!;

    const captionParts: string[] = [];
    if (view.title) captionParts.push(view.title);
    if (item.caption) captionParts.push(item.caption);
    const text = captionParts.join("\n\n") || `${safeIdx + 1} / ${total}`;

    // Per-item action buttons
    appendRows(item.buttons);

    // Carousel navigation row [◀] [1/N] [▶]
    if (total > 1) {
      keyboard
        .text("◀", `ui:${uid}:${KEY_PREV}`)
        .text(`${safeIdx + 1}/${total}`, `ui:${uid}:${KEY_NOOP}`)
        .text("▶", `ui:${uid}:${KEY_NEXT}`)
        .row();
    }

    // Footer buttons (e.g. Back)
    appendRows(view.footerButtons);

    return {
      msgKind: item.media.type,
      text,
      parseMode: item.parseMode,
      media: item.media,
      keyboard,
    };
  }

  private async sendNewMessage(
    chatId: string,
    rendered: RenderedView,
    opts?: { silent?: boolean; sessionFileIds?: Record<string, string> },
  ): Promise<{ message: Message; fileId: string | null }> {
    const reply_markup = rendered.keyboard;
    const disable_notification = opts?.silent ?? false;

    let msg: Message;
    if (rendered.msgKind === "text" || !rendered.media) {
      msg = await this.bot.api.sendMessage(chatId, rendered.text, {
        parse_mode: rendered.parseMode,
        reply_markup,
        disable_notification,
      });
    } else if (rendered.msgKind === "photo") {
      const input = this.resolveMediaInput(rendered.media, opts?.sessionFileIds);
      msg = await this.bot.api.sendPhoto(chatId, input, {
        caption: rendered.text.slice(0, 1024),
        parse_mode: rendered.parseMode,
        reply_markup,
        disable_notification,
      });
    } else {
      const input = this.resolveMediaInput(rendered.media, opts?.sessionFileIds);
      msg = await this.bot.api.sendVideo(chatId, input, {
        caption: rendered.text.slice(0, 1024),
        parse_mode: rendered.parseMode,
        reply_markup,
        disable_notification,
      });
    }

    const fileId = extractFileIdFromMessage(msg);
    if (fileId && rendered.media) {
      this.store.setCachedFileId(rendered.media.source, rendered.media.type, fileId);
    }

    return { message: msg, fileId };
  }

  async sendSchema(
    chatId: string | number,
    rawSchema: UiSchema,
    opts?: { silent?: boolean },
  ): Promise<{ uid: string; chatId: string; messageId: number }> {
    const schema = UiSchemaSchema.parse(rawSchema);
    const uid = randomBytes(4).toString("hex");
    const targetChatId = String(chatId);
    const startView = schema.views[schema.start]!;
    const rendered = this.buildRenderedView(uid, startView, 0, []);

    const { message, fileId } = await this.sendNewMessage(targetChatId, rendered, {
      silent: opts?.silent,
    });

    const fileIds: Record<string, string> = {};
    if (fileId && rendered.media) {
      fileIds[rendered.media.source] = fileId;
    }

    this.store.saveSession({
      uid,
      chatId: targetChatId,
      messageId: message.message_id,
      msgKind: rendered.msgKind,
      schema,
      currentView: schema.start,
      carouselIndex: 0,
      history: [],
      consumedKeys: [],
      fileIds,
    });

    return {
      uid,
      chatId: targetChatId,
      messageId: message.message_id,
    };
  }

  private async updateRenderedMessage(session: UiSession, rendered: RenderedView): Promise<UiSession> {
    const isMediaNow = session.msgKind !== "text";
    const isMediaNext = rendered.msgKind !== "text";

    // Telegram cannot edit text <-> media in-place; replace cleanly
    if (isMediaNow !== isMediaNext) {
      const oldMessageId = session.messageId;
      const { message, fileId } = await this.sendNewMessage(session.chatId, rendered, {
        sessionFileIds: session.fileIds,
      });

      const nextFileIds = { ...session.fileIds };
      if (fileId && rendered.media) {
        nextFileIds[rendered.media.source] = fileId;
      }

      const updated =
        this.store.updateSession(session.uid, {
          messageId: message.message_id,
          msgKind: rendered.msgKind,
          fileIds: nextFileIds,
        }) ?? session;

      try {
        await this.bot.api.deleteMessage(session.chatId, oldMessageId);
      } catch {
        // Message may be > 48h old; try clearing keyboard instead
        await this.bot.api
          .editMessageReplyMarkup(session.chatId, oldMessageId, { reply_markup: undefined })
          .catch(() => {});
      }

      return updated;
    }

    if (!isMediaNext) {
      try {
        await this.bot.api.editMessageText(session.chatId, session.messageId, rendered.text, {
          parse_mode: rendered.parseMode,
          reply_markup: rendered.keyboard,
        });
      } catch (err) {
        if (!isMessageNotModifiedError(err)) throw err;
      }
      return session;
    }

    // Media -> Media: use editMessageMedia (caches returned file_id)
    if (!rendered.media) return session;
    const input = this.resolveMediaInput(rendered.media, session.fileIds);
    const mediaPayload =
      rendered.media.type === "photo"
        ? InputMediaBuilder.photo(input, {
            caption: rendered.text.slice(0, 1024),
            parse_mode: rendered.parseMode,
          })
        : InputMediaBuilder.video(input, {
            caption: rendered.text.slice(0, 1024),
            parse_mode: rendered.parseMode,
          });

    try {
      const edited = await this.bot.api.editMessageMedia(
        session.chatId,
        session.messageId,
        mediaPayload,
        { reply_markup: rendered.keyboard },
      );

      if (typeof edited === "object" && edited !== null) {
        const fileId = extractFileIdFromMessage(edited as Message);
        if (fileId) {
          this.store.setCachedFileId(rendered.media.source, rendered.media.type, fileId);
          const nextFileIds = { ...session.fileIds, [rendered.media.source]: fileId };
          return (
            this.store.updateSession(session.uid, {
              msgKind: rendered.msgKind,
              fileIds: nextFileIds,
            }) ?? session
          );
        }
      }
    } catch (err) {
      if (!isMessageNotModifiedError(err)) throw err;
    }

    return (
      this.store.updateSession(session.uid, {
        msgKind: rendered.msgKind,
      }) ?? session
    );
  }

  private findButton(view: AnyView, carouselIndex: number, key: string): Button | null {
    if (view.kind === "view") {
      for (const row of view.buttons) {
        for (const btn of row) {
          if (btn.key === key) return btn;
        }
      }
      return null;
    }

    const total = view.items.length;
    const safeIdx = ((carouselIndex % total) + total) % total;
    const item = view.items[safeIdx];
    if (item) {
      for (const row of item.buttons) {
        for (const btn of row) {
          if (btn.key === key) return btn;
        }
      }
    }
    for (const row of view.footerButtons) {
      for (const btn of row) {
        if (btn.key === key) return btn;
      }
    }
    return null;
  }

  private stepCarousel(view: CarouselView, currentIdx: number, delta: number): number {
    const total = view.items.length;
    if (total <= 1) return 0;
    if (view.wrap) {
      return (currentIdx + delta + total) % total;
    }
    return Math.max(0, Math.min(total - 1, currentIdx + delta));
  }

  registerCallbacks(bot: Bot = this.bot): void {
    bot.on("callback_query:data", async (ctx, next) => {
      const data = ctx.callbackQuery.data;
      const match = data.match(CALLBACK_PREFIX);
      if (!match) {
        return next();
      }

      const uid = match[1]!;
      const key = match[2]!;
      const session = this.store.getSession(uid);

      // Expired or unknown uid
      if (!session) {
        await ctx.answerCallbackQuery({ text: "Меню устарело" }).catch(() => {});
        try {
          await ctx.deleteMessage();
        } catch {
          await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
        }
        return;
      }

      const currentViewObj = session.schema.views[session.currentView];
      if (!currentViewObj) {
        await ctx.answerCallbackQuery({ text: "Экран не найден" }).catch(() => {});
        return;
      }

      // Built-in carousel controls
      if (key === KEY_NOOP) {
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      if ((key === KEY_PREV || key === KEY_NEXT) && currentViewObj.kind === "carousel") {
        await ctx.answerCallbackQuery().catch(() => {});
        const delta = key === KEY_PREV ? -1 : 1;
        const nextIdx = this.stepCarousel(currentViewObj, session.carouselIndex, delta);
        const updated =
          this.store.updateSession(uid, { carouselIndex: nextIdx }) ?? session;
        const rendered = this.buildRenderedView(
          uid,
          currentViewObj,
          nextIdx,
          updated.consumedKeys,
        );
        await this.updateRenderedMessage(updated, rendered);
        return;
      }

      const button = this.findButton(currentViewObj, session.carouselIndex, key);
      if (!button) {
        await ctx.answerCallbackQuery({ text: "Кнопка не найдена" }).catch(() => {});
        return;
      }

      const action = button.action;
      if (action.type === "url") {
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }

      // Check once-guard BEFORE answering callback
      if (action.type === "ask" && action.once && session.consumedKeys.includes(key)) {
        await ctx.answerCallbackQuery({ text: "Уже выполнено" }).catch(() => {});
        return;
      }

      // Answer callback query IMMEDIATELY (< 10s Telegram limit)
      const defaultToast =
        action.type === "ha"
          ? "Выполняю..."
          : action.type === "ask"
            ? "Отправлено агенту..."
            : undefined;
      await ctx
        .answerCallbackQuery({ text: action.toast ?? defaultToast })
        .catch(() => {});

      try {
        switch (action.type) {
          case "goto": {
            const targetView = session.schema.views[action.view];
            if (!targetView) return;
            const nextHistory = [
              ...session.history,
              { view: session.currentView, carouselIndex: session.carouselIndex },
            ];
            const updated =
              this.store.updateSession(uid, {
                currentView: action.view,
                carouselIndex: 0,
                history: nextHistory,
              }) ?? session;
            const rendered = this.buildRenderedView(uid, targetView, 0, updated.consumedKeys);
            await this.updateRenderedMessage(updated, rendered);
            return;
          }

          case "back": {
            let prev: { view: string; carouselIndex: number } | undefined;
            let nextHistory = [...session.history];
            if (nextHistory.length > 0) {
              prev = nextHistory.pop()!;
            } else if (session.schema.views["main"] && session.currentView !== "main") {
              prev = { view: "main", carouselIndex: 0 };
            } else if (session.currentView !== session.schema.start) {
              prev = { view: session.schema.start, carouselIndex: 0 };
            } else {
              return;
            }
            const prevView = session.schema.views[prev.view];
            if (!prevView) return;
            const updated =
              this.store.updateSession(uid, {
                currentView: prev.view,
                carouselIndex: prev.carouselIndex,
                history: nextHistory,
              }) ?? session;
            const rendered = this.buildRenderedView(
              uid,
              prevView,
              prev.carouselIndex,
              updated.consumedKeys,
            );
            await this.updateRenderedMessage(updated, rendered);
            return;
          }

          case "prev":
          case "next": {
            if (currentViewObj.kind !== "carousel") return;
            const delta = action.type === "prev" ? -1 : 1;
            const nextIdx = this.stepCarousel(currentViewObj, session.carouselIndex, delta);
            const updated =
              this.store.updateSession(uid, { carouselIndex: nextIdx }) ?? session;
            const rendered = this.buildRenderedView(
              uid,
              currentViewObj,
              nextIdx,
              updated.consumedKeys,
            );
            await this.updateRenderedMessage(updated, rendered);
            return;
          }

          case "ha": {
            if (!this.ha) {
              this.log("HA action triggered but HaClient is not configured");
              return;
            }
            await this.ha.callService(action.domain, action.service, action.data, action.target);

            if (action.refresh && session.schema.templateName && this.resolveTemplate) {
              const refreshedSchema = UiSchemaSchema.parse(
                await this.resolveTemplate(
                  session.schema.templateName,
                  session.schema.templateParams,
                ),
              );
              const nextViewName =
                action.goto && refreshedSchema.views[action.goto]
                  ? action.goto
                  : refreshedSchema.views[session.currentView]
                    ? session.currentView
                    : refreshedSchema.start;
              const updated =
                this.store.updateSession(uid, {
                  schema: refreshedSchema,
                  currentView: nextViewName,
                }) ?? session;
              const rendered = this.buildRenderedView(
                uid,
                refreshedSchema.views[nextViewName]!,
                updated.carouselIndex,
                updated.consumedKeys,
              );
              await this.updateRenderedMessage(updated, rendered);
              return;
            }

            if (action.goto && session.schema.views[action.goto]) {
              const nextHistory = [
                ...session.history,
                { view: session.currentView, carouselIndex: session.carouselIndex },
              ];
              const updated =
                this.store.updateSession(uid, {
                  currentView: action.goto,
                  carouselIndex: 0,
                  history: nextHistory,
                }) ?? session;
              const rendered = this.buildRenderedView(
                uid,
                session.schema.views[action.goto]!,
                0,
                updated.consumedKeys,
              );
              await this.updateRenderedMessage(updated, rendered);
            }
            return;
          }

          case "template": {
            if (!this.resolveTemplate) {
              this.log("Template action triggered but resolveTemplate is not configured");
              return;
            }
            const nextSchema = UiSchemaSchema.parse(
              await this.resolveTemplate(action.name, action.params),
            );
            const sameTemplate =
              action.name === session.schema.templateName &&
              nextSchema.start === session.currentView;
            const preservedHistory = sameTemplate ? session.history : [];
            const updated =
              this.store.updateSession(uid, {
                schema: nextSchema,
                currentView: nextSchema.start,
                carouselIndex: 0,
                history: preservedHistory,
                consumedKeys: [],
              }) ?? session;
            const rendered = this.buildRenderedView(
              uid,
              nextSchema.views[nextSchema.start]!,
              0,
              [],
            );
            await this.updateRenderedMessage(updated, rendered);
            return;
          }

          case "ask": {
            let updated = session;
            if (action.once) {
              const nextConsumed = [...session.consumedKeys, key];
              updated =
                this.store.updateSession(uid, { consumedKeys: nextConsumed }) ?? session;
              const rendered = this.buildRenderedView(
                uid,
                currentViewObj,
                updated.carouselIndex,
                nextConsumed,
              );
              await this.updateRenderedMessage(updated, rendered).catch(() => {});
            }

            if (this.onAsk) {
              const from = ctx.from;
              const userName =
                [from?.first_name, from?.last_name].filter(Boolean).join(" ") ||
                from?.username ||
                "Пользователь";
              void Promise.resolve(
                this.onAsk({
                  chatId: session.chatId,
                  userName,
                  prompt: action.prompt,
                  uid,
                  key,
                }),
              ).catch((err) => this.log(`onAsk handler error: ${String(err)}`));
            }
            return;
          }
        }
      } catch (err) {
        this.log(`Callback error (${uid}:${key}): ${String(err)}`);
      }
    });
  }
}
