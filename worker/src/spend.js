// What transcripts may cost: a monthly allowance per person and a daily ceiling for the whole site.
// Saving never depends on this; past a limit the item is simply saved without a transcript.
import { cachedTranscript, cacheTranscript } from './podcast-transcripts.js';

const MONTH = 30 * 86400;
const DAY = 86400;
const NO_CAPTIONS_TTL = 7 * DAY;
const nowSec = () => Math.floor(Date.now() / 1000);

/** Takes units from a bucket in one statement. Returns false, taking nothing, when they don't fit. */
export async function take(db, bucket, units, limit, windowSec) {
  if (units > limit) return false;
  const now = nowSec();
  const row = await db.prepare(`INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?, ?, ?)
      ON CONFLICT(bucket) DO UPDATE SET
        count = CASE WHEN rate_limits.reset_at <= ? THEN excluded.count ELSE rate_limits.count + excluded.count END,
        reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
      WHERE CASE WHEN rate_limits.reset_at <= ? THEN 0 ELSE rate_limits.count END + excluded.count <= ?
      RETURNING count`).bind(bucket, units, now + windowSec, now, now, now, limit).first();
  return !!row;
}

/** Adjusts a bucket after the fact: negative gives units back, positive records a longer episode than expected. */
export const adjust = (db, bucket, units) =>
  db.prepare('UPDATE rate_limits SET count = MAX(0, count + ?) WHERE bucket = ?').bind(units, bucket).run();

const buckets = (userId, kind) => [`tm:${kind}:${userId}`, `td:${kind}`];

/** kind: 'video' (1 unit each) or 'podcast' (1 unit per hour of audio). Returns '' when allowed, else who ran out. */
export async function spend(db, userId, limits, kind, units = 1) {
  const [person, site] = buckets(userId, kind);
  const l = limits.transcripts[kind];
  if (!(await take(db, person, units, l.personMonth, MONTH))) return 'user';
  if (!(await take(db, site, units, l.siteDay, DAY))) { await adjust(db, person, -units); return 'site'; }
  return '';
}

export async function correct(db, userId, kind, units) {
  if (units) for (const b of buckets(userId, kind)) await adjust(db, b, units);
}

/** True when a person or the site has gone past its allowance (an episode turned out longer than it said). */
export async function overLimit(db, userId, limits, kind) {
  const [person, site] = buckets(userId, kind);
  const row = await db.prepare(`SELECT COALESCE(SUM((bucket = ? AND count > ?) OR (bucket = ? AND count > ?)), 0) AS n
    FROM rate_limits WHERE bucket IN (?, ?) AND reset_at > ?`)
    .bind(person, limits.transcripts[kind].personMonth, site, limits.transcripts[kind].siteDay, person, site, nowSec()).first();
  return row.n > 0;
}

/** For something reserved more than a day ago: that day's site total is history, so only the person gets it back. */
export const giveBackPerson = (db, userId, kind, units) => adjust(db, buckets(userId, kind)[0], -units);

/** Hours of audio, rounded up. Unknown length counts as one hour until the real length comes back. */
export const audioHours = seconds => Math.max(1, Math.ceil((Number(seconds) || 0) / 3600));

export const limitNotice = who => (who === 'user'
  ? 'Saved. You have used your transcripts for this month.'
  : 'Saved. New transcripts are paused until tomorrow.');

/**
 * Wraps the paid YouTube transcript service: a video anyone has saved before is free, and so is one we recently
 * learned has no captions. Only the service's own text is shared, never a transcript a user sent or pasted.
 */
export function paidYouTubeTranscript({ db, userId, limits, provider, onLimit = () => {} }) {
  if (!provider) return null;
  return async watchUrl => {
    const id = new URL(watchUrl).searchParams.get('v');
    const key = `yt_${id}`, none = `none:yt_${id}`;
    const known = await cachedTranscript(db, [key]);
    if (known) return known;
    if (await db.prepare('SELECT 1 FROM podcast_transcripts WHERE key = ? AND created_at > ?').bind(none, nowSec() - NO_CAPTIONS_TTL).first()) return '';
    const out = await spend(db, userId, limits, 'video');
    if (out) { onLimit(out); throw new Error('transcript limit reached'); }
    let text;
    try { text = await provider(watchUrl); }
    catch (err) { if (err.unspent) await correct(db, userId, 'video', -1); throw err; }
    if (text) await cacheTranscript(db, [key], text, 'supadata');
    else await db.prepare(`INSERT INTO podcast_transcripts (key, text, source, created_at) VALUES (?, '', 'none', ?)
      ON CONFLICT(key) DO UPDATE SET created_at = excluded.created_at`).bind(none, nowSec()).run();
    return text;
  };
}
