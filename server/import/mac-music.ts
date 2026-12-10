// Music listening straight from the Music app on this Mac — no Last.fm, no third-party apps.
// With "Sync Library" on, the Mac's library carries play counts and last-played dates for
// plays on the iPhone too. We snapshot the library every few minutes and turn play-count
// increases into plays. Also reads "now playing".
//
// Limits: only tracks in the library count; play time is approximate (last-played date or
// poll time); history before the first snapshot is unknown (use the Apple privacy export for that).
import { readMacMusic, localIso, type MusicSnap } from './mac-music-read.ts';
export { readMacMusic, type MusicSnap };
import { db, kvGet, kvSet, tx } from '../db.ts';
import { notify } from '../events.ts';

db.exec(`CREATE TABLE IF NOT EXISTS mac_music_lib (
  pid TEXT PRIMARY KEY, artist TEXT, title TEXT, album TEXT, genre TEXT,
  duration_ms INTEGER, play_count INTEGER, played_at TEXT
) WITHOUT ROWID`);

export const macMusicState = { enabled: process.platform === 'darwin' && process.env.MAC_MUSIC !== '0', running: false, tracks: 0, lastPoll: null as string | null, error: null as string | null, baseline: kvGet('macmusic:baseline') ?? null };

const LOCAL_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Validate a snapshot that came over the network (the Mac pusher); throws on a malformed one. */
export function parseMusicSnap(d: any): MusicSnap {
  if (!d || !Array.isArray(d.id)) throw new Error('expected {id:[], name:[], ...}');
  const baseline = d.baseline === true;
  const n = d.id.length;
  if (n > 5000) throw new Error('too many tracks in one request (max 5000)');
  for (const k of ['name', 'artist', 'album', 'genre', 'count', 'played', 'dur']) if (!Array.isArray(d[k]) || d[k].length !== n) throw new Error(`${k}: expected an array of ${n}`);
  const now = d.now && typeof d.now === 'object' ? { artist: str(d.now.artist), title: str(d.now.title), album: str(d.now.album) } : null;
  return {
    now, baseline,
    id: d.id.map((x: unknown) => { const v = str(x, 64); if (!v) throw new Error('empty track id'); return v; }),
    name: d.name.map((x: unknown) => str(x)), artist: d.artist.map((x: unknown) => str(x)), album: d.album.map((x: unknown) => str(x)), genre: d.genre.map((x: unknown) => str(x, 100)),
    count: d.count.map((x: unknown) => (Number.isFinite(Number(x)) ? Math.max(0, Math.min(1e6, Math.floor(Number(x)))) : 0)),
    played: d.played.map((x: unknown) => (typeof x === 'string' && LOCAL_TS.test(x) ? x : null)),
    dur: d.dur.map((x: unknown) => (Number.isFinite(Number(x)) ? Math.max(0, Math.min(36000, Number(x))) : 0)),
  };
}

/** Turn play-count increases since the stored library into plays (source 'mac'). A partial snapshot is fine:
 *  only the tracks it carries are compared and updated. `nowLocal` is "now" in the owner's local time. */
export function applyMusicSnapshot(snap: MusicSnap, nowLocal: string): { added: number; changed: boolean } {
  const np = snap.now ? JSON.stringify({ artist: snap.now.artist || '?', title: snap.now.title, album: snap.now.album || null, via: 'mac' }) : '';
  let changed = false;
  if (np !== (kvGet('music:nowplaying') ?? '')) { kvSet('music:nowplaying', np); changed = true; }

  const prev = new Map<string, { play_count: number; played_at: string | null }>();
  for (const r of db.prepare('SELECT pid, play_count, played_at FROM mac_music_lib').all() as { pid: string; play_count: number; played_at: string | null }[]) prev.set(r.pid, r);
  const firstRun = prev.size === 0;
  const upLib = db.prepare(`INSERT INTO mac_music_lib VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(pid) DO UPDATE SET
    artist = excluded.artist, title = excluded.title, album = excluded.album, genre = excluded.genre,
    duration_ms = excluded.duration_ms, play_count = excluded.play_count, played_at = excluded.played_at`);
  const addPlay = db.prepare(`INSERT INTO music_plays (source, date, played_at, hour, artist, title, album, genre, play_count, skip_count, duration_ms)
    VALUES ('mac',?,?,?,?,?,?,?,?,0,?) ON CONFLICT(source, played_at, artist, title) DO UPDATE SET
    play_count = play_count + excluded.play_count, duration_ms = COALESCE(duration_ms,0) + COALESCE(excluded.duration_ms,0)`);

  let added = 0;
  tx(() => {
    for (let i = 0; i < snap.id.length; i++) {
      const pid = snap.id[i];
      const count = snap.count[i] || 0;
      const durMs = snap.dur[i] ? Math.round(snap.dur[i] * 1000) : null;
      const played = snap.played[i];
      const p = prev.get(pid);
      if (p && count === p.play_count && played === p.played_at) continue; // unchanged
      // During the Mac's first sync (baseline) a track the server hasn't seen is a baseline, not new plays:
      // its whole play count is history from before tracking began.
      if (!firstRun && (p || !snap.baseline) && count > (p?.play_count ?? 0)) {
        const d = count - (p?.play_count ?? 0);
        // Use the track's last-played time if it moved since the last snapshot, else "now".
        const at = played && played !== p?.played_at ? played : nowLocal;
        addPlay.run(at.slice(0, 10), at, +at.slice(11, 13), snap.artist[i] || 'Неизвестный исполнитель', snap.name[i] || '?', snap.album[i] || null, snap.genre[i] || null, d, durMs !== null ? durMs * d : null);
        added += d;
      }
      upLib.run(pid, snap.artist[i], snap.name[i], snap.album[i], snap.genre[i], durMs, count, played);
    }
  });
  if (firstRun) { kvSet('macmusic:baseline', nowLocal); macMusicState.baseline = nowLocal; }
  if (seedLibraryHistory()) changed = true;
  kvSet('macmusic:last', new Date().toISOString());
  return { added, changed: changed || added > 0 };
}

export async function pollMacMusic(): Promise<{ added: number }> {
  const snap = await readMacMusic();
  macMusicState.lastPoll = new Date().toISOString();
  macMusicState.running = !!snap;
  macMusicState.error = null;
  if (!snap) return { added: 0 };
  const r = applyMusicSnapshot(snap, localIso(new Date()));
  macMusicState.tracks = snap.id.length;
  if (r.changed) notify('music');
  return { added: r.added };
}

/** Library history: every track's last-played date counts as one play (source 'maclib').
 *  Gives months of listening history right away; exact plays from polling win on the same day. */
export function seedLibraryHistory(): number {
  const r = db.prepare(`INSERT OR IGNORE INTO music_plays (source, date, played_at, hour, artist, title, album, genre, play_count, skip_count, duration_ms)
    SELECT 'maclib', substr(played_at, 1, 10), played_at, CAST(substr(played_at, 12, 2) AS INT), COALESCE(artist, 'Неизвестный исполнитель'), COALESCE(title, '?'), album, genre, 1, 0, duration_ms
    FROM mac_music_lib WHERE played_at IS NOT NULL`).run();
  return Number(r.changes);
}

export function startMacMusic(intervalMin = Number(process.env.MAC_MUSIC_MINUTES || 2)) {
  if (!macMusicState.enabled) return;
  const seeded = seedLibraryHistory();
  if (seeded) console.log(`[music] история из медиатеки: +${seeded}`);
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    pollMacMusic()
      .then((r) => r.added && console.log(`[music] +${r.added} прослушиваний`))
      .catch((e) => { macMusicState.error = e.message; console.error('[music]', e.message); })
      .finally(() => { running = false; });
  };
  setTimeout(run, 3000);
  setInterval(run, intervalMin * 60_000);
}
