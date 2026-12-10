// Anomalies: the bot notices something unusual by itself — computed by code from the owner's own history,
// at most one unsolicited message a day (notify.ts), the same kind not repeated within a week, and never
// from a day with missing data (a broken feed must not read as "you didn't sleep").
import { db, kvGet, kvSet } from '../db.ts';
import { BY_ID, shift } from '../lens/catalog.ts';
import { fmt } from '../lens/engine.ts';

export interface Anomaly { key: string; text: string }
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); };
const quant = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const series = (id: string, from: string, to: string) => BY_ID.get(id)!.rows(from, to, {});

export function findAnomalies(today: string): Anomaly[] {
  const out: Anomaly[] = [];
  const yesterday = shift(today, -1);

  // Sleep: last night far below the owner's own norm (28 nights), or under 5 h.
  const sleep = series('sleep_hours', shift(today, -28), today);
  const last = sleep.get(today);
  const hist = [...sleep].filter(([d]) => d < today).map(([, v]) => v);
  if (last !== undefined && hist.length >= 14) {
    const m = mean(hist), s = sd(hist);
    if (last < 5 || last < m - 2 * s) out.push({ key: 'sleep_low', text: `😴 Этой ночью сон ${fmt(last, 'h', 'avg')} — обычно ${fmt(m, 'h', 'avg')}. Если получится, ляг сегодня пораньше.` });
  }

  // Resting pulse: 3 days in a row above the 28-day baseline by 5+ bpm (often fatigue or a cold coming).
  const rhr = series('resting_hr', shift(today, -31), today);
  const recent = [shift(today, -2), shift(today, -1), today].map((d) => rhr.get(d));
  const base = [...rhr].filter(([d]) => d < shift(today, -2)).map(([, v]) => v);
  if (recent.every((v) => v !== undefined) && base.length >= 14) {
    const b = mean(base);
    if (recent.every((v) => v! >= b + 5)) out.push({ key: 'rhr_high', text: `❤️ Пульс в покое три дня выше обычного: ${recent.map((v) => fmt(v!, 'bpm', 'avg')).join(', ')} при норме ${fmt(b, 'bpm', 'avg')}. Стоит отдохнуть и выспаться.` });
  }

  // Spending: yesterday above the 95th percentile of the last 60 spending days and 2× their median.
  const spend = BY_ID.get('spend')!.rows(shift(today, -61), yesterday, {});
  const y = spend.get(yesterday);
  const days = [...spend].filter(([d, v]) => d < yesterday && v > 0).map(([, v]) => v);
  if (y !== undefined && days.length >= 15 && y > quant(days, 0.95) && y > 2 * quant(days, 0.5)) {
    out.push({ key: 'spend_high', text: `💸 Вчера потрачено ${fmt(y, 'money', 'sum')} — больше, чем в 95% дней с тратами за два месяца.` });
  }

  // Workouts: longer break than usual (only if workouts are a habit: 4+ in 90 days).
  const w = [...BY_ID.get('workout_min')!.rows(shift(today, -90), today, {})].filter(([, v]) => v > 0).map(([d]) => d).sort();
  // Workouts come from a feed (an export app); if that feed went quiet, a "break" is just missing data.
  const src = (db.prepare('SELECT source FROM workouts ORDER BY date DESC LIMIT 1').get() as { source: string } | undefined)?.source;
  const fed = src && (db.prepare('SELECT 1 FROM q_hourly WHERE source = ? AND hour >= ? LIMIT 1').get(src, shift(today, -3)) || db.prepare('SELECT 1 FROM sleep_nights WHERE source = ? AND night >= ? LIMIT 1').get(src, shift(today, -3)));
  if (w.length >= 4 && fed) {
    const gaps = w.slice(1).map((d, i) => (Date.parse(d) - Date.parse(w[i])) / 86400_000);
    const since = (Date.parse(today) - Date.parse(w.at(-1)!)) / 86400_000;
    const limit = Math.max(5, 2 * quant(gaps, 0.5));
    if (since >= limit) out.push({ key: 'no_workout', text: `🏃 Без тренировки уже ${Math.round(since)} дн — обычно перерыв около ${Math.round(quant(gaps, 0.5))} дн.` });
  }
  return out;
}

/** The anomaly to send now (first one not repeated within 7 days), marking it; null if nothing new. */
export function nextAnomaly(today: string): Anomaly | null {
  for (const a of findAnomalies(today)) {
    const prev = kvGet(`anomaly:${a.key}`);
    if (prev && prev > shift(today, -7)) continue;
    kvSet(`anomaly:${a.key}`, today);
    return a;
  }
  return null;
}
