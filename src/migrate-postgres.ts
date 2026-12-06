#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { PostgresStore } from "./ingest/postgres-store.js";
import { resolveDbPath } from "./paths.js";

/** Copy a consistent SQLite snapshot into an empty PostgreSQL store. */
export async function migrateToPostgres(dbPath: string, url: string): Promise<void> {
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  const store = new PostgresStore(url);
  try {
    try {
      await store.initialize();
    } finally {
      await store.close();
    }
    const pool = new pg.Pool({ connectionString: url });
    try {
      const client = await pool.connect();
      try {
        sqlite.exec("BEGIN");
        await client.query("BEGIN");
        await client.query("LOCK TABLE messages, attachments IN ACCESS EXCLUSIVE MODE");
        const existing = await client.query(
          "SELECT EXISTS(SELECT 1 FROM messages) OR EXISTS(SELECT 1 FROM attachments) AS occupied",
        );
        if (existing.rows[0].occupied)
          throw new Error("PostgreSQL store is not empty; refusing migration");
        const columns = sqlite.prepare("PRAGMA table_info(messages)").all();
        const deleted = columns.some((column) => column.name === "deleted_at")
          ? "deleted_at"
          : "NULL AS deleted_at";
        for (const row of sqlite
          .prepare(
            `SELECT id,source,ts,kind,direction,sender,sender_name,group_id,body,attachments,payload,received_at,${deleted} FROM messages ORDER BY id`,
          )
          .iterate()) {
          await client.query(
            `INSERT INTO messages (id,source,ts,kind,direction,sender,sender_name,group_id,body,attachments,payload,received_at,deleted_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            Object.values(row),
          );
        }
        for (const row of sqlite
          .prepare(
            "SELECT id,source,ts,file_name,content_type,size,local_path FROM attachments ORDER BY id",
          )
          .iterate()) {
          await client.query(
            `INSERT INTO attachments (id,source,ts,file_name,content_type,size,local_path)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            Object.values(row),
          );
        }
        const sequence = sqlite
          .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'")
          .get();
        const lastId = Number(sequence?.seq ?? 0);
        await client.query(
          `SELECT setval(pg_get_serial_sequence('messages', 'id'),
          GREATEST($1::bigint, COALESCE(MAX(id), 0), 1),
          GREATEST($1::bigint, COALESCE(MAX(id), 0)) > 0) FROM messages`,
          [lastId],
        );
        await client.query("COMMIT");
        sqlite.exec("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  } finally {
    sqlite.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const url = process.env.SIGNAL_POSTGRES_URL;
  if (!url?.trim()) {
    console.error("SIGNAL_POSTGRES_URL is required");
    process.exitCode = 1;
  } else {
    migrateToPostgres(resolveDbPath(), url)
      .then(() => {
        console.error("SQLite store migrated to PostgreSQL");
      })
      .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      });
  }
}
