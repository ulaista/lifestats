// Music from this Mac to the cloud lifestats (replaces Last.fm, which closed its free history API).
// Reads the Music app's library; with "Sync Library" on it also counts plays from the iPhone. Sends only
// tracks whose play count or last-played date changed since the previous run, so a run is cheap.
//
// Needs in .env: LIFESTATS_URL (https://your-app.vercel.app) and INGEST_TOKEN.
// MAC_MUSIC_LAUNCH=1 keeps the Music app running hidden, so iPhone plays sync in even when you don't open it.
// Run every few minutes: node --no-warnings scripts/mac-agent.ts install   (sets up a launchd agent)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMacMusic, type MusicSnap } from '../server/import/mac-music-read.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(root, '.env')); } catch { /* env from launchd */ }
const base = (process.env.LIFESTATS_URL || '').replace(/\/+$/, '');
const token = process.env.INGEST_TOKEN || '';
if (!/^https:\/\//.test(base) || !token) { console.error('Нужны LIFESTATS_URL (https://…) и INGEST_TOKEN в .env'); process.exit(1); }

const cacheFile = path.join(root, 'data', 'mac-music-cache.json');
type Cache = { tracks: Record<string, [number, string | null]>; now: string; sentAt?: number; baselineDone?: boolean };
let cache: Cache = { tracks: {}, now: '' };
try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* first run: send everything */ }

const snap = await readMacMusic();
if (!snap) { console.log('Music не запущен — пропуск'); process.exit(0); }

const idx: number[] = [];
for (let i = 0; i < snap.id.length; i++) {
  const c = cache.tracks[snap.id[i]];
  if (!c || c[0] !== (snap.count[i] || 0) || c[1] !== snap.played[i]) idx.push(i);
}
const now = JSON.stringify(snap.now ?? null);
// Nothing new: still a heartbeat every 3 h, so the watchdog knows the Mac is alive.
if (!idx.length && now === cache.now && Date.now() - (cache.sentAt ?? 0) < 3 * 3600_000) { console.log('без изменений'); process.exit(0); }
// Until one full sync went through, tracks unknown to the server are a baseline (a failed chunk mid-way
// must not turn the rest of the library's history into new plays on the next run).
const baseline = !cache.baselineDone;

const pick = (ix: number[]): MusicSnap => ({
  now: snap.now ?? null, baseline,
  id: ix.map((i) => snap.id[i]), name: ix.map((i) => snap.name[i]), artist: ix.map((i) => snap.artist[i]), album: ix.map((i) => snap.album[i]),
  genre: ix.map((i) => snap.genre[i]), count: ix.map((i) => snap.count[i]), played: ix.map((i) => snap.played[i]), dur: ix.map((i) => snap.dur[i]),
});

let added = 0;
const CHUNK = 250; // one request stays well within the function's time limit (each row is a round trip)
for (let off = 0; off === 0 || off < idx.length; off += CHUNK) {
  const part = idx.slice(off, off + CHUNK);
  const res = await fetch(`${base}/music`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(pick(part)), signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) { console.error(`Сервер ответил ${res.status}: ${(await res.text()).slice(0, 200)}`); process.exit(1); }
  added += Number(((await res.json()) as { added?: number }).added || 0);
  for (const i of part) cache.tracks[snap.id[i]] = [snap.count[i] || 0, snap.played[i]];
  cache.now = now;
  cache.sentAt = Date.now();
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
}
cache.baselineDone = true;
fs.writeFileSync(cacheFile, JSON.stringify(cache));
console.log(`отправлено треков: ${idx.length}, новых прослушиваний: ${added}`);
