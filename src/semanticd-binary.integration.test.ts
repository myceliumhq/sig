import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createProbe } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { MessageStore } from "./ingest/store.js";

test.skipIf(process.env.SIG_TEST_PROTOTYPES !== "1")(
  "binary refuses add-only mode when semanticd lacks its capability marker",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "sig-binary-incompatible-"));
    try {
      const pkg = join(dir, "node_modules/@myceliumhq/semanticd");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      writeFileSync(join(pkg, "package.json"), '{"type":"module","exports":"./index.js"}');
      writeFileSync(join(pkg, "index.js"), "export function runSemanticd() {}\n");
      writeFileSync(
        join(dir, "semantic-adapter.js"),
        "export function createAdapter() { throw new Error('opened source'); }\n",
      );
      copyFileSync("dist/semanticd-bin.js", join(dir, "semanticd-bin.js"));
      const child = spawnSync(process.execPath, [join(dir, "semanticd-bin.js")], {
        env: { SIG_SEMANTICD_MODE: "add-only" },
        encoding: "utf8",
      });
      expect(child.status).not.toBe(0);
      expect(child.stderr).toContain("requires a compatible semanticd");
      expect(child.stderr).not.toContain("opened source");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// Requires a built Sig binary linked to the local semanticd and index prototypes.
test.skipIf(process.env.SIG_TEST_PROTOTYPES !== "1")(
  "binary opts into verified add-only recovery and retries after restart",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "sig-binary-recovery-"));
    const sourcePath = join(dir, "messages.db");
    const indexPath = join(dir, "index.db");
    const store = new MessageStore(sourcePath, 1000);
    let fail = true;
    const embeddings = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (fail) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "synthetic failure" } }));
        return;
      }
      const request = JSON.parse(Buffer.concat(chunks).toString()) as { input: string | string[] };
      const inputs = Array.isArray(request.input) ? request.input : [request.input];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }),
      );
    });
    await new Promise<void>((resolve) => embeddings.listen(0, "127.0.0.1", resolve));
    const embeddingPort = (embeddings.address() as { port: number }).port;
    const probe = createProbe();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) =>
      probe.close((err) => (err ? reject(err) : resolve())),
    );
    const url = `http://127.0.0.1:${port}`;
    let child: ChildProcess | undefined;
    const start = () => {
      child = spawn(process.execPath, ["dist/semanticd-bin.js"], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          SIGNAL_DB: sourcePath,
          SIG_SEMANTICD_MODE: "add-only",
          SEMANTICD_INDEX_PATH: indexPath,
          SEMANTICD_PORT: String(port),
          SEMANTICD_SYNC_INTERVAL_MS: "3600000",
          EMBEDDING_BASE_URL: `http://127.0.0.1:${embeddingPort}/v1`,
          EMBEDDING_API_KEY: "synthetic",
          EMBEDDING_MODEL: "synthetic",
          EMBEDDING_DIMENSIONS: "4",
        },
        stdio: "ignore",
      });
    };
    const stop = async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }
    };
    const health = async () => {
      const response = await fetch(`${url}/health`);
      return (await response.json()) as {
        sourceCount: number;
        syncing: boolean;
        lastSyncAt?: string;
        durable?: { pending: number };
      };
    };
    try {
      store.insert({
        source: "group:synthetic",
        ts: 100,
        kind: "message",
        direction: "incoming",
        sender: null,
        senderName: null,
        groupId: null,
        body: "synthetic secret",
        attachments: 0,
        rawAttachments: [],
        payload: "{}",
        receivedAt: 100,
      });
      start();
      await vi.waitFor(
        async () => {
          const state = await health();
          expect(state.syncing).toBe(false);
          expect(state.durable?.pending).toBe(1);
        },
        { timeout: 20000, interval: 100 },
      );
      await stop();
      fail = false;
      start();
      await vi.waitFor(
        async () => {
          const state = await health();
          expect(state.syncing).toBe(false);
          expect(state.durable?.pending).toBe(0);
          expect(state.sourceCount).toBe(1);
        },
        { timeout: 20000, interval: 100 },
      );
      const response = await fetch(`${url}/query?q=synthetic`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        matches: [{ sourceId: "group:synthetic:100", snippet: "synthetic secret" }],
      });
      store.insert({
        source: "late",
        ts: 1,
        kind: "message",
        direction: "incoming",
        sender: null,
        senderName: null,
        groupId: null,
        body: "late arrival",
        attachments: 0,
        rawAttachments: [],
        payload: "{}",
        receivedAt: 300,
      });
      await fetch(`${url}/recover`, { method: "POST" });
      await vi.waitFor(
        async () => {
          const state = await health();
          expect(state.syncing).toBe(false);
          expect(state.sourceCount).toBe(2);
        },
        { timeout: 20000, interval: 100 },
      );
      const lateQuery = await fetch(`${url}/query?q=late`);
      expect(lateQuery.status).toBe(200);
      expect(await lateQuery.json()).toMatchObject({
        matches: expect.arrayContaining([expect.objectContaining({ sourceId: "late:1" })]),
      });
      store.markDeleted("group:synthetic", 100, 200);
      const deleted = await fetch(`${url}/query?q=synthetic`);
      expect(deleted.status).toBe(503);
      expect(await deleted.text()).not.toContain("synthetic secret");
      const previousSync = (await health()).lastSyncAt;
      await fetch(`${url}/recover`, { method: "POST" });
      await vi.waitFor(
        async () => {
          const state = await health();
          expect(state.syncing).toBe(false);
          expect(state.sourceCount).toBe(2);
          expect(state.lastSyncAt).not.toBe(previousSync);
        },
        { timeout: 20000, interval: 100 },
      );
    } finally {
      await stop();
      store.close();
      await new Promise<void>((resolve) => embeddings.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60000,
);
