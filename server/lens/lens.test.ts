import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { validateSpec, runLens, fmt } from './engine.ts';
import { addLens, updateLens, listLenses, deleteLens, pinnedLenses } from './store.ts';
import * as P from '../plan/store.ts';
import * as M from '../plan/money.ts';
import { shift } from './catalog.ts';

const TODAY = '2026-12-10'; // Thursday

test('validateSpec: only catalog ids, bounded numbers, no stray fields', () => {
  assert.throws(() => validateSpec({ metric: 'steps; DROP TABLE kv' }), /metric/);
  assert.throws(() => validateSpec({ metric: 'steps', group: 'hour' }), /group/);
  assert.throws(() => validateSpec({ metric: 'steps', period_days: 5000 }), /period_days/);
  assert.throws(() => validateSpec({ metric: 'steps', category: 'Кафе и рестораны' }), /category/);
  assert.throws(() => validateSpec({ metric: 'spend', category: "x' OR 1=1" }), /category/);
  assert.throws(() => validateSpec({ metric: 'steps', split: { series: 'sql', op: '>', value: 1 } }), /split.series/);
  const s = validateSpec({ metric: 'spend', title: '<b>Кафе</b>\n', category: 'Кафе и рестораны', extra: 'ignored', split: { series: 'weekend', op: '=', value: 1, lag: 5 } });
  assert.deepEqual(s, { title: 'b Кафе /b', metric: 'spend', agg: 'avg', category: 'Кафе и рестораны', period_days: 90, group: 'none', split: { series: 'weekend', op: '=', value: 1, lag: 0 } });
});

test('runLens: evening events vs the next night’s sleep (lag 1)', () => {
  // 10 nights: after an evening event the night is 6 h, otherwise 8 h. Night key = the morning.
  for (let i = 1; i <= 10; i++) {
    const day = shift(TODAY, -i - 1), night = shift(day, 1), late = i % 2 === 0;
    if (late) P.addItem({ kind: 'event', title: 'Созвон', at: `${day}T20:00` });
    else P.addItem({ kind: 'event', title: 'Обед', at: `${day}T13:00` });
    db.prepare('INSERT INTO sleep_nights (night, source, asleep_min) VALUES (?, ?, ?)').run(night, 'test', late ? 360 : 480);
  }
  const r = runLens(validateSpec({ title: 'Встречи и сон', metric: 'sleep_hours', period_days: 30, split: { series: 'evening_event', op: '=', value: 1, lag: 1 } }), TODAY);
  assert.equal(r.rows[0].value, 6);
  assert.equal(r.rows[1].value, 8);
  assert.equal(r.rows[0].n, 5);
  assert.ok(r.enough);
  assert.match(r.text, /6 ч \(5 дн\)/);
  assert.match(r.text, /Разница: на 2 ч \(25%\) меньше/);
});

test('runLens: spending by weekday is zero-filled after tracking began; days counts positives', () => {
  M.addExpense({ amount: 500, category: 'Кафе и рестораны', date: '2026-12-05' }); // Saturday
  M.addExpense({ amount: 300, category: 'Кафе и рестораны', date: '2026-12-06' }); // Sunday
  M.addExpense({ amount: 1000, category: 'Продукты', date: '2026-12-08' });
  const cafe = runLens(validateSpec({ metric: 'spend', category: 'Кафе и рестораны', period_days: 7, split: { series: 'weekend', op: '=', value: 1 } }), TODAY);
  // Complete days only (today is still going): Dec 5–9; Dec 3–4 are before tracking began.
  assert.deepEqual(cafe.rows.map((x) => [x.value, x.n]), [[400, 2], [0, 3]]);
  // Selecting weekdays with op/value: the rows still say whether it was a weekend.
  const wd = runLens(validateSpec({ metric: 'spend', category: 'Кафе и рестораны', period_days: 7, split: { series: 'weekend', op: '=', value: 0 } }), TODAY);
  assert.deepEqual(wd.rows.map((x) => [x.label, x.value]), [['Нет: выходной (сб/вс)', 0], ['Да', 400]]);
  const days = runLens(validateSpec({ metric: 'spend', agg: 'days', period_days: 7 }), TODAY);
  assert.equal(days.rows[0].value, 3);
});

test('fmt: clock wraps after midnight, money uses the currency', () => {
  assert.equal(fmt(24.5, 'clock', 'avg'), '00:30');
  assert.equal(fmt(23.75, 'clock', 'avg'), '23:45');
  assert.match(fmt(1500, 'money', 'sum'), /1\s500 ₽/);
});

test('lens store: add, pin, update the calculation, delete', () => {
  const l = addLens(validateSpec({ metric: 'steps', title: 'Шаги по дням недели', group: 'dow' }));
  updateLens(l.id, { pins: ['morning', 'bogus' as never] });
  assert.deepEqual(pinnedLenses('morning').map((x) => x.id), [l.id]);
  const u = updateLens(l.id, { spec: validateSpec({ ...l.spec, period_days: 30 }) });
  assert.equal(u.spec.period_days, 30);
  assert.equal(u.title, 'Шаги по дням недели');
  deleteLens(l.id);
  assert.equal(listLenses().length, 0);
});
