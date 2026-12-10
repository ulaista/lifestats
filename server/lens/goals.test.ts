import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { addGoal, goalProgress, validateGoal, deleteGoal, listGoals } from './goals.ts';
import * as M from '../plan/money.ts';

test('goals: validation and progress for the current week / month', () => {
  assert.throws(() => validateGoal({ series: 'weekend', op: '>=', target: 1 }), /series/);
  assert.throws(() => validateGoal({ series: 'steps', op: '>', target: 1 }), /op/);
  for (const [d, h] of [['2026-12-07', 6], ['2026-12-08', 7], ['2026-12-09', 8]] as const) db.prepare('INSERT OR REPLACE INTO sleep_nights (night, source, asleep_min) VALUES (?,?,?)').run(d, 'g', h * 60);
  const sleep = addGoal('Спать 7 ч', { series: 'sleep_hours', op: '>=', target: 7 });
  assert.equal(goalProgress(sleep, '2026-12-09').line, '✅ Спать 7 ч: 7 ч из 7 ч'); // Mon–Wed of that week
  // Zero-filled series average over every complete day; today (still going) isn't counted.
  db.prepare("INSERT INTO workouts (source, start_ms, activity, start_local, end_local, date, duration_min) VALUES ('t', 1, 'Running', '2026-12-07T08:00', '2026-12-07T09:00', '2026-12-07', 60)").run();
  db.prepare("INSERT INTO workouts (source, start_ms, activity, start_local, end_local, date, duration_min) VALUES ('t', 2, 'Running', '2026-12-10T08:00', '2026-12-10T09:00', '2026-12-10', 60)").run();
  const wk = addGoal('Тренировки 30 мин', { series: 'workout_min', op: '>=', target: 30 });
  assert.equal(goalProgress(wk, '2026-12-10').line, '⚠️ Тренировки 30 мин: 20 мин из 30 мин'); // Mon–Wed: 60/3
  assert.equal(goalProgress(wk, '2026-12-07').line, 'Тренировки 30 мин: пока нет полных дней');
  M.addExpense({ amount: 3000, category: 'Кафе и рестораны', date: '2026-12-02' });
  const cafe = addGoal('Кафе до 10 000', { series: 'spend', category: 'Кафе и рестораны', op: '<=', target: 10000, period: 'month' });
  assert.match(goalProgress(cafe, '2026-12-09').line, /^✅ Кафе до 10 000: 3\s000 ₽ из 10\s000 ₽ · осталось 7\s000 ₽$/);
  deleteGoal(sleep.id);
  assert.deepEqual(listGoals().map((g) => g.id), [wk.id, cafe.id]);
});
