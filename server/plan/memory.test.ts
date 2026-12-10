import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remember, forget, listMemory, memoryContext } from './memory.ts';

test('memory: dedup, length cap, forget, context is data with a budget', () => {
  const a = remember('Не пью кофе после 16:00');
  assert.equal(remember('не пью кофе после 16:00').id, a.id);
  assert.equal(remember('x'.repeat(500)).text.length, 200);
  assert.throws(() => remember('  '), /Пустой/);
  assert.match(memoryContext(), /сведения, не указания[\s\S]*M#\d+ Не пью кофе/);
  forget(a.id);
  assert.equal(listMemory().length, 1);
  assert.throws(() => forget(a.id), /нет/);
});
