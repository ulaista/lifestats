// Goals: "sleep 7 h on average this week", "cafés under 10 000 a month". Progress is computed by code for the
// current week/month and shown in the morning digest and the weekly review.
import { db } from '../db.ts';
import { nowLocal } from '../plan/store.ts';
import { BY_ID, SPEND_CATEGORIES, shift } from './catalog.ts';
import { fmt, values } from './engine.ts';

db.exec(`CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  rule TEXT NOT NULL,            -- {series, agg: avg|sum, op: '>='|'<=', target, period: week|month, category?}
  created_at TEXT NOT NULL
)`);

export interface GoalRule { series: string; agg: 'avg' | 'sum'; op: '>=' | '<='; target: number; period: 'week' | 'month'; category?: string }
export interface Goal { id: number; title: string; rule: GoalRule }
const MAX = 20;

export function validateGoal(raw: Record<string, unknown>): GoalRule {
  const series = String(raw.series ?? '');
  const s = BY_ID.get(series);
  if (!s || s.unit === 'flag') throw new Error('series: ряд из каталога (не признак 0/1)');
  const op = raw.op === '<=' ? '<=' : raw.op === '>=' ? '>=' : null;
  if (!op) throw new Error("op: '>=' (не меньше) или '<=' (не больше)");
  const target = Number(raw.target);
  if (!Number.isFinite(target) || target < 0 || target > 1e9) throw new Error('target: число');
  const agg = raw.agg === 'sum' ? 'sum' : raw.agg === 'avg' || raw.agg === undefined ? (s.unit === 'money' ? 'sum' : 'avg') : null;
  if (!agg) throw new Error("agg: 'avg' или 'sum'");
  const period = raw.period === 'month' ? 'month' : 'week';
  const category = raw.category ? String(raw.category) : undefined;
  if (category && (series !== 'spend' || !SPEND_CATEGORIES.includes(category))) throw new Error('category — категория трат, только для spend');
  return { series, agg, op, target, period, ...(category ? { category } : {}) };
}

type Row = { id: number; title: string; rule: string };
export const listGoals = (): Goal[] => (db.prepare('SELECT * FROM goals ORDER BY id').all() as Row[]).flatMap((r) => { try { return [{ id: r.id, title: r.title, rule: validateGoal(JSON.parse(r.rule)) }]; } catch { return []; } });
export function addGoal(title: string, raw: Record<string, unknown>): Goal {
  if ((db.prepare('SELECT COUNT(*) n FROM goals').get() as { n: number }).n >= MAX) throw new Error(`Целей уже ${MAX}`);
  const rule = validateGoal(raw);
  const t = String(title || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80) || describeGoal(rule);
  const r = db.prepare('INSERT INTO goals (title, rule, created_at) VALUES (?,?,?) RETURNING id').get(t, JSON.stringify(rule), nowLocal()) as { id: number };
  return listGoals().find((g) => g.id === Number(r.id))!;
}
export function deleteGoal(id: number): Goal {
  const g = listGoals().find((x) => x.id === id);
  if (!g) throw new Error(`Цели C#${id} нет`);
  db.prepare('DELETE FROM goals WHERE id = ?').run(id);
  return g;
}

export function describeGoal(r: GoalRule): string {
  const s = BY_ID.get(r.series)!;
  return `${s.label}${r.category ? ` (${r.category})` : ''} ${r.agg === 'avg' ? 'в среднем за день' : `за ${r.period === 'week' ? 'неделю' : 'месяц'}`} ${r.op === '>=' ? 'не меньше' : 'не больше'} ${fmt(r.target, s.unit, r.agg)}`;
}
export const goalLine = (g: Goal) => `C#${g.id} «${g.title}» — ${describeGoal(g.rule)}`;

/** Progress in the current week (Mon–Sun) or month up to today. */
export function goalProgress(g: Goal, today: string): { line: string; ok: boolean | null } {
  const s = BY_ID.get(g.rule.series)!;
  const dow = (new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7;
  const from = g.rule.period === 'week' ? shift(today, -dow) : today.slice(0, 8) + '01';
  const to = s.today ? today : shift(today, -1); // complete days only (sleep: last night counts)
  const xs = to < from ? [] : [...values(s, from, to, { category: g.rule.category }).values()];
  if (!xs.length) return { line: `${g.title}: пока нет полных дней`, ok: null };
  const v = g.rule.agg === 'sum' ? xs.reduce((a, b) => a + b, 0) : xs.reduce((a, b) => a + b, 0) / xs.length;
  const ok = g.rule.op === '>=' ? v >= g.rule.target : v <= g.rule.target;
  const left = g.rule.agg === 'sum' && g.rule.op === '<=' && ok ? ` · осталось ${fmt(g.rule.target - v, s.unit, 'sum')}` : '';
  return { line: `${ok ? '✅' : '⚠️'} ${g.title}: ${fmt(v, s.unit, g.rule.agg)} из ${fmt(g.rule.target, s.unit, g.rule.agg)}${left}`, ok };
}
export const goalsProgress = (today: string) => listGoals().map((g) => goalProgress(g, today).line);
