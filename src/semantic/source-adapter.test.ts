import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { StoredRow } from "../ingest/parse.js";
import { MessageStore } from "../ingest/store.js";
import { createSignalSourceAdapter } from "./source-adapter.js";

function message(source: string, ts: number): StoredRow {
  return {
    source,
    ts,
    kind: "message",
    direction: "incoming",
    sender: source,
    senderName: null,
    groupId: null,
    body: `body ${source}`,
    attachments: 0,
    rawAttachments: [],
    payload: "{}",
    receivedAt: ts,
  };
}

test("query IDs map only canonical source IDs and do not replace current-item validation", async () => {
  const store = new MessageStore(":memory:", 1000);
  try {
    store.insert(message("group:part", 100));
    store.insert(message("", 0));
    store.insert(message("late", -1));
    const adapter = createSignalSourceAdapter(store);
    for (const id of ["group:part:100", ":0", "late:-1"]) {
      expect(adapter.resolveQueryId(id)).toBe(id);
      expect(await adapter.getCurrent(id)).toBeDefined();
    }
    for (const id of [
      "",
      "group",
      "group:",
      "group:0100",
      "group:+1",
      "group:-0",
      "group:1.0",
      "group:1e2",
      "group: 1",
      "group:9007199254740992",
    ]) {
      expect(() => adapter.resolveQueryId(id)).toThrow();
    }
    expect(() => adapter.resolveQueryId(null as unknown as string)).toThrow();
    expect(adapter.resolveQueryId("missing:100")).toBe("missing:100");
    await expect(adapter.getCurrent("missing:100")).rejects.toThrow();
    store.markDeleted("group:part", 100, 200);
    expect(adapter.resolveQueryId("group:part:100")).toBe("group:part:100");
    await expect(adapter.getCurrent("group:part:100")).rejects.toThrow();
  } finally {
    store.close();
  }
});

test("recovery enumerates by insertion order across timestamp ties and late messages", async () => {
  const store = new MessageStore(":memory:", 10000);
  const insert = (source: string, ts: number) => store.insert(message(source, ts));
  try {
    insert("a", 100);
    insert("b", 100);
    const adapter = createSignalSourceAdapter(store);
    const iterator = adapter.listAll(undefined)[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done) throw new Error("missing first item");
    await iterator.return?.();
    insert("c", 1);
    const rest = [];
    for await (const item of adapter.listAll(first.value.cursor)) rest.push(item.id);
    expect(rest).toEqual(["b:100", "c:1"]);
    expect(await adapter.getCurrent("a:100")).toMatchObject({ content: "body a" });
    store.markDeleted("a", 100, 200);
    await expect(adapter.getCurrent("a:100")).rejects.toThrow();
  } finally {
    store.close();
  }
});

test("recovery resumes after reopening, traverses page ties and round-trips IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-recovery-"));
  let store = new MessageStore(join(dir, "messages.db"), 5000);
  try {
    for (let i = 0; i < 1001; i++) store.insert(message(`group:part:${i}`, 100));
    store.insert(message("", 0));
    store.insert({ ...message("empty", 1), body: "" });
    store.insert({ ...message("reaction", 1), kind: "reaction" });
    const adapter = createSignalSourceAdapter(store);
    const first = [];
    for await (const item of adapter.listAll(undefined)) first.push(item);
    expect(first).toHaveLength(1002);
    expect(new Set(first.map((item) => item.id)).size).toBe(1002);
    expect(await adapter.getCurrent(":0")).toMatchObject({
      content: "body ",
      contentHash: createHash("sha256").update("body ").digest("hex"),
      modifiedAt: new Date(0).toISOString(),
    });
    expect(await adapter.fetchContent(":0")).toBe("body ");
    expect(await adapter.getCurrent("group:part:10:100")).toMatchObject({
      content: "body group:part:10",
    });
    for (const id of ["group:part:10:0100", ":", ":0.0", "missing:0"]) {
      await expect(adapter.getCurrent(id)).rejects.toThrow();
    }
    for (const cursor of ["", "01", "1e0", "-1", "9007199254740992"]) {
      await expect(adapter.listAll(cursor)[Symbol.asyncIterator]().next()).rejects.toThrow();
    }
    const checkpoint = first[499]?.cursor;
    expect(checkpoint).toBeDefined();
    store.close();
    store = new MessageStore(join(dir, "messages.db"), 5000);
    store.insert(message("late", -1));
    store.markDeleted("group:part:700", 100, 200);
    const resumed = createSignalSourceAdapter(store);
    const rest = [];
    for await (const item of resumed.listAll(checkpoint)) rest.push(item.id);
    expect(rest).toContain("late:-1");
    expect(rest).not.toContain("group:part:700:100");
    await expect(resumed.getCurrent("group:part:700:100")).rejects.toThrow();
    expect(rest).toEqual([
      ...first
        .slice(500)
        .map((item) => item.id)
        .filter((id) => id !== "group:part:700:100"),
      "late:-1",
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy listing includes the watermark and does not skip ties between pages", async () => {
  const store = new MessageStore(":memory:", 2000);
  try {
    for (let i = 0; i < 1001; i++) store.insert(message(`source:${i}`, 100));
    store.insert(message("old", 0));
    const adapter = createSignalSourceAdapter(store);
    const all = [];
    for await (const item of adapter.listChanged(undefined)) all.push(item.id);
    const boundary = [];
    for await (const item of adapter.listChanged(new Date(100).toISOString()))
      boundary.push(item.id);
    expect(all).toHaveLength(1002);
    expect(new Set(all).size).toBe(1002);
    expect(boundary).toEqual(all.slice(1));
  } finally {
    store.close();
  }
});

test("pruning makes old IDs authoritatively absent", async () => {
  const store = new MessageStore(":memory:", 1);
  try {
    for (let i = 0; i < 100; i++) store.insert(message(`source${i}`, i));
    const adapter = createSignalSourceAdapter(store);
    await expect(adapter.getCurrent("source0:0")).rejects.toThrow();
    expect(await adapter.getCurrent("source99:99")).toMatchObject({ content: "body source99" });
  } finally {
    store.close();
  }
});
