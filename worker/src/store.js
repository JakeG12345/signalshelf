// D1 data layer (multi-user). Entry SQL comes from shared/core.js, scoped by user_id.
import {
  HttpError, hydrate, buildEntriesQuery, buildUpsert, buildPatch, reindexStatements, statsStatements
} from '../../shared/core.js';

const ENTRY_COLUMNS = `
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    creator TEXT,
    url TEXT,
    published_at TEXT,
    watched_at TEXT,
    duration_sec INTEGER,
    tags TEXT DEFAULT '[]',
    transcript TEXT,
    notes TEXT,
    signal_rating INTEGER,
    monetization_models TEXT DEFAULT '[]',
    key_takeaways TEXT DEFAULT '[]',
    personal_notes TEXT DEFAULT '',
    status TEXT DEFAULT 'watched',
    thumbnail TEXT,
    transcript_status TEXT,
    description TEXT,
    claude_notes TEXT,
    created_at TEXT,
    updated_at TEXT`;

export const CLOUD_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL UNIQUE,
    handle TEXT UNIQUE,
    display_name TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    created_ip_hash TEXT,
    password_hash TEXT,
    password_salt TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    key_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS entries (
    user_id TEXT NOT NULL,
    id TEXT NOT NULL,${ENTRY_COLUMNS},
    PRIMARY KEY (user_id, id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_entries_user_watched ON entries(user_id, watched_at)`,
  `CREATE INDEX IF NOT EXISTS idx_entries_user_rating ON entries(user_id, signal_rating)`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT,
    PRIMARY KEY (user_id, key)
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
    id UNINDEXED, user_id UNINDEXED, title, creator, transcript, notes, takeaways, models,
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS follows (
    follower_id TEXT NOT NULL,
    followee_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (follower_id, followee_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    bucket TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS stt_jobs (
    user_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    audio_url TEXT NOT NULL,
    cache_keys TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    hours INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, entry_id)
  )`,
  `CREATE TABLE IF NOT EXISTS podcast_transcripts (
    key TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    source TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_states (
    state TEXT PRIMARY KEY,
    user_id TEXT,
    created_at INTEGER NOT NULL
  )`
];

// The schema changes on every fresh Worker start used to run all of this DDL, which made requests fail whenever
// D1 hiccuped. Now it runs once per schema version: a normal start does one small read of schema_meta.
// Bump MIGRATIONS when you add a migration below; changes to CLOUD_SCHEMA_SQL bump the tag automatically.
const MIGRATIONS = 6;
const SCHEMA_TAG = (() => {
  let h = 5381;
  for (const ch of JSON.stringify(CLOUD_SCHEMA_SQL) + MIGRATIONS) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return `v${MIGRATIONS}-${h.toString(36)}`;
})();

const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Retries brief D1 failures (lost connection, overloaded, reset) a couple of times before giving up. */
export async function withRetry(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (err) {
      if (i >= tries || /no such|syntax|constraint|UNIQUE|SQLITE_ERROR/i.test(err?.message || '')) throw err;
      console.error(`D1 attempt ${i} failed, retrying:`, err?.message);
      await sleep(100 * i * i);
    }
  }
}

async function schemaCurrent(db) {
  try {
    const row = await db.prepare("SELECT value FROM schema_meta WHERE key = 'schema'").first();
    return row?.value === SCHEMA_TAG;
  } catch (err) {
    if (/no such table/i.test(err?.message || '')) return false; // first run on this database
    throw err;
  }
}

let schemaReady = null;
export function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = withRetry(async () => {
      if (await schemaCurrent(db)) return;
      await migrate(db);
      await db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(SCHEMA_TAG).run();
    }).catch(err => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

async function migrate(db) {
  {
      // v2 (single-user) databases had `entries` without user_id: park them and start the multi-user schema.
      const cols = (await db.prepare('PRAGMA table_info(entries)').all()).results || [];
      if (cols.length && !cols.some(c => c.name === 'user_id')) {
        await db.batch([
          db.prepare('ALTER TABLE entries RENAME TO entries_v2_legacy'),
          db.prepare('DROP TABLE IF EXISTS entries_fts'),
          db.prepare('DROP INDEX IF EXISTS idx_entries_watched'),
          db.prepare('DROP INDEX IF EXISTS idx_entries_rating')
        ]);
      }
      await db.batch(CLOUD_SCHEMA_SQL.map(sql => db.prepare(sql)));
      // Columns added after launch
      const userCols = ((await db.prepare('PRAGMA table_info(users)').all()).results || []).map(c => c.name);
      const add = [['password_hash', 'TEXT'], ['password_salt', 'TEXT'], ['bio', 'TEXT'], ['is_private', 'INTEGER DEFAULT 0'], ['google_sub', 'TEXT']]
        .filter(([c]) => !userCols.includes(c));
      if (add.length) await db.batch(add.map(([c, t]) => db.prepare(`ALTER TABLE users ADD COLUMN ${c} ${t}`)));
      await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub)').run();
      const entryCols = ((await db.prepare('PRAGMA table_info(entries)').all()).results || []).map(c => c.name);
      if (!entryCols.includes('description')) {
        await db.batch([
          db.prepare('ALTER TABLE entries ADD COLUMN description TEXT'),
          db.prepare('ALTER TABLE entries ADD COLUMN claude_notes TEXT'),
          // Podcasts used to keep the show notes in the transcript field: move them to description
          db.prepare(`UPDATE entries SET description = transcript, transcript = '',
              transcript_status = CASE WHEN transcript_status = 'pending' THEN 'pending' ELSE 'missing' END
            WHERE source = 'apple_podcasts' AND transcript_status IN ('description', 'pending')`)
        ]);
      }
      const jobCols = ((await db.prepare('PRAGMA table_info(stt_jobs)').all()).results || []).map(c => c.name);
      if (!jobCols.includes('hours')) await db.prepare('ALTER TABLE stt_jobs ADD COLUMN hours INTEGER DEFAULT 0').run();
      await db.prepare('DROP TABLE IF EXISTS transcript_jobs').run(); // replaced by stt_jobs
      // Sharing came back as opt-in (Dec 2026): everyone who signed up while shelves were private stays private.
      // Runs once, so people who turn their profile on later are never switched back.
      if (!(await db.prepare("SELECT 1 FROM schema_meta WHERE key = 'sharing_opt_in'").first())) {
        await db.batch([
          db.prepare('UPDATE users SET is_private = 1'),
          db.prepare("INSERT INTO schema_meta (key, value) VALUES ('sharing_opt_in', '1')")
        ]);
      }
  }
}

const bindAll = (db, stmts) => stmts.map(s => db.prepare(s.sql).bind(...s.params));

/** Everything a signed-in user can do with their own data. */
export function createStore(db, userId) {
  if (!userId) throw new Error('createStore needs a userId');
  const reindex = id => bindAll(db, reindexStatements(id, userId));

  const store = {
    userId,

    async get(id) {
      return hydrate(await db.prepare('SELECT * FROM entries WHERE user_id = ? AND id = ?').bind(userId, id).first());
    },

    async count() {
      return (await db.prepare('SELECT COUNT(*) AS n FROM entries WHERE user_id = ?').bind(userId).first()).n;
    },

    async upsert(data) {
      const { sql, params } = buildUpsert(data, undefined, userId);
      await db.batch([db.prepare(sql).bind(...params), ...reindex(data.id)]);
      return store.get(data.id);
    },

    async update(id, patch) {
      const current = await store.get(id);
      if (!current) throw new HttpError(404, `No entry with id ${id}`);
      const { sets, vals } = buildPatch(current, patch);
      if (!sets.length) return current;
      await db.batch([
        db.prepare(`UPDATE entries SET ${sets.join(', ')} WHERE user_id = ? AND id = ?`).bind(...vals, userId, id),
        ...reindex(id)
      ]);
      return store.get(id);
    },

    async remove(id) {
      const [del] = await db.batch([
        db.prepare('DELETE FROM entries WHERE user_id = ? AND id = ?').bind(userId, id),
        db.prepare('DELETE FROM entries_fts WHERE user_id = ? AND id = ?').bind(userId, id)
      ]);
      return (del.meta?.changes || 0) > 0;
    },

    async query(filters = {}) {
      const q = buildEntriesQuery({ ...filters, userId });
      if (!q) return [];
      const { results } = await db.prepare(q.sql).bind(...q.params).all();
      return results.map(hydrate);
    },

    async all() {
      const { results } = await db.prepare('SELECT * FROM entries WHERE user_id = ? ORDER BY watched_at DESC').bind(userId).all();
      return results.map(r => { const { user_id, ...rest } = hydrate(r); return rest; });
    },

    async stats() {
      const [totals, models] = await db.batch(bindAll(db, statsStatements(userId)));
      return { ...totals.results[0], models: models.results };
    },

    async getSetting(key, fallback = null) {
      const row = await db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').bind(userId, key).first();
      if (!row) return fallback;
      try { return JSON.parse(row.value); } catch { return fallback; }
    },

    async setSetting(key, value) {
      await db.prepare(`INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
        ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`).bind(userId, key, JSON.stringify(value)).run();
      return value;
    },

    /** Permanently deletes the account and all of its data. */
    async destroy() {
      await db.batch([
        db.prepare('DELETE FROM entries_fts WHERE user_id = ?').bind(userId),
        db.prepare('DELETE FROM entries WHERE user_id = ?').bind(userId),
        db.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(userId),
        db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
        db.prepare('DELETE FROM stt_jobs WHERE user_id = ?').bind(userId),
        db.prepare('DELETE FROM follows WHERE follower_id = ? OR followee_id = ?').bind(userId, userId),
        db.prepare('DELETE FROM users WHERE id = ?').bind(userId)
      ]);
    }
  };
  return store;
}
