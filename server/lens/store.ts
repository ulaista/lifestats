// Saved lenses: spec + where it's pinned (morning/evening digest, weekly review). L#id in the chat.
import { db } from '../db.ts';
import { nowLocal } from '../plan/store.ts';
import { validateSpec, runLens, type LensSpec, type LensResult } from './engine.ts';

db.exec(`CREATE TABLE IF NOT EXISTS lenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  spec TEXT NOT NULL,          -- LensSpec JSON (validated)
  pins TEXT NOT NULL DEFAULT '', -- comma list: morning,evening,weekly
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);

export const PINS = ['morning', 'evening', 'weekly'] as const;
export type Pin = (typeof PINS)[number];
export interface Lens { id: number; title: string; spec: LensSpec; pins: Pin[]; created_at: string; updated_at: string }
const MAX_LENSES = 50;

type Row = { id: number; title: string; spec: string; pins: string; created_at: string; updated_at: string };
const parse = (r: Row): Lens => ({ ...r, spec: validateSpec(JSON.parse(r.spec)), pins: r.pins.split(',').filter((p): p is Pin => (PINS as readonly string[]).includes(p)) });

export function listLenses(): Lens[] {
  return (db.prepare('SELECT * FROM lenses ORDER BY id').all() as Row[]).flatMap((r) => { try { return [parse(r)]; } catch { return []; } });
}
export function getLens(id: number): Lens {
  const r = db.prepare('SELECT * FROM lenses WHERE id = ?').get(id) as Row | undefined;
  if (!r) throw new Error(`Линзы L#${id} нет`);
  return parse(r);
}
export function addLens(spec: LensSpec): Lens {
  const n = (db.prepare('SELECT COUNT(*) n FROM lenses').get() as { n: number }).n;
  if (n >= MAX_LENSES) throw new Error(`Линз уже ${MAX_LENSES} — удали ненужные`);
  const now = nowLocal();
  const r = db.prepare('INSERT INTO lenses (title, spec, pins, created_at, updated_at) VALUES (?,?,?,?,?) RETURNING id').get(spec.title, JSON.stringify(spec), '', now, now) as { id: number };
  return getLens(Number(r.id));
}
export function updateLens(id: number, f: { title?: string; spec?: LensSpec; pins?: Pin[] }): Lens {
  const cur = getLens(id);
  const spec = f.spec ? validateSpec({ ...f.spec, title: f.title ?? f.spec.title }) : f.title ? { ...cur.spec, title: f.title.slice(0, 80) } : cur.spec;
  const pins = f.pins ? [...new Set(f.pins.filter((p) => (PINS as readonly string[]).includes(p)))] : cur.pins;
  db.prepare('UPDATE lenses SET title = ?, spec = ?, pins = ?, updated_at = ? WHERE id = ?').run(spec.title, JSON.stringify(spec), pins.join(','), nowLocal(), id);
  return getLens(id);
}
export function deleteLens(id: number): Lens {
  const l = getLens(id);
  db.prepare('DELETE FROM lenses WHERE id = ?').run(id);
  return l;
}
export const pinnedLenses = (pin: Pin) => listLenses().filter((l) => l.pins.includes(pin)).slice(0, 5);
const PIN_WORD: Record<Pin, string> = { morning: 'утро', evening: 'вечер', weekly: 'неделя' };
export const lensLine = (l: Lens) => `L#${l.id} «${l.title}»${l.pins.length ? ` [в сводке: ${l.pins.map((p) => PIN_WORD[p]).join(', ')}]` : ''}`;
export function run(l: Lens): LensResult { return runLens(l.spec); }
