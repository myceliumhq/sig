import { resolveDbPath } from "../paths.js";
import { type AsyncMessageStore, asyncSqliteStore } from "./async-store.js";
import { PostgresStore } from "./postgres-store.js";
import { MessageStore } from "./store.js";

export async function createStore(dbPath = resolveDbPath()): Promise<AsyncMessageStore> {
  const url = process.env.SIGNAL_POSTGRES_URL;
  if (url === undefined) return asyncSqliteStore(new MessageStore(dbPath));
  if (!url.trim()) throw new Error("SIGNAL_POSTGRES_URL must not be empty");
  const store = new PostgresStore(url);
  try {
    await store.initialize();
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}
