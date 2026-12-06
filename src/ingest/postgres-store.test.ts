import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateToPostgres } from "../migrate-postgres.js";
import type { StoredRow } from "./parse.js";
import { PostgresStore } from "./postgres-store.js";
import { MessageStore } from "./store.js";

const url = process.env.TEST_POSTGRES_URL;
const schema = `sig_test_${process.pid}`;
const scopedUrl = url ? new URL(url) : undefined;
scopedUrl?.searchParams.set("options", `-csearch_path=${schema}`);
const testUrl = scopedUrl?.toString() ?? "";
const row: StoredRow = {
  source: "+123",
  ts: 1000,
  kind: "message",
  direction: "incoming",
  sender: "+123",
  senderName: null,
  groupId: null,
  body: "hello 100%",
  attachments: 1,
  payload: "{}",
  receivedAt: 1100,
  rawAttachments: [],
};

describe.skipIf(!url)("PostgreSQL store", () => {
  const admin = new pg.Pool({ connectionString: url });
  let temp = "";
  let dbPath = "";
  let store: PostgresStore;

  beforeAll(async () => {
    temp = mkdtempSync(join(tmpdir(), "sig-postgres-test-"));
    dbPath = join(temp, "store.sqlite");
    await admin.query(`CREATE SCHEMA "${schema}"`);
    store = new PostgresStore(testUrl, 10);
    await store.initialize();
  });

  afterAll(async () => {
    await store?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    if (temp) rmSync(temp, { recursive: true, force: true });
  });

  it("migrates messages, tombstones and attachments without overwriting existing data", async () => {
    const sqlite = new MessageStore(dbPath);
    sqlite.insert(row);
    sqlite.insert({ ...row, ts: 1500 });
    sqlite.insert({ ...row, ts: 2000, body: "deleted" });
    sqlite.insert({ ...row, ts: 2500 });
    sqlite.markDeleted(row.source, 2000, 3000);
    sqlite.insertAttachment({
      id: "a",
      source: row.source,
      ts: row.ts,
      fileName: "f",
      contentType: null,
      size: 12,
      localPath: "/tmp/a",
    });
    sqlite.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("DELETE FROM messages WHERE ts IN (?, ?)").run(1500, 2500);
    raw.close();
    await migrateToPostgres(dbPath, testUrl);
    expect(await store.count()).toBe(2);
    expect(await store.getMessage(row.source, 2000)).toBeNull();
    expect(await store.getAttachmentById("a")).toMatchObject({ localPath: "/tmp/a", size: 12 });
    expect(await store.insert(row)).toBe(false);
    expect(await store.indexableAfterRowId(0, 10)).toEqual([{ cursor: 1, id: "+123:1000" }]);
    const migratedId = await admin.query(`SELECT id FROM "${schema}".messages WHERE ts=2000`);
    expect(Number(migratedId.rows[0].id)).toBe(3);
    await store.insert({ ...row, ts: 4000 });
    const nextId = await admin.query(`SELECT id FROM "${schema}".messages WHERE ts=4000`);
    expect(Number(nextId.rows[0].id)).toBeGreaterThan(4);
    await store.markDeleted(row.source, 4000, 5000);
    await expect(migrateToPostgres(dbPath, testUrl)).rejects.toThrow("not empty");
  });

  it("matches reads, filters, index and tombstones", async () => {
    expect((await store.messages({ sender: "+123", limit: 10 })).map((r) => r.ts)).toEqual([1000]);
    expect(await store.searchLexical("%", 10)).toHaveLength(1);
    expect(await store.searchLexical("_", 10)).toHaveLength(0);
    expect((await store.recentConversations(10))[0]).toMatchObject({
      messageCount: 1,
      lastTs: 1000,
    });
    expect(await store.allIndexableIds()).toEqual(["+123:1000"]);
    expect(await store.bodyForId("+123:1000")).toBe("hello 100%");
    expect(await store.indexableMessage("+123:1000")).toEqual({ body: "hello 100%", ts: 1000 });
    expect(await store.indexableMessage("+123:2000")).toBeUndefined();
    expect((await store.changedForIndex(0, 10))[0]?.ts).toBe(1000);
    await store.insert({ ...row, source: "+124" });
    expect((await store.changedForIndex(1000, 10, "+123")).map((item) => item.source)).toEqual([
      "+124",
    ]);
    await store.markDeleted("+124", 1000, 4000);
    expect((await store.getByIds(["+123:1000"])).size).toBe(1);
    expect(await store.markDeleted(row.source, 1000, 4000)).toBe(true);
    expect(await store.messages({ limit: 10 })).toEqual([]);
  });

  it("prunes the oldest messages and orphaned attachment metadata", async () => {
    await store.close();
    store = new PostgresStore(testUrl, 10);
    for (let ts = 3000; ts < 3100; ts++) {
      await store.insert({ ...row, ts });
    }
    expect(await store.count()).toBe(10);
    expect(await store.getAttachmentById("a")).toBeNull();
    expect((await store.messages({ limit: 20 })).map((message) => message.ts)).toEqual(
      Array.from({ length: 10 }, (_, index) => 3099 - index),
    );
  });
});
