import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importReads, readsPage, readsMark, readsDone, readsEnabled } from './reads.ts';

const index = JSON.stringify({ sections: [{ key: 'ig01', name: 'AI', grp: 'Instagram', subs: [{ r: 'ig01', name: 'AI', count: 1 }] }], videos: [{ n: 2, r: 'i002', sub: 'ig01', t: 'x' }] });
const page = JSON.stringify({ ig01: '# AI', i002: '# x' });

test('import validates everything before writing anything', () => {
  assert.throws(() => importReads({ ig01: page }), /index/);
  assert.throws(() => importReads({ index, '../etc': page }), /bad page key/);
  assert.throws(() => importReads({ index, ig01: '{nope' }), /not JSON/);
  assert.throws(() => importReads({ index, ig01: JSON.stringify({ ig01: 5 }) }), /route: markdown/);
  assert.throws(() => importReads({ index: '{"sections":[]}' }), /videos/);
  assert.equal(readsPage('index'), null);
  assert.equal(readsEnabled(), false);
});

test('import stores pages, serves only known keys and drops stale pages', () => {
  assert.deepEqual(importReads({ index, ig01: page, ig02: page }), { saved: 3, removed: 0 });
  assert.equal(readsEnabled(), true);
  assert.deepEqual(JSON.parse(readsPage('ig01')!), JSON.parse(page));
  assert.equal(readsPage('ig09'), null);
  assert.equal(readsPage("index' OR 1=1"), null);
  assert.deepEqual(importReads({ index, ig01: page }), { saved: 2, removed: 1 });
  assert.equal(readsPage('ig02'), null);
});

test('read marks: set, repeat, clear; only entry routes', () => {
  assert.deepEqual(readsMark('i002', true), ['i002']);
  assert.deepEqual(readsMark('i002', true), ['i002']);
  assert.deepEqual(readsMark('v010', true).sort(), ['i002', 'v010']);
  assert.deepEqual(readsMark('i002', false), ['v010']);
  assert.throws(() => readsMark('index', true), /bad entry/);
  assert.throws(() => readsMark('<b>', true), /bad entry/);
  importReads({ index, ig01: page }); // re-import keeps marks
  assert.deepEqual(readsDone(), ['v010']);
});
