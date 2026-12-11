// The Mini App's "📚 Выжимки" tab: text summaries of saved videos and posts (a table of contents plus one
// JSON page per section), with read marks.
//
// The content is personal, so it never goes into the repository: scripts/import-reads.ts loads it into the
// database, and the API serves it only to the owner (authorize() in app/server.ts). The tab shows up only
// once something has been imported.
import { db } from '../db.ts';

db.exec(`
CREATE TABLE IF NOT EXISTS reads (
  k TEXT PRIMARY KEY,                 -- 'index' or a section route ('s01-02', 'ig03', …)
  v TEXT NOT NULL                     -- JSON
);
CREATE TABLE IF NOT EXISTS reads_done (
  r  TEXT PRIMARY KEY,                -- entry route ('v001', 'i042')
  at TEXT NOT NULL
);
`);

/** Keys of stored pages: the table of contents or a section route. */
export const PAGE_KEY = /^(index|[a-z]{1,3}\d{2}(-\d{2})?)$/;
/** Routes of single entries (what a read mark points at). */
export const ENTRY_KEY = /^[a-z]\d{3,4}$/;

const MAX_PAGE = 3_000_000; // bytes of UTF-8: one Vercel response stays well below its 4.5 MB limit

let known: { at: number; on: boolean } = { at: 0, on: false };
/** Whether the tab has content (checked at most once a minute per instance). */
export function readsEnabled(): boolean {
  if (Date.now() - known.at > 60_000) known = { at: Date.now(), on: Boolean(db.prepare("SELECT 1 AS x FROM reads WHERE k = 'index'").get()) };
  return known.on;
}

/** A stored page as JSON text, or null for an unknown key. */
export function readsPage(k: string): string | null {
  if (!PAGE_KEY.test(k)) return null;
  const r = db.prepare('SELECT v FROM reads WHERE k = ?').get(k) as { v: string } | undefined;
  return r?.v ?? null;
}

export function readsDone(): string[] {
  return (db.prepare('SELECT r FROM reads_done ORDER BY at').all() as { r: string }[]).map((x) => x.r);
}

/** Sets or clears one read mark; returns all marks. */
export function readsMark(r: string, on: boolean): string[] {
  if (!ENTRY_KEY.test(r)) throw new Error('bad entry');
  if (on) db.prepare('INSERT INTO reads_done(r, at) VALUES(?, ?) ON CONFLICT(r) DO NOTHING').run(r, new Date().toISOString());
  else db.prepare('DELETE FROM reads_done WHERE r = ?').run(r);
  return readsDone();
}

/**
 * Replaces the stored content with `pages` (key → JSON text). Everything is validated before anything is
 * written: the index must list sections and entries, a section page must map routes to markdown.
 * Read marks are kept.
 */
export function importReads(pages: Record<string, string>): { saved: number; removed: number } {
  const clean: [string, string][] = [];
  if (!pages.index) throw new Error('index.json is missing');
  for (const [k, text] of Object.entries(pages)) {
    if (!PAGE_KEY.test(k)) throw new Error(`bad page key: ${k}`);
    let v: unknown;
    try { v = JSON.parse(text); } catch { throw new Error(`${k}: not JSON`); }
    if (k === 'index') {
      const ix = v as { sections?: unknown; videos?: unknown };
      if (!Array.isArray(ix?.sections) || !Array.isArray(ix?.videos)) throw new Error('index: needs sections[] and videos[]');
    } else if (!v || typeof v !== 'object' || Array.isArray(v) || Object.entries(v).some(([r, md]) => !PAGE_KEY.test(r) && !ENTRY_KEY.test(r) || typeof md !== 'string')) {
      throw new Error(`${k}: needs { route: markdown }`);
    }
    const out = JSON.stringify(v);
    if (Buffer.byteLength(out) > MAX_PAGE) throw new Error(`${k}: too large (${Buffer.byteLength(out)} bytes)`);
    clean.push([k, out]);
  }
  // Turso writes one row per request and without a transaction: sections first, the index last, so an
  // interrupted import never leaves an index pointing at pages that aren't there yet.
  clean.sort((a, b) => Number(a[0] === 'index') - Number(b[0] === 'index'));
  for (const [k, v] of clean) db.prepare('INSERT INTO reads(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  const stale = (db.prepare('SELECT k FROM reads').all() as { k: string }[]).map((x) => x.k).filter((k) => !(k in pages));
  for (const k of stale) db.prepare('DELETE FROM reads WHERE k = ?').run(k);
  known = { at: 0, on: false };
  return { saved: clean.length, removed: stale.length };
}
