// The shared tests' own database. It holds frozen copies of the shared questions, their images and the answers of the
// people who took them, and nothing else from the library. Two processes open it: the owner's server, which writes the
// tests, and the public one (src/server/share-main.ts), which only ever sees this file.
import { DatabaseSync, constants } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type DB, DEFAULT_DB_PATH, tx } from './db.ts';
import type { QType } from './qtypes.ts';

export interface Frozen { qid: number; type: QType; prompt: string; spec: any; explanation: string | null; topic: string; difficulty: number; /** Variants of one question; kept for adaptive tests only. */ group?: string }
export type AnswersWhen = 'after' | 'closed' | 'never';
export interface TestRow {
  id: number; token: string; media_key: string; pass_hash: string | null; title: string; intro: string | null; practice_set_id: number | null; items: string; time_limit_s: number | null;
  answers: AnswersWhen; attempts: number; shuffle: number; created_by: string; created_at: number; expires_at: number | null; closed_at: number | null;
  /** Null: everyone gets all the questions. Else the questions are a bank, and each run is asked this many, chosen as it goes. */
  adaptive: number | null;
}
export interface RunRow {
  id: number; test_id: number; key_hash: string; name: string; person_hash: string; started_at: number; deadline: number;
  submitted_at: number | null; seed: number; answers: string; score: number | null; results: string | null;
  /** Adaptive runs: JSON Step[], in the order asked. The last has no score while it waits for its answer. */
  asked: string | null;
  /** Adaptive runs, once finished: JSON Levels (share-adapt.ts). */
  levels: string | null;
}
/** i: position in the test's questions. s: score. a: false for "I don't know". */
export interface Step { i: number; s?: number; a?: boolean }

/** Ordered migrations. Never edit an applied one; append a new entry. */
const MIGRATIONS: string[] = [
  /* 1 */ `
  CREATE TABLE shared_tests (
    id INTEGER PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,        -- the unguessable part of the link; kept readable so the link can be copied again
    media_key TEXT NOT NULL,           -- part of the image addresses, which only someone who got in is given
    pass_hash TEXT,                    -- null: a draft the owner has not opened yet. The password itself is not stored
    title TEXT NOT NULL,               -- also the test name people have to give
    intro TEXT,
    practice_set_id INTEGER,           -- where the questions came from, if a set
    items TEXT NOT NULL,               -- JSON: frozen copies of the questions, answers included
    time_limit_s INTEGER,
    answers TEXT NOT NULL DEFAULT 'after',   -- when takers see right answers: after | closed | never
    attempts INTEGER NOT NULL DEFAULT 1,     -- per person; 0 = unlimited
    shuffle INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL DEFAULT 'user',
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    closed_at INTEGER
  );
  CREATE TABLE shared_media (
    test_id INTEGER NOT NULL REFERENCES shared_tests(id) ON DELETE CASCADE,
    file TEXT NOT NULL,                -- content hash + extension, as in the library
    data BLOB NOT NULL,
    PRIMARY KEY (test_id, file)
  ) WITHOUT ROWID;
  -- One person taking one shared test.
  CREATE TABLE shared_runs (
    id INTEGER PRIMARY KEY,
    test_id INTEGER NOT NULL REFERENCES shared_tests(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL UNIQUE,     -- SHA-256 of the key the taker's browser holds
    name TEXT NOT NULL,                -- as typed by the taker; untrusted
    person_hash TEXT NOT NULL,         -- SHA-256 of a random id in the taker's browser, to count tries
    started_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    submitted_at INTEGER,
    seed INTEGER NOT NULL,             -- decides question order, option order and generated numbers
    answers TEXT NOT NULL DEFAULT '{}',      -- JSON {question number: response}, in the scrambled terms the taker saw
    score REAL,
    results TEXT                       -- JSON [{score, answered}], in the test's own question order
  );
  CREATE INDEX shared_runs_test ON shared_runs(test_id);
  `,
  /* 2: adaptive tests. Only adds, so the version before it still works on this file once user_version is set back to 1. */ `
  ALTER TABLE shared_tests ADD COLUMN adaptive INTEGER;  -- questions per run, chosen from items as it goes; null = everyone gets all of them
  ALTER TABLE shared_runs ADD COLUMN asked TEXT;         -- JSON [{i, s, a}]: what an adaptive run asked, in order
  ALTER TABLE shared_runs ADD COLUMN levels TEXT;        -- JSON {level, score, topics}: what it showed
  CREATE INDEX shared_runs_person ON shared_runs(test_id, person_hash);
  `,
];

const MAX_BYTES = 768 * 1024 * 1024;

/** Where the shared tests of a library live: SOCRATES_SHARE_DIR, or share/ next to the library. */
export function shareDbPath(libraryPath = DEFAULT_DB_PATH): string {
  if (libraryPath === ':memory:') return libraryPath;
  return join(process.env.SOCRATES_SHARE_DIR ?? join(dirname(libraryPath), 'share'), 'share.db');
}

/**
 * The public process can write to this file, so neither side trusts what is in it: no links (one could point at the
 * library), no triggers or views, and SQLite's defensive settings. With `taker`, the connection can do nothing but
 * read tests and write runs.
 */
export function openShareDb(path: string, opts: { taker?: boolean } = {}): DB {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
    for (const f of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
      const s = lstatSync(f, { throwIfNoEntry: false });
      if (s && (!s.isFile() || s.nlink > 1)) throw new Error(`${f} must be an ordinary file.`);
    }
  }
  const db = new DatabaseSync(path, { defensive: true, allowExtension: false });
  try {
    db.exec(`PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;`);
    const { page_size } = db.prepare('PRAGMA page_size').get() as { page_size: number };
    db.exec(`PRAGMA max_page_count = ${Math.floor(MAX_BYTES / page_size)}`);
    migrate(db);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view')").get()) throw new Error('The shared tests database has triggers or views, which Socrates never makes. It will not be opened.');
    if (opts.taker) restrict(db);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** Either process may get here first, so the version is read again once the write lock is held. */
function migrate(db: DB) {
  const version = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version() > MIGRATIONS.length) throw new Error('The shared tests database is from a newer version of Socrates.');
  while (version() < MIGRATIONS.length)
    tx(db, () => {
      const v = version();
      if (v >= MIGRATIONS.length) return;
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
}

const { SQLITE_OK, SQLITE_DENY, SQLITE_SELECT, SQLITE_READ, SQLITE_FUNCTION, SQLITE_TRANSACTION, SQLITE_INSERT, SQLITE_UPDATE } = constants;
function restrict(db: DB) {
  db.setAuthorizer((action, arg) => {
    if (action === SQLITE_SELECT || action === SQLITE_READ || action === SQLITE_FUNCTION || action === SQLITE_TRANSACTION) return SQLITE_OK;
    return (action === SQLITE_INSERT || action === SQLITE_UPDATE) && arg === 'shared_runs' ? SQLITE_OK : SQLITE_DENY;
  });
}

/** A checked daily copy next to the library's backups, which the off-node job ships. Keeps the newest 3. */
export function backupShareDb(db: DB, path: string, libraryPath = DEFAULT_DB_PATH): string | null {
  if (path === ':memory:') return null;
  const dir = join(dirname(libraryPath), 'backups');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `share-${new Date().toISOString().slice(0, 10)}.db`);
  if (existsSync(file)) return null;
  const part = `${file}.part`;
  if (existsSync(part)) unlinkSync(part);
  db.exec(`VACUUM INTO '${part.replace(/'/g, "''")}'`);
  const copy = new DatabaseSync(part, { readOnly: true, defensive: true });
  let check: string;
  try { check = (copy.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check).join('; '); } finally { copy.close(); }
  if (check !== 'ok') {
    unlinkSync(part);
    throw new Error(`The copy of the shared tests failed its integrity check: ${check.slice(0, 500)}`);
  }
  renameSync(part, file);
  for (const f of readdirSync(dir).filter((x) => /^share-\d{4}-\d{2}-\d{2}\.db$/.test(x)).sort().reverse().slice(3)) unlinkSync(join(dir, f));
  return file;
}
