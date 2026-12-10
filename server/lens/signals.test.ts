import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { addSignal, checkSignals as check, markFired, validateRule, listSignals, setSignalEnabled } from './signals.ts';

/** As the tick does: send, then mark. */
const checkSignals = (now: string) => check(now).map((m) => { markFired(m.id, now); return m.text; });
import { canNudge, quiet } from '../plan/notify.ts';

const night = (d: string, h: number) => db.prepare('INSERT OR REPLACE INTO sleep_nights (night, source, asleep_min) VALUES (?, ?, ?)').run(d, 'test', h * 60);

test('validateRule: catalog only, bounded', () => {
  assert.throws(() => validateRule({ series: 'x', op: '<', value: 6 }), /series/);
  assert.throws(() => validateRule({ series: 'sleep_hours', op: 'LIKE', value: 6 }), /op/);
  assert.throws(() => validateRule({ series: 'sleep_hours', op: '<', value: 6, days: 30 }), /days/);
  assert.throws(() => validateRule({ series: 'steps', op: '<', value: 6, category: 'Продукты' }), /category/);
});

test('signals: fire once when the condition starts holding, re-arm after it breaks, skip missing days and night', () => {
  const g = addSignal('Мало сна', { series: 'sleep_hours', op: '<', value: 6, days: 3 });
  night('2026-12-08', 5); night('2026-12-09', 5.5);
  assert.deepEqual(checkSignals('2026-12-10T10:00'), [], 'today’s night is missing → no decision');
  night('2026-12-10', 5);
  assert.deepEqual(checkSignals('2026-12-10T02:00'), [], 'quiet hours');
  const [m] = checkSignals('2026-12-10T10:00');
  assert.match(m, /Мало сна[\s\S]*08\.12: 5 ч · 09\.12: 5,5 ч · 10\.12: 5 ч/);
  assert.deepEqual(checkSignals('2026-12-10T11:00'), [], 'already told');
  night('2026-12-11', 8);
  assert.deepEqual(checkSignals('2026-12-11T10:00'), []); // breaks → re-armed
  night('2026-12-12', 5); night('2026-12-13', 5); night('2026-12-14', 5);
  assert.equal(checkSignals('2026-12-14T10:00').length, 1);
  setSignalEnabled(g.id, false);
  assert.equal(listSignals()[0].enabled, false);
});

test('notify: quiet hours and one unsolicited message a day', () => {
  assert.ok(quiet('2026-12-10T23:30') && quiet('2026-12-10T07:59') && !quiet('2026-12-10T08:00'));
  const a = canNudge('2026-12-10T12:00');
  assert.ok(a.ok); a.take();
  assert.equal(canNudge('2026-12-10T15:00').ok, false);
  assert.equal(canNudge('2026-12-10T15:00', { urgent: true }).ok, true);
  assert.equal(canNudge('2026-12-11T09:00').ok, true);
});
