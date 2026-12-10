// Signals: "tell me if sleep is under 6 h three days in a row". Checked by code once an hour (no AI),
// fired once when the condition starts holding and re-armed after it breaks; silent at night; a day with
// no data never fires (a broken feed must not look like "you didn't sleep").
import { db } from '../db.ts';
import { nowLocal } from '../plan/store.ts';
import { BY_ID, SERIES, SPEND_CATEGORIES, shift } from './catalog.ts';
import { OPS, fmt } from './engine.ts';
import { quiet } from '../plan/notify.ts';

db.exec(`CREATE TABLE IF NOT EXISTS lens_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  rule TEXT NOT NULL,            -- {series, op, value, days, category?}
  enabled INTEGER NOT NULL DEFAULT 1,
  fired INTEGER NOT NULL DEFAULT 0, -- 1 while the condition keeps holding after a message
  last_fired TEXT,
  created_at TEXT NOT NULL
)`);

export interface Rule { series: string; op: (typeof OPS)[number]; value: number; days: number; category?: string }
export interface Signal { id: number; title: string; rule: Rule; enabled: boolean; fired: boolean; last_fired: string | null }
const MAX_SIGNALS = 20;

export function validateRule(raw: Record<string, unknown>): Rule {
  const series = String(raw.series ?? '');
  if (!BY_ID.has(series)) throw new Error(`series: одно из ${SERIES.map((s) => s.id).join(', ')}`);
  const op = String(raw.op ?? '');
  if (!(OPS as readonly string[]).includes(op)) throw new Error(`op: одно из ${OPS.join(' ')}`);
  const value = Number(raw.value);
  if (!Number.isFinite(value) || Math.abs(value) > 1e9) throw new Error('value: число');
  const days = Math.round(Number(raw.days ?? 1));
  if (!(days >= 1 && days <= 14)) throw new Error('days: от 1 до 14');
  const category = raw.category ? String(raw.category) : undefined;
  if (category && (series !== 'spend' || !SPEND_CATEGORIES.includes(category))) throw new Error('category — категория трат, только для spend');
  return { series, op: op as Rule['op'], value, days, ...(category ? { category } : {}) };
}

type Row = { id: number; title: string; rule: string; enabled: number; fired: number; last_fired: string | null };
const parse = (r: Row): Signal => ({ id: r.id, title: r.title, rule: validateRule(JSON.parse(r.rule)), enabled: !!r.enabled, fired: !!r.fired, last_fired: r.last_fired });
export const listSignals = () => (db.prepare('SELECT * FROM lens_signals ORDER BY id').all() as Row[]).flatMap((r) => { try { return [parse(r)]; } catch { return []; } });
export function getSignal(id: number): Signal {
  const r = db.prepare('SELECT * FROM lens_signals WHERE id = ?').get(id) as Row | undefined;
  if (!r) throw new Error(`Сигнала G#${id} нет`);
  return parse(r);
}
export function addSignal(title: string, raw: Record<string, unknown>): Signal {
  if ((db.prepare('SELECT COUNT(*) n FROM lens_signals').get() as { n: number }).n >= MAX_SIGNALS) throw new Error(`Сигналов уже ${MAX_SIGNALS}`);
  const rule = validateRule(raw);
  const t = String(title || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80) || describe(rule);
  const r = db.prepare('INSERT INTO lens_signals (title, rule, created_at) VALUES (?,?,?) RETURNING id').get(t, JSON.stringify(rule), nowLocal()) as { id: number };
  return getSignal(Number(r.id));
}
export function setSignalEnabled(id: number, on: boolean): Signal { getSignal(id); db.prepare('UPDATE lens_signals SET enabled = ?, fired = 0 WHERE id = ?').run(on ? 1 : 0, id); return getSignal(id); }
export function deleteSignal(id: number): Signal { const s = getSignal(id); db.prepare('DELETE FROM lens_signals WHERE id = ?').run(id); return s; }

export function markFired(id: number, now = nowLocal()) { db.prepare('UPDATE lens_signals SET fired = 1, last_fired = ? WHERE id = ?').run(now, id); }

export function describe(r: Rule): string {
  const s = BY_ID.get(r.series)!;
  if (s.unit === 'flag') return `${s.label}: ${holds(1, r.op, r.value) ? 'да' : 'нет'}${r.days > 1 ? ` ${r.days} дн подряд` : ''}`;
  return `${s.label}${r.category ? ` (${r.category})` : ''} ${r.op} ${fmt(r.value, s.unit, 'avg')}${r.days > 1 ? ` ${r.days} дн подряд` : ''}`;
}
export const signalLine = (g: Signal) => `G#${g.id} «${g.title}» — ${describe(g.rule)}${g.enabled ? '' : ' (на паузе)'}`;

const holds = (x: number, op: string, v: number) => (op === '>' ? x > v : op === '>=' ? x >= v : op === '<' ? x < v : op === '<=' ? x <= v : x === v);

/** Values of the last `days` complete days, or null if any is missing. */
export function windowValues(r: Rule, today: string): { days: string[]; values: number[] } | null {
  const s = BY_ID.get(r.series)!;
  const end = s.today ? today : shift(today, -1), start = shift(end, -(r.days - 1));
  const m = s.rows(start, end, { category: r.category });
  const days: string[] = [], values: number[] = [];
  for (let d = start; d <= end; d = shift(d, 1)) {
    const v = m.get(d) ?? (s.zero ? 0 : undefined);
    if (v === undefined) return null;
    days.push(d); values.push(v);
  }
  return { days, values };
}

/** Hourly check: the messages to send now. Call markFired(id) after a message really went out. */
export function checkSignals(now = nowLocal()): { id: number; text: string }[] {
  if (quiet(now)) return [];
  const out: { id: number; text: string }[] = [];
  for (const g of listSignals().filter((x) => x.enabled)) {
    const w = windowValues(g.rule, now.slice(0, 10));
    if (!w) continue; // missing data: neither fire nor re-arm
    const ok = w.values.every((v) => holds(v, g.rule.op, g.rule.value));
    if (!ok) { if (g.fired) db.prepare('UPDATE lens_signals SET fired = 0 WHERE id = ?').run(g.id); continue; }
    if (g.fired) continue;
    const s = BY_ID.get(g.rule.series)!;
    out.push({ id: g.id, text: `🔔 ${g.title}\n${w.days.map((d, i) => `${d.slice(8, 10)}.${d.slice(5, 7)}: ${fmt(w.values[i], s.unit, 'avg')}`).join(' · ')}\nУсловие: ${describe(g.rule)} · G#${g.id}` });
  }
  return out;
}
