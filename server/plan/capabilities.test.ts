import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.ts';
import { capabilitiesText, quickExamples } from './capabilities.ts';

test('capabilities: examples follow the data that exists; text lists only what is connected', () => {
  assert.deepEqual(quickExamples({ gh: false, agent: false }), ['Что у меня сегодня и завтра?']);
  db.prepare('INSERT INTO sleep_nights (night, source, asleep_min) VALUES (?,?,?)').run('2026-12-10', 't', 400);
  const ex = quickExamples({ gh: true, agent: true });
  assert.ok(ex.includes('Напиши, если я сплю меньше 6 часов три дня подряд') && ex.includes('Клод, что с CI?'));
  assert.ok(ex.length <= 6);
  const t = capabilitiesText({ gh: false, agent: false, assistant: true });
  assert.match(t, /Своя аналитика/);
  assert.doesNotMatch(t, /Claude-агенту|что с CI/);
});
