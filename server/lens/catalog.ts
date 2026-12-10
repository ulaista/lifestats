// Lenses: the whitelist of daily series a lens can use. Each series turns into one value per local day
// (YYYY-MM-DD) from fixed SQL with bound parameters — the model only picks ids from this list, it never
// writes SQL. Sleep is keyed by the morning it ended (a night after day D is D+1): use lag=1 to compare
// a day with the sleep that followed it.
import { db } from '../db.ts';
import { T, PLAYS } from '../stats/queries.ts';
import { CATEGORIES, mainCurrency } from '../plan/money.ts';

export type Unit = 'h' | 'min' | 'clock' | 'count' | 'steps' | 'kcal' | 'km' | 'bpm' | 'ms' | 'money' | 'flag';
export interface Series {
  id: string; label: string; unit: Unit;
  /** Days with no row count as 0 (spending, tasks…) inside the span where the source has any data; otherwise they're missing. */
  zero?: boolean;
  /** Today's value is final once it exists (sleep: the night ended this morning). Others are complete from yesterday back. */
  today?: boolean;
  /** One value per day in [from, to]; `category` only for money. */
  rows(from: string, to: string, opt: { category?: string }): Map<string, number>;
}

const map = (rows: { d: string; v: number | null }[]) => new Map(rows.filter((r) => r.v !== null && Number.isFinite(Number(r.v))).map((r) => [r.d, Number(r.v)]));
const q = (sql: string, ...p: unknown[]) => map(db.prepare(sql).all(...p) as { d: string; v: number | null }[]);
const qd = (type: string, scale = 1) => (from: string, to: string) => q('SELECT date d, value * ? v FROM q_daily WHERE type = ? AND date >= ? AND date <= ?', scale, type, from, to);
/** "HH:MM" of a local ISO → hours; after-midnight bedtimes count as 24+ so averages don't break at midnight. */
const clock = (col: 'bedtime' | 'waketime', late: boolean) => (from: string, to: string) => {
  const rows = db.prepare(`SELECT night d, ${col} t FROM sleep_nights WHERE night >= ? AND night <= ? AND ${col} IS NOT NULL`).all(from, to) as { d: string; t: string }[];
  return new Map(rows.map((r) => { const h = +r.t.slice(11, 13) + +r.t.slice(14, 16) / 60; return [r.d, late && h < 15 ? h + 24 : h]; }));
};
const sleep = (col: string, scale = 1) => (from: string, to: string) => q(`SELECT night d, ${col} * ? v FROM sleep_nights WHERE night >= ? AND night <= ?`, scale, from, to);

export const SERIES: Series[] = [
  { id: 'sleep_hours', today: true, label: 'Сон', unit: 'h', rows: sleep('asleep_min', 1 / 60) },
  { id: 'deep_sleep_min', today: true, label: 'Глубокий сон', unit: 'min', rows: sleep('deep_min') },
  { id: 'rem_sleep_min', today: true, label: 'Быстрый сон', unit: 'min', rows: sleep('rem_min') },
  { id: 'bedtime', today: true, label: 'Отбой', unit: 'clock', rows: clock('bedtime', true) },
  { id: 'waketime', today: true, label: 'Подъём', unit: 'clock', rows: clock('waketime', false) },
  { id: 'steps', label: 'Шаги', unit: 'steps', rows: qd(T.steps) },
  { id: 'active_kcal', label: 'Активные калории', unit: 'kcal', rows: qd(T.active) },
  { id: 'distance_km', label: 'Дистанция', unit: 'km', rows: qd(T.distance) },
  { id: 'exercise_min', label: 'Минуты упражнений', unit: 'min', rows: qd(T.exercise) },
  { id: 'heart_rate', label: 'Средний пульс', unit: 'bpm', rows: qd(T.hr) },
  { id: 'resting_hr', label: 'Пульс в покое', unit: 'bpm', rows: qd(T.rhr) },
  { id: 'hrv', label: 'Вариабельность пульса', unit: 'ms', rows: qd(T.hrv) },
  { id: 'workout_min', label: 'Тренировки', unit: 'min', zero: true, rows: (f, t) => q('SELECT date d, SUM(COALESCE(duration_min,0)) v FROM workouts WHERE date >= ? AND date <= ? GROUP BY date', f, t) },
  {
    id: 'spend', label: 'Траты', unit: 'money', zero: true,
    rows: (f, t, o) => q(`SELECT date d, SUM(amount) v FROM expenses WHERE date >= ? AND date <= ? AND currency = ?${o.category ? ' AND category = ?' : ''} GROUP BY date`, f, t, mainCurrency(f, t), ...(o.category ? [o.category] : [])),
  },
  { id: 'tasks_done', label: 'Сделано задач', unit: 'count', zero: true, rows: (f, t) => q("SELECT substr(done_at,1,10) d, COUNT(*) v FROM plan_items WHERE kind = 'task' AND status = 'done' AND done_at >= ? AND done_at < ? GROUP BY d", f, t + 'T99') },
  { id: 'events', label: 'Встречи', unit: 'count', zero: true, rows: (f, t) => q("SELECT substr(at,1,10) d, COUNT(*) v FROM plan_items WHERE kind = 'event' AND status <> 'cancelled' AND length(at) > 10 AND at >= ? AND at < ? GROUP BY d", f, t + 'T99') },
  { id: 'evening_event', label: 'Вечерняя встреча (после 19:00)', unit: 'flag', zero: true, rows: (f, t) => q("SELECT substr(at,1,10) d, 1 v FROM plan_items WHERE kind = 'event' AND status <> 'cancelled' AND substr(at,12,5) >= '19:00' AND at >= ? AND at < ? GROUP BY d", f, t + 'T99') },
  { id: 'music_min', label: 'Музыка', unit: 'min', rows: (f, t) => q(`SELECT date d, COALESCE(SUM(duration_ms),0)/60000.0 v FROM ${PLAYS} p WHERE date >= ? AND date <= ? GROUP BY date`, f, t) }, // one source per day, as the dashboard
  { id: 'screen_min', label: 'Экранное время', unit: 'min', rows: (f, t) => q('SELECT date d, SUM(minutes) v FROM screentime WHERE date >= ? AND date <= ? GROUP BY date', f, t) },
  {
    id: 'weekend', label: 'Выходной (сб/вс)', unit: 'flag', zero: true,
    rows: (f, t) => { const m = new Map<string, number>(); for (let d = f; d <= t; d = next(d)) m.set(d, [0, 6].includes(new Date(d + 'T12:00:00Z').getUTCDay()) ? 1 : 0); return m; },
  },
];
export const BY_ID = new Map(SERIES.map((s) => [s.id, s]));
export const SPEND_CATEGORIES = CATEGORIES.map(([c]) => c);
export function next(d: string): string { return new Date(Date.parse(d + 'T12:00:00Z') + 86400_000).toISOString().slice(0, 10); }
export function shift(d: string, n: number): string { return new Date(Date.parse(d + 'T12:00:00Z') + n * 86400_000).toISOString().slice(0, 10); }

/** First date the series' source has any data (for zero-filled series: no zeros before tracking began). */
export function firstDate(id: string): string | null {
  const sql: Record<string, string> = {
    spend: 'SELECT MIN(date) d FROM expenses', workout_min: 'SELECT MIN(date) d FROM workouts',
    tasks_done: "SELECT MIN(substr(created_at,1,10)) d FROM plan_items",
    // Calendar sync brings past events too: tracking starts with the earliest event, not the earliest record.
    events: "SELECT MIN(substr(at,1,10)) d FROM plan_items WHERE kind = 'event' AND at IS NOT NULL",
    evening_event: "SELECT MIN(substr(at,1,10)) d FROM plan_items WHERE kind = 'event' AND at IS NOT NULL",
  };
  if (!sql[id]) return null;
  return ((db.prepare(sql[id]).get() as { d: string | null } | undefined)?.d) ?? null;
}
