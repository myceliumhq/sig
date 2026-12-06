import { describe, expect, it } from "vitest";
import { asyncSqliteStore } from "./async-store.js";
import { MessageStore } from "./store.js";

describe("async SQLite store", () => {
  it("returns results and rejects failures through promises", async () => {
    const store = asyncSqliteStore(new MessageStore(":memory:", 50));
    expect(store.maxStoredCap).toBe(50);
    expect(await store.count()).toBe(0);
    expect(await store.getMessage("missing", 1)).toBeNull();
    await store.close();
    await expect(store.count()).rejects.toThrow();
  });
});
