import { createHash } from "node:crypto";
import type { SourceAdapter } from "@myceliumhq/index";
import type { Store } from "../ingest/async-store.js";
import { parseIndexMessageId } from "../ingest/store.js";

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

const PAGE_SIZE = 500;

// The Signal source-adapter is unusual among the mycelium apps: it reads
// straight from the LOCAL SQLite store the ingestion daemon already wrote,
// rather than re-fetching from a remote API (ppl/tri fetch from paperless-ngx/
// Trilium). sig already holds authoritative local state, so there's nothing to
// re-fetch -- the indexed content unit is one message, id `source:ts` (the
// store's UNIQUE(source, ts) natural key, like paperless with no free content
// hash).
//
// Messages are immutable once received (Signal has no server-side edit that we
// re-ingest as the same row), so listChanged is purely append-driven and
// keyed on the ts watermark; contentHash still lets @myceliumhq/index dedup
// re-indexing the same row after a resumption.
export function createSignalSourceAdapter(
  store: Store | (() => Promise<Store>),
): SourceAdapter<string> & {
  listAll(cursor: string | undefined): AsyncIterable<{ cursor: string; id: string }>;
  resolveQueryId(indexId: string): string;
  getCurrent(id: string): Promise<{ content: string; contentHash: string; modifiedAt: string }>;
} {
  let opening: Promise<Store> | undefined;
  const getStore = () => {
    if (typeof store !== "function") return Promise.resolve(store);
    opening ??= store().catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };
  return {
    name: "signal",

    async *listAll(cursor) {
      let after = cursor === undefined ? 0 : Number(cursor);
      if (
        !Number.isSafeInteger(after) ||
        after < 0 ||
        (cursor !== undefined && String(after) !== cursor)
      )
        throw new Error("invalid Signal recovery cursor");
      while (true) {
        const rows = await (await getStore()).indexableAfterRowId(after, PAGE_SIZE);
        for (const row of rows) {
          after = row.cursor;
          yield { cursor: String(row.cursor), id: row.id };
        }
        if (rows.length < PAGE_SIZE) return;
      }
    },

    resolveQueryId(indexId) {
      if (!parseIndexMessageId(indexId)) throw new Error("invalid Signal query ID");
      return indexId;
    },

    async getCurrent(id) {
      const row = await (await getStore()).indexableMessage(id);
      if (!row) throw new Error("Signal message is unavailable for indexing");
      return {
        content: row.body,
        contentHash: hashContent(row.body),
        modifiedAt: new Date(row.ts).toISOString(),
      };
    },

    async *listChanged(since) {
      // `since` is an ISO string watermark (or undefined on first sync); the
      // store keys on integer ms. Ascending by ts so @myceliumhq/index's
      // resumption watermark (set to the last item of each page) advances
      // monotonically instead of excluding older-but-unseen messages.
      let sinceMs = since ? Date.parse(since) : Number.NaN;
      if (!Number.isFinite(sinceMs)) sinceMs = -8640000000000000;
      let afterSource: string | null = null;
      while (true) {
        const rows: { id: string; source: string; body: string; ts: number }[] = await (
          await getStore()
        ).changedForIndex(sinceMs, PAGE_SIZE, afterSource);
        if (rows.length === 0) return;
        for (const row of rows) {
          yield {
            id: row.id,
            contentHash: hashContent(row.body),
            modifiedAt: new Date(row.ts).toISOString(),
          };
          sinceMs = row.ts;
          afterSource = row.source;
        }
        if (rows.length < PAGE_SIZE) return;
      }
    },

    // Deletion backstop for legacy reconcile(), including tombstones and pruning.
    async *listAllIds() {
      for (const id of await (await getStore()).allIndexableIds()) {
        yield id;
      }
    },

    async fetchContent(id) {
      return (await getStore()).bodyForId(id);
    },
  };
}
