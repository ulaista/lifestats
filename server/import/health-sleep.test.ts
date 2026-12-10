import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { syncHealth } from './health-sleep.ts';

test('syncHealth: pulse is averaged per hour with min/max, steps are summed', () => {
  const r = syncHealth({
    heart: '2026-12-10T10:05:00+03:00|2026-12-10T10:05:00+03:00|60|Apple Watch\n2026-12-10T10:40:00+03:00|2026-12-10T10:40:00+03:00|90|Apple Watch',
    resting: '2026-12-10T00:00:00+03:00|2026-12-10T23:59:00+03:00|55|Apple Watch',
    steps: '2026-12-10T10:00:00+03:00|2026-12-10T10:10:00+03:00|100\n2026-12-10T10:20:00+03:00|2026-12-10T10:30:00+03:00|250',
  });
  assert.equal((r.heart as { samples: number }).samples, 2);
  assert.equal((r.resting as { samples: number }).samples, 1, 'a day-long resting-pulse sample is kept');
  const hr = db.prepare("SELECT kind, sum, min, max, count FROM q_hourly WHERE type LIKE '%HeartRate' AND source = 'Health: Apple Watch'").get() as Record<string, number | string>;
  assert.deepEqual({ ...hr }, { kind: 'disc', sum: 150, min: 60, max: 90, count: 2 });
  const avg = db.prepare("SELECT value FROM q_daily WHERE type LIKE '%HeartRate' AND date = '2026-12-10'").get() as { value: number };
  assert.equal(avg.value, 75);
  const steps = db.prepare("SELECT value FROM q_daily WHERE type LIKE '%StepCount' AND date = '2026-12-10'").get() as { value: number };
  assert.equal(steps.value, 350);
});

test('syncHealth: workouts from the Shortcut', () => {
  const r = syncHealth({ workouts: '2026-12-10T08:00:00+03:00|2026-12-10T08:45:00+03:00|Running|412 kcal|7,2 km|Apple Watch\nbroken line\n2026-12-10T09:00:00+03:00|2026-12-10T08:00:00+03:00|Walking' });
  assert.deepEqual(r.workouts, { workouts: 1 });
  const w = db.prepare('SELECT activity, date, duration_min, energy_kcal, distance_km FROM workouts').get() as Record<string, unknown>;
  assert.deepEqual({ ...w }, { activity: 'Running', date: '2026-12-10', duration_min: 45, energy_kcal: 412, distance_km: 7.2 });
});
