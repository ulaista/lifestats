// Reading the Music app's library on this Mac (JXA). No database access here: the cloud pusher
// (scripts/mac-music-push.ts) uses it without opening the database.
import { execFile } from 'node:child_process';

// JXA: bulk property reads are fast even for big libraries. Never launches Music if it's closed
// (unless allowLaunch), so the poller doesn't pop the app open on its own.
const SCRIPT = (allowLaunch: boolean) => `
const M = Application('Music');
if (!M.running() && !${allowLaunch}) { JSON.stringify({ running: false }); } else {
  const t = M.libraryPlaylists[0].tracks;
  let now = null;
  try { if (M.playerState() === 'playing') { const c = M.currentTrack; now = { artist: c.artist(), title: c.name(), album: c.album() }; } } catch (e) {}
  JSON.stringify({ running: true, now,
    id: t.persistentID(), name: t.name(), artist: t.artist(), album: t.album(), genre: t.genre(),
    count: t.playedCount(), played: t.playedDate(), dur: t.duration() });
}`;

interface Snap {
  running: boolean; now?: { artist: string; title: string; album: string } | null;
  id: string[]; name: string[]; artist: string[]; album: string[]; genre: string[]; count: number[]; played: (string | null)[]; dur: number[];
}

function runJxa(src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', src], { maxBuffer: 256 * 1024 * 1024, timeout: 120_000 }, (err, out, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(out));
  });
}

const pad = (n: number) => String(n).padStart(2, '0');
/** ISO (UTC) → local wall-clock "YYYY-MM-DDTHH:MM:SS" in this Mac's timezone. */
export function localIso(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** MAC_MUSIC_LAUNCH=1: keep the Music app running hidden in the background, so plays from the iPhone sync in. */
function ensureMusicRunning(): Promise<void> {
  return new Promise((resolve) => execFile('pgrep', ['-x', 'Music'], (err) => {
    if (!err) return resolve();
    execFile('open', ['-g', '-j', '-a', 'Music'], () => setTimeout(resolve, 8000));
  }));
}

/** One library snapshot: parallel arrays (as JXA returns them); `played` is local wall-clock time. */
export interface MusicSnap {
  now?: { artist: string; title: string; album: string } | null;
  /** The sender has no record of what it sent before: unknown tracks are a baseline (see applyMusicSnapshot). */
  baseline?: boolean;
  id: string[]; name: string[]; artist: string[]; album: string[]; genre: string[]; count: number[]; played: (string | null)[]; dur: number[];
}

/** Read the Music app's library on this Mac (null if Music isn't running). `played` is converted to local time. */
export async function readMacMusic(): Promise<MusicSnap | null> {
  if (process.env.MAC_MUSIC_LAUNCH === '1') await ensureMusicRunning();
  const snap = JSON.parse(await runJxa(SCRIPT(false))) as Snap;
  if (!snap.running) return null;
  return { ...snap, played: snap.played.map((p) => (p ? localIso(new Date(p)) : null)) };
}

