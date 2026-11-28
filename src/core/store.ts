import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { UiSchema } from "./schema";

export type MsgKind = "text" | "photo" | "video";

export interface HistoryEntry {
  view: string;
  carouselIndex: number;
}

export interface UiSession {
  uid: string;
  chatId: string;
  messageId: number;
  msgKind: MsgKind;
  schema: UiSchema;
  currentView: string;
  carouselIndex: number;
  history: HistoryEntry[];
  consumedKeys: string[];
  fileIds: Record<string, string>;
  createdAt: number;
  expiresAt: number;
}

export interface CreateSessionInput {
  uid: string;
  chatId: string;
  messageId: number;
  msgKind: MsgKind;
  schema: UiSchema;
  currentView: string;
  carouselIndex?: number;
  history?: HistoryEntry[];
  consumedKeys?: string[];
  fileIds?: Record<string, string>;
  ttlMs?: number;
  nowMs?: number;
}

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

interface SessionRow {
  uid: string;
  chat_id: string;
  message_id: number;
  msg_kind: MsgKind;
  schema_json: string;
  current_view: string;
  carousel_index: number;
  history_json: string;
  consumed_keys_json: string;
  file_ids_json: string;
  created_at: number;
  expires_at: number;
}

export class UiStore {
  private db: Database;
  private defaultTtlMs: number;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(dbPath: string = "state/telegram.db", defaultTtlMs: number = DEFAULT_TTL_MS) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.defaultTtlMs = defaultTtlMs;
    this.initSchema();
    this.cleanupExpired();
  }

  private initSchema(): void {
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS ui_sessions (
        uid TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        msg_kind TEXT NOT NULL,
        schema_json TEXT NOT NULL,
        current_view TEXT NOT NULL,
        carousel_index INTEGER NOT NULL DEFAULT 0,
        history_json TEXT NOT NULL DEFAULT '[]',
        consumed_keys_json TEXT NOT NULL DEFAULT '[]',
        file_ids_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_ui_sessions_expires_at ON ui_sessions(expires_at);
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS file_id_cache (
        source_key TEXT PRIMARY KEY,
        media_type TEXT NOT NULL,
        file_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  startCleanupTimer(intervalMs: number = 60 * 60 * 1000): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired();
    }, intervalMs);
    if (typeof this.cleanupTimer.unref === "function") {
      this.cleanupTimer.unref();
    }
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  close(): void {
    this.stopCleanupTimer();
    this.db.close();
  }

  private rowToSession(row: SessionRow): UiSession {
    return {
      uid: row.uid,
      chatId: row.chat_id,
      messageId: row.message_id,
      msgKind: row.msg_kind,
      schema: JSON.parse(row.schema_json) as UiSchema,
      currentView: row.current_view,
      carouselIndex: row.carousel_index,
      history: JSON.parse(row.history_json) as HistoryEntry[],
      consumedKeys: JSON.parse(row.consumed_keys_json) as string[],
      fileIds: JSON.parse(row.file_ids_json) as Record<string, string>,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  saveSession(input: CreateSessionInput): UiSession {
    const now = input.nowMs ?? Date.now();
    const ttlMs =
      input.ttlMs ??
      (input.schema.ttlSeconds ? input.schema.ttlSeconds * 1000 : this.defaultTtlMs);
    const expiresAt = now + ttlMs;

    const session: UiSession = {
      uid: input.uid,
      chatId: input.chatId,
      messageId: input.messageId,
      msgKind: input.msgKind,
      schema: input.schema,
      currentView: input.currentView,
      carouselIndex: input.carouselIndex ?? 0,
      history: input.history ?? [],
      consumedKeys: input.consumedKeys ?? [],
      fileIds: input.fileIds ?? {},
      createdAt: now,
      expiresAt,
    };

    this.db
      .query(
        `INSERT OR REPLACE INTO ui_sessions (
          uid, chat_id, message_id, msg_kind, schema_json,
          current_view, carousel_index, history_json, consumed_keys_json,
          file_ids_json, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.uid,
        session.chatId,
        session.messageId,
        session.msgKind,
        JSON.stringify(session.schema),
        session.currentView,
        session.carouselIndex,
        JSON.stringify(session.history),
        JSON.stringify(session.consumedKeys),
        JSON.stringify(session.fileIds),
        session.createdAt,
        session.expiresAt,
      );

    return session;
  }

  getSession(uid: string, nowMs: number = Date.now()): UiSession | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM ui_sessions WHERE uid = ?")
      .get(uid);
    if (!row) return null;
    if (row.expires_at <= nowMs) {
      this.deleteSession(uid);
      return null;
    }
    return this.rowToSession(row);
  }

  updateSession(
    uid: string,
    patch: Partial<
      Pick<
        UiSession,
        | "messageId"
        | "msgKind"
        | "schema"
        | "currentView"
        | "carouselIndex"
        | "history"
        | "consumedKeys"
        | "fileIds"
      >
    >,
    nowMs: number = Date.now(),
  ): UiSession | null {
    const current = this.getSession(uid, nowMs);
    if (!current) return null;

    const updated: UiSession = {
      ...current,
      ...patch,
    };

    this.db
      .query(
        `UPDATE ui_sessions SET
          message_id = ?,
          msg_kind = ?,
          schema_json = ?,
          current_view = ?,
          carousel_index = ?,
          history_json = ?,
          consumed_keys_json = ?,
          file_ids_json = ?
        WHERE uid = ?`,
      )
      .run(
        updated.messageId,
        updated.msgKind,
        JSON.stringify(updated.schema),
        updated.currentView,
        updated.carouselIndex,
        JSON.stringify(updated.history),
        JSON.stringify(updated.consumedKeys),
        JSON.stringify(updated.fileIds),
        uid,
      );

    return updated;
  }

  deleteSession(uid: string): void {
    this.db.query("DELETE FROM ui_sessions WHERE uid = ?").run(uid);
  }

  cleanupExpired(nowMs: number = Date.now()): number {
    const result = this.db
      .query("DELETE FROM ui_sessions WHERE expires_at <= ?")
      .run(nowMs);
    return result.changes;
  }

  countSessions(): number {
    const row = this.db
      .query<{ cnt: number }, []>("SELECT COUNT(*) as cnt FROM ui_sessions")
      .get();
    return row?.cnt ?? 0;
  }

  // --- file_id caching ---

  getCachedFileId(sourceKey: string): string | null {
    const row = this.db
      .query<{ file_id: string }, [string]>(
        "SELECT file_id FROM file_id_cache WHERE source_key = ?",
      )
      .get(sourceKey);
    return row?.file_id ?? null;
  }

  setCachedFileId(sourceKey: string, mediaType: "photo" | "video", fileId: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO file_id_cache (source_key, media_type, file_id, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(sourceKey, mediaType, fileId, Date.now());
  }

  // --- KV store ---

  getKv(key: string): string | null {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM kv_store WHERE key = ?")
      .get(key);
    return row?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO kv_store (key, value, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(key, value, Date.now());
  }
}
