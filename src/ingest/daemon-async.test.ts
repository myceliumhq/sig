import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { asyncSqliteStore } from "./async-store.js";
import { runIngestionDaemon } from "./daemon.js";
import { MessageStore } from "./store.js";

it("processes asynchronous inserts before later deletes and drains before shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-daemon-async-"));
  const cli = join(dir, "signal-cli");
  const message = JSON.stringify({
    envelope: {
      source: "+123",
      sourceNumber: "+123",
      timestamp: 1000,
      dataMessage: { message: "hello", timestamp: 1000 },
    },
  });
  const deletion = JSON.stringify({
    envelope: {
      source: "+123",
      sourceNumber: "+123",
      timestamp: 2000,
      dataMessage: { remoteDelete: { timestamp: 1000 } },
    },
  });
  writeFileSync(cli, `#!/bin/sh\nprintf '%s\n' '${message}' '${deletion}'\n`);
  chmodSync(cli, 0o755);
  const sqlite = new MessageStore(":memory:");
  const store = asyncSqliteStore(sqlite);
  const insert = store.insert.bind(store);
  const markDeleted = store.markDeleted.bind(store);
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 2000);
  store.insert = async (row) => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return insert(row);
  };
  store.markDeleted = async (...args) => {
    const result = await markDeleted(...args);
    abort.abort();
    return result;
  };
  try {
    await runIngestionDaemon(
      {
        account: "+123",
        signalCliPath: cli,
        configDir: undefined,
        socketPath: join(dir, "socket"),
        dbPath: ":memory:",
        attachmentsSourceDir: dir,
        attachmentsDestDir: dir,
        heartbeatPath: join(dir, "heartbeat"),
      },
      { store, signal: abort.signal, logger: { info: () => {}, warn: () => {}, error: () => {} } },
    );
    expect(await store.count()).toBe(1);
    expect(await store.getMessage("+123", 1000)).toBeNull();
  } finally {
    clearTimeout(timeout);
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
