import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { applyMusicSnapshot, parseMusicSnap } from './mac-music.ts';

const snap = (count: number[], played: (string | null)[]) => parseMusicSnap({
  now: null, id: ['A', 'B'], name: ['Song A', 'Song B'], artist: ['X', 'Y'], album: ['', ''], genre: ['Pop', 'Rock'], count, played, dur: [200, 180],
});
const plays = () => db.prepare("SELECT title, played_at, play_count FROM music_plays WHERE source = 'mac' ORDER BY title").all() as { title: string; played_at: string; play_count: number }[];

test('parseMusicSnap rejects malformed input and cleans values', () => {
  assert.throws(() => parseMusicSnap({ id: ['a'], name: [] }), /name/);
  assert.throws(() => parseMusicSnap({ id: [''], name: [''], artist: [''], album: [''], genre: [''], count: [1], played: [null], dur: [1] }), /empty/);
  const s = parseMusicSnap({ id: ['a'], name: ['n'], artist: ['x'], album: ['y'], genre: ['g'], count: [-5], played: ['2026-12-10 10:00'], dur: ['x'] });
  assert.deepEqual([s.count[0], s.played[0], s.dur[0]], [0, null, 0]);
});

test('applyMusicSnapshot: first snapshot is a baseline, increases become plays, a repeat adds nothing', () => {
  const r0 = applyMusicSnapshot(snap([3, 1], ['2026-12-01T10:00:00', null]), '2026-12-10T12:00:00');
  assert.equal(r0.added, 0); // baseline: history before it is unknown
  const r1 = applyMusicSnapshot(snap([5, 1], ['2026-12-10T11:30:00', null]), '2026-12-10T12:00:00');
  assert.equal(r1.added, 2);
  const r2 = applyMusicSnapshot(snap([5, 1], ['2026-12-10T11:30:00', null]), '2026-12-10T12:05:00');
  assert.equal(r2.added, 0);
  // Partial snapshot (only B changed, no last-played date) → counted at "now".
  const r3 = parseMusicSnap({ id: ['B'], name: ['Song B'], artist: ['Y'], album: [''], genre: ['Rock'], count: [2], played: [null], dur: [180] });
  assert.equal(applyMusicSnapshot(r3, '2026-12-10T12:10:00').added, 1);
  assert.deepEqual(plays().map((p) => [p.title, p.played_at, p.play_count]), [['Song A', '2026-12-10T11:30:00', 2], ['Song B', '2026-12-10T12:10:00', 1]]);
});

test('applyMusicSnapshot: the Mac’s first sync in chunks — unknown tracks are a baseline, known ones still count', () => {
  const big = (ids: string[], counts: number[], baseline: boolean) => parseMusicSnap({ baseline, id: ids, name: ids, artist: ids.map(() => 'Z'), album: ids.map(() => ''), genre: ids.map(() => ''), count: counts, played: ids.map(() => '2026-12-09T20:00:00'), dur: ids.map(() => 100) });
  // A (known, 5 → 6 plays) and a new track C with a long history, in the second chunk of a baseline sync.
  assert.equal(applyMusicSnapshot(big(['A'], [6], true), '2026-12-10T13:00:00').added, 1);
  assert.equal(applyMusicSnapshot(big(['C'], [80], true), '2026-12-10T13:00:00').added, 0, 'no history dumped as new plays');
  assert.equal(applyMusicSnapshot(big(['C'], [81], false), '2026-12-10T13:05:00').added, 1);
});
