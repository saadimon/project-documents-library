import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrations } from "./schema.js";

export type Db = DatabaseSync;

export const DB_FILE = "library.db";
/** The file's name before the app was renamed; data dirs and backups from then still hold it. */
const OLD_DB_FILE = "compiler.db";

export function openDb(dataDir: string): Db {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, DB_FILE);
  const old = path.join(dataDir, OLD_DB_FILE);
  if (!fs.existsSync(file) && fs.existsSync(old)) {
    // The WAL holds committed pages not yet in the main file, so it moves with it.
    for (const suffix of ["-wal", "-shm", ""]) {
      if (fs.existsSync(old + suffix)) fs.renameSync(old + suffix, file + suffix);
    }
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = NORMAL");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let i = row.user_version; i < migrations.length; i++) {
    transaction(db, () => {
      db.exec(migrations[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

/** Runs fn inside a transaction. Nested calls join the outer transaction. */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function now(): string {
  return new Date().toISOString();
}
