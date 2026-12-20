import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { getDbPath, initDataDir } from "../config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let db: Database.Database | null = null;

// schema.sql's CREATE TABLE IF NOT EXISTS only shapes brand-new databases —
// a database file created before a column was added needs it bolted on
// explicitly. Add one guarded ALTER TABLE per such column here.
//
// The old `participants` table is no longer used (repos now have an owner
// account instead) but is left in place on databases that have it rather
// than dropped, so nothing in it is lost.
function migrate(database: Database.Database): void {
  const repoColumns = database.prepare(`PRAGMA table_info(repos)`).all() as { name: string }[];
  if (!repoColumns.some((c) => c.name === "owner_id")) {
    database.exec(`ALTER TABLE repos ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL`);
  }
  if (!repoColumns.some((c) => c.name === "sent_at")) {
    database.exec(`ALTER TABLE repos ADD COLUMN sent_at TEXT`);
  }

  // Existing collaborators were all on the owner's side: party A.
  const collabColumns = database.prepare(`PRAGMA table_info(repo_collaborators)`).all() as { name: string }[];
  if (!collabColumns.some((c) => c.name === "party")) {
    database.exec(
      `ALTER TABLE repo_collaborators ADD COLUMN party TEXT NOT NULL DEFAULT 'A' CHECK (party IN ('A', 'B'))`
    );
  }
  if (!collabColumns.some((c) => c.name === "role")) {
    database.exec(
      `ALTER TABLE repo_collaborators ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('lead', 'member'))`
    );
  }

  const prColumns = database.prepare(`PRAGMA table_info(pull_requests)`).all() as { name: string }[];
  if (!prColumns.some((c) => c.name === "base_branch")) {
    database.exec(`ALTER TABLE pull_requests ADD COLUMN base_branch TEXT`);
  }
  if (!prColumns.some((c) => c.name === "author_id")) {
    database.exec(`ALTER TABLE pull_requests ADD COLUMN author_id TEXT REFERENCES users(id) ON DELETE SET NULL`);
  }
}

/** Accounts used to have a required, unique email. Accounts are now
 * username-only, and SQLite can't drop a UNIQUE column in place, so the
 * table is rebuilt without it. Foreign keys are switched off while the old
 * table is dropped: otherwise dropping it would delete everyone's sessions
 * and un-own every repo. */
function dropUserEmail(database: Database.Database): void {
  const userColumns = database.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
  if (!userColumns.some((c) => c.name === "email")) return;
  database.pragma("foreign_keys = OFF");
  try {
    database.transaction(() => {
      database.exec(`
        CREATE TABLE users_new (
          id            TEXT PRIMARY KEY,
          username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
          display_name  TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at    TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO users_new (id, username, display_name, password_hash, created_at)
          SELECT id, username, display_name, password_hash, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
      `);
      const problems = database.pragma("foreign_key_check") as unknown[];
      if (problems.length > 0) throw new Error("account migration left broken references; rolled back");
    })();
  } finally {
    database.pragma("foreign_keys = ON");
  }
}

export function getDb(): Database.Database {
  if (db) return db;
  initDataDir();
  const dbPath = getDbPath();
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  db.exec(schema);
  migrate(db);
  dropUserEmail(db);
  return db;
}

export function resetDbForTests(): void {
  if (db) {
    db.close();
    db = null;
  }
}
