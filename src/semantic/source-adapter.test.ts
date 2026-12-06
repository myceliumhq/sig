import { describe, expect, it } from "vitest";
import type { StoredRow } from "../ingest/parse.js";
import { MessageStore } from "../ingest/store.js";
import { createSignalSourceAdapter } from "./source-adapter.js";

function message(source: string, ts: number): StoredRow {
  return {
    source,
    ts,
    kind: "message",
    direction: "incoming",
    sender: null,
    senderName: null,
    groupId: null,
    body: "hello",
    attachments: 0,
    rawAttachments: [],
    payload: "{}",
    receivedAt: ts,
  };
}

describe("signal source adapter", () => {
  it("includes the watermark and paginates timestamp ties without losing IDs", async () => {
    const store = new MessageStore(":memory:", 2000);
    try {
      for (let i = 0; i < 1001; i++) {
        store.insert(message(`source:${String(i).padStart(4, "0")}`, 1000));
      }
      store.insert(message("older", 0));
      store.insert(message("newer", 2000));
      store.insert({ ...message("empty", 1000), body: "" });
      store.insert({ ...message("reaction", 1000), kind: "reaction" });
      store.insert(message("deleted", 1000));
      store.markDeleted("deleted", 1000, 3000);
      const adapter = createSignalSourceAdapter(store);
      const collect = async (since: string | undefined) => {
        const ids: string[] = [];
        for await (const item of adapter.listChanged(since)) ids.push(item.id);
        return ids;
      };
      const all = await collect(undefined);
      expect(all).toHaveLength(1003);
      expect(all[0]).toBe("older:0");
      expect(all.at(-1)).toBe("newer:2000");
      expect(new Set(all).size).toBe(1003);
      expect(await collect(new Date(1000).toISOString())).toEqual(all.slice(1));
      expect(await collect(new Date(1001).toISOString())).toEqual(["newer:2000"]);
      expect(await collect(new Date(2001).toISOString())).toEqual([]);
      expect(await collect(undefined)).toEqual(all);
    } finally {
      store.close();
    }
  });
});
