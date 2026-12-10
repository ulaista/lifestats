import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { findAnomalies, nextAnomaly } from './anomaly.ts';
import { weekFacts, weeklyDue } from './weekly.ts';
import { shift } from '../lens/catalog.ts';

const TODAY = '2026-12-13'; // Sunday
const night = (d: string, h: number) => db.prepare('INSERT OR REPLACE INTO sleep_nights (night, source, asleep_min) VALUES (?, ?, ?)').run(d, 't', h * 60);

test('anomaly: a short night against the own norm; nothing without today’s data; once a week', () => {
  for (let i = 1; i <= 20; i++) night(shift(TODAY, -i), 7 + (i % 3) * 0.25);
  assert.deepEqual(findAnomalies(TODAY), [], 'no data for last night → nothing');
  night(TODAY, 4.5);
  const [a] = findAnomalies(TODAY);
  assert.equal(a.key, 'sleep_low');
  assert.match(a.text, /4,5 ч/);
  assert.equal(nextAnomaly(TODAY)?.key, 'sleep_low');
  assert.equal(nextAnomaly(shift(TODAY, 3)), null, 'not repeated within a week');
});

test('weekly: facts compare with the previous week; due only on Sunday evening, once', () => {
  const f = weekFacts(TODAY);
  assert.ok(f.some((x) => /^Сон в среднем: .* \(прошлая неделя: .*\)$/.test(x)), f.join('\n'));
  assert.equal(weeklyDue('2026-12-12T20:00'), false, 'Saturday');
  assert.equal(weeklyDue('2026-12-13T18:00'), false, 'too early');
  assert.equal(weeklyDue('2026-12-13T19:05'), true);
  assert.equal(weeklyDue('2026-12-13T19:06'), false, 'once');
});
