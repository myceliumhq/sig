import { expect, test } from "vitest";
import { MessageStore } from "./ingest/store.js";
import { hybridSearch } from "./search-core.js";

test("hybrid search revalidates candidates and never returns stale snippets", async () => {
  const store = new MessageStore(":memory:", 1000);
  const insert = (source: string, body: string) =>
    store.insert({
      source,
      ts: 100,
      kind: "message",
      direction: "incoming",
      sender: source,
      senderName: null,
      groupId: null,
      body,
      attachments: 0,
      rawAttachments: [],
      payload: "{}",
      receivedAt: 100,
    });
  try {
    insert("deleted", "hello deleted");
    insert("live", "hello current");
    const result = await hybridSearch(
      store,
      {
        available: true,
        search: async () => {
          store.markDeleted("deleted", 100, 200);
          return [
            {
              messageId: "deleted:100",
              score: 1,
              snippet: "hello deleted",
              startLine: 1,
              endLine: 1,
            },
            { messageId: "missing:100", score: 1, snippet: "secret", startLine: 1, endLine: 1 },
            { messageId: "live:100", score: 1, snippet: "old secret", startLine: 1, endLine: 1 },
          ];
        },
        dispose: async () => {},
      },
      "hello",
      10,
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ id: "live:100", body: "hello current" });
    expect(result.rows[0]?.content_snippet).toBeUndefined();
  } finally {
    store.close();
  }
});
