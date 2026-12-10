// Lenses: a validated spec → numbers. The spec comes from the assistant (tool arguments), so everything in
// it is checked against the catalog; values reach SQL only as bound parameters inside catalog.ts.
import { BY_ID, SERIES, SPEND_CATEGORIES, firstDate, shift, type Series, type Unit } from './catalog.ts';
import { money, mainCurrency } from '../plan/money.ts';
import { todayLocal } from '../plan/store.ts';

export const AGGS = ['avg', 'sum', 'min', 'max', 'days'] as const;
export const GROUPS = ['none', 'day', 'week', 'month', 'dow'] as const;
export const OPS = ['>', '>=', '<', '<=', '='] as const;
export interface LensSpec {
  title: string; metric: string; agg: (typeof AGGS)[number]; category?: string; period_days: number;
  group: (typeof GROUPS)[number];
  split?: { series: string; op: (typeof OPS)[number]; value: number; lag: 0 | 1 };
}

/** Throws a readable error (it goes back to the model, which may retry once). */
export function validateSpec(raw: unknown): LensSpec {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const oneOf = <T extends string>(v: unknown, list: readonly T[], name: string, dflt?: T): T => {
    if ((v === undefined || v === null || v === '') && dflt !== undefined) return dflt;
    if (typeof v !== 'string' || !list.includes(v as T)) throw new Error(`${name}: одно из ${list.join(', ')}`);
    return v as T;
  };
  const ids = SERIES.map((s) => s.id);
  const metric = oneOf(r.metric, ids, 'metric');
  const title = String(r.title ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80) || BY_ID.get(metric)!.label;
  // Money over a period → total; compared or grouped money → per-day average (sums over unequal day counts mislead).
  const agg = oneOf(r.agg, AGGS, 'agg', BY_ID.get(metric)!.unit === 'money' && !r.split && (!r.group || r.group === 'none') ? 'sum' : 'avg');
  const category = r.category ? oneOf(r.category, SPEND_CATEGORIES, 'category') : undefined;
  if (category && metric !== 'spend') throw new Error('category — только для metric=spend');
  const period = Math.round(Number(r.period_days ?? 90));
  if (!Number.isFinite(period) || period < 7 || period > 730) throw new Error('period_days: от 7 до 730');
  let group = oneOf(r.group, GROUPS, 'group', 'none');
  if (group === 'day' && period > 31) group = 'week'; // a bar per day only for short periods
  if (group === 'week' && period > 140) group = 'month'; // ≤ 20 rows
  let split: LensSpec['split'];
  if (r.split && typeof r.split === 'object') {
    const s = r.split as Record<string, unknown>;
    const value = Number(s.value ?? 0);
    if (!Number.isFinite(value) || Math.abs(value) > 1e9) throw new Error('split.value: число');
    split = { series: oneOf(s.series, ids, 'split.series'), op: oneOf(s.op, OPS, 'split.op', '>'), value, lag: Number(s.lag) === 1 ? 1 : 0 };
    if (split.series === metric && split.lag === 0) throw new Error('split.series не может совпадать с metric');
    group = 'none';
  }
  return { title, metric, agg, ...(category ? { category } : {}), period_days: period, group, ...(split ? { split } : {}) };
}

export interface LensRow { label: string; value: number | null; n: number }
export interface LensResult { title: string; from: string; to: string; unit: Unit; rows: LensRow[]; text: string; facts: string; enough: boolean }

const DOW = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const MIN_N = 3, MAX_ROWS = 31; // a lens stays readable and fits a Telegram message with the digest

export function values(s: Series, from: string, to: string, opt: { category?: string }): Map<string, number> {
  const m = s.rows(from, to, opt);
  if (!s.zero) return m;
  const start = [from, firstDate(s.id) ?? from].sort()[1];
  for (let d = start; d <= to; d = shift(d, 1)) if (!m.has(d)) m.set(d, 0);
  return m;
}

function agg(kind: LensSpec['agg'], xs: number[]): number | null {
  if (!xs.length) return null;
  switch (kind) {
    case 'sum': return xs.reduce((a, b) => a + b, 0);
    case 'min': return Math.min(...xs);
    case 'max': return Math.max(...xs);
    case 'days': return xs.filter((x) => x > 0).length;
    default: return xs.reduce((a, b) => a + b, 0) / xs.length;
  }
}

const nf = (n: number, d = 0) => n.toLocaleString('ru-RU', { maximumFractionDigits: d, minimumFractionDigits: 0 });
export function fmt(v: number | null, unit: Unit, kind: LensSpec['agg'], cur = 'RUB'): string {
  if (v === null) return 'нет данных';
  if (kind === 'days') return `${nf(v)} дн`;
  switch (unit) {
    case 'h': return `${nf(v, 1)} ч`;
    case 'clock': { const m = Math.round(((v % 24) + 24) % 24 * 60); return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }
    case 'min': return v >= 120 ? `${nf(v / 60, 1)} ч` : `${nf(v)} мин`;
    case 'steps': return nf(v);
    case 'kcal': return `${nf(v)} ккал`;
    case 'km': return `${nf(v, 1)} км`;
    case 'bpm': return `${nf(v)} уд/мин`;
    case 'ms': return `${nf(v)} мс`;
    case 'money': return money(Math.round(v), cur);
    case 'flag': return kind === 'avg' ? `${nf(v * 100)}% дней` : nf(v);
    default: return nf(v, kind === 'avg' ? 1 : 0);
  }
}

function weekKey(d: string): string { const day = new Date(d + 'T12:00:00Z').getUTCDay(); return shift(d, -((day + 6) % 7)); }
const dm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
const cmp = (a: number, op: string, b: number) => (op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : op === '<=' ? a <= b : a === b);

export function runLens(spec: LensSpec, today = todayLocal()): LensResult {
  const s = BY_ID.get(spec.metric)!;
  // Only complete days: today's steps/spending aren't final yet (sleep is: last night ended this morning).
  const to = s.today ? today : shift(today, -1), from = shift(to, -(spec.period_days - 1));
  const m = values(s, from, to, { category: spec.category });
  const cur = spec.metric === 'spend' ? mainCurrency(from, to) : 'RUB';
  let rows: LensRow[] = [];
  if (spec.split) {
    const c = BY_ID.get(spec.split.series)!;
    const cond = values(c, shift(from, -spec.split.lag), to, {});
    const yes: number[] = [], no: number[] = [];
    for (const [d, v] of m) {
      const x = cond.get(shift(d, -spec.split.lag));
      if (x === undefined) continue;
      (cmp(x, spec.split.op, spec.split.value) ? yes : no).push(v);
    }
    const what = c.unit === 'flag' ? c.label.toLowerCase() : `${c.label.toLowerCase()} ${spec.split.op} ${fmt(spec.split.value, c.unit, 'avg')}`;
    const when = spec.split.lag ? ' накануне' : '';
    // For a 0/1 flag the rows say whether the flag was on, whatever op/value selected it.
    const flagOn = c.unit === 'flag' ? (cmp(1, spec.split.op, spec.split.value) && !cmp(0, spec.split.op, spec.split.value) ? true : cmp(0, spec.split.op, spec.split.value) && !cmp(1, spec.split.op, spec.split.value) ? false : null) : null;
    const flagName = `${c.label.toLowerCase()}${when}`;
    rows = flagOn === true ? [{ label: `Да: ${flagName}`, value: agg(spec.agg, yes), n: yes.length }, { label: 'Нет', value: agg(spec.agg, no), n: no.length }]
      : flagOn === false ? [{ label: `Нет: ${flagName}`, value: agg(spec.agg, yes), n: yes.length }, { label: 'Да', value: agg(spec.agg, no), n: no.length }]
      : [{ label: `Когда: ${what}${when}`, value: agg(spec.agg, yes), n: yes.length }, { label: 'Иначе', value: agg(spec.agg, no), n: no.length }];
  } else if (spec.group === 'none') {
    rows = [{ label: `за ${spec.period_days} дн`, value: agg(spec.agg, [...m.values()]), n: m.size }];
  } else {
    const buckets = new Map<string, number[]>();
    const order = spec.group === 'dow' ? [1, 2, 3, 4, 5, 6, 0].map((i) => DOW[i]) : [];
    for (const k of order) buckets.set(k, []);
    for (const [d, v] of [...m].sort()) {
      const k = spec.group === 'dow' ? DOW[new Date(d + 'T12:00:00Z').getUTCDay()] : spec.group === 'week' ? `нед. с ${dm(weekKey(d))}` : spec.group === 'month' ? d.slice(0, 7) : dm(d);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k)!.push(v);
    }
    rows = [...buckets].map(([label, xs]) => ({ label, value: agg(spec.agg, xs), n: xs.length })).slice(-MAX_ROWS); // the latest ones
  }
  const enough = rows.some((r) => r.n >= MIN_N) && (!spec.split || rows.every((r) => r.n >= MIN_N));
  const max = Math.max(...rows.map((r) => Math.abs(r.value ?? 0)), 0);
  const bar = (v: number | null) => (v === null || !max || rows.length < 2 || s.unit === 'clock' ? '' : '▇'.repeat(Math.max(1, Math.round((Math.abs(v) / max) * 8))) + ' ');
  const aggWord = { avg: 'в среднем', sum: 'всего', min: 'минимум', max: 'максимум', days: 'дней' }[spec.agg];
  const lines = rows.map((r) => `${r.label}: ${bar(r.value)}${fmt(r.value, s.unit, spec.agg, cur)}${spec.group !== 'day' ? ` (${r.n} дн${r.n < MIN_N ? ', мало данных' : ''})` : ''}`);
  const head = `📊 ${spec.title}\n${s.label}${spec.category ? ` · ${spec.category}` : ''}, ${aggWord} · ${dm(from)}–${dm(to)}`;
  // The comparison is stated by code (not the model): difference and share, only with enough days on both sides.
  let diff = '';
  if (spec.split && enough && rows[0].value !== null && rows[1].value !== null) {
    const d = rows[0].value - rows[1].value, base = Math.abs(rows[1].value);
    const pct = base && s.unit !== 'clock' ? Math.round((Math.abs(d) / base) * 100) : null;
    const word = s.unit === 'clock' ? (d > 0 ? 'позже' : 'раньше') : d > 0 ? 'больше' : 'меньше';
    const abs = s.unit === 'clock' ? fmt(Math.abs(d), 'h', 'avg') : fmt(Math.abs(d), s.unit, spec.agg, cur);
    diff = Math.abs(d) < 1e-9 ? 'Разницы нет.' : `Разница: на ${abs}${pct !== null ? ` (${pct}%)` : ''} ${word}, чем в остальные дни.`;
  }
  const text = [head, ...lines.map((l) => '• ' + l), diff, enough ? '' : '\nДанных пока мало для вывода.'].filter(Boolean).join('\n').trim();
  return { title: spec.title, from, to, unit: s.unit, rows, text, facts: lines.join('\n'), enough };
}

/** Compact catalog for the tool description (ids only — the labels live in the code). */
export const CATALOG_HINT = SERIES.map((s) => `${s.id} (${s.label}${s.unit === 'flag' ? ', 0/1' : ''})`).join('; ');
