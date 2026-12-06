import type { AttachmentRow, StoredRow } from "./parse.js";
import type { ConversationSummary, MessageFilter, MessageRow, MessageStore } from "./store.js";

/** Storage contract shared by asynchronous database backends. */
export interface AsyncMessageStore {
  readonly maxStoredCap: number;
  insert(row: StoredRow): Promise<boolean>;
  markDeleted(source: string, ts: number, deletedAt: number): Promise<boolean>;
  insertAttachment(row: AttachmentRow): Promise<boolean>;
  pruneOrphanedAttachments(): Promise<void>;
  count(): Promise<number>;
  recentConversations(limit: number): Promise<ConversationSummary[]>;
  messages(filter: MessageFilter): Promise<MessageRow[]>;
  attachmentsForTs(
    ts: number,
    filter?: { sender?: string; groupId?: string },
  ): Promise<AttachmentRow[]>;
  getAttachmentById(id: string): Promise<AttachmentRow | null>;
  searchLexical(query: string, limit: number): Promise<{ id: string; row: MessageRow }[]>;
  getByIds(ids: string[]): Promise<Map<string, MessageRow>>;
  getMessage(source: string, ts: number): Promise<MessageRow | null>;
  indexableAfterRowId(after: number, limit: number): Promise<{ cursor: number; id: string }[]>;
  indexableMessage(id: string): Promise<{ body: string; ts: number } | undefined>;
  changedForIndex(
    sinceMs: number,
    limit: number,
    afterSource?: string | null,
  ): Promise<{ id: string; source: string; body: string; ts: number }[]>;
  allIndexableIds(): Promise<string[]>;
  bodyForId(id: string): Promise<string>;
  close(): Promise<void>;
}

// SQLite remains usable directly by existing embedders; callers await both forms.
export type Store = AsyncMessageStore | MessageStore;

/** Adapt the existing SQLite implementation without changing its public API. */
export function asyncSqliteStore(store: MessageStore): AsyncMessageStore {
  return {
    get maxStoredCap() {
      return store.maxStoredCap;
    },
    async insert(row) {
      return store.insert(row);
    },
    async markDeleted(source, ts, deletedAt) {
      return store.markDeleted(source, ts, deletedAt);
    },
    async insertAttachment(row) {
      return store.insertAttachment(row);
    },
    async pruneOrphanedAttachments() {
      store.pruneOrphanedAttachments();
    },
    async count() {
      return store.count();
    },
    async recentConversations(limit) {
      return store.recentConversations(limit);
    },
    async messages(filter) {
      return store.messages(filter);
    },
    async attachmentsForTs(ts, filter) {
      return store.attachmentsForTs(ts, filter);
    },
    async getAttachmentById(id) {
      return store.getAttachmentById(id);
    },
    async searchLexical(query, limit) {
      return store.searchLexical(query, limit);
    },
    async getByIds(ids) {
      return store.getByIds(ids);
    },
    async getMessage(source, ts) {
      return store.getMessage(source, ts);
    },
    async indexableAfterRowId(after, limit) {
      return store.indexableAfterRowId(after, limit);
    },
    async indexableMessage(id) {
      return store.indexableMessage(id);
    },
    async changedForIndex(sinceMs, limit, afterSource) {
      return store.changedForIndex(sinceMs, limit, afterSource);
    },
    async allIndexableIds() {
      return store.allIndexableIds();
    },
    async bodyForId(id) {
      return store.bodyForId(id);
    },
    async close() {
      store.close();
    },
  };
}
