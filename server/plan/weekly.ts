// Weekly review (Sunday evening): this week against the previous one, computed by code; pinned "weekly"
// lenses; anomalies of the week; then 2–3 conclusions by the AI that may only quote these numbers.
import { kvGet, kvSet } from '../db.ts';
import { BY_ID, shift } from '../lens/catalog.ts';
import { fmt, type LensSpec } from '../lens/engine.ts';
import { pinnedLenses, run as runSavedLens } from '../lens/store.ts';
import { findAnomalies } from './anomaly.ts';
import { goalsProgress } from '../lens/goals.ts';
import { completeJSON, assistantEnabled } from './assistant.ts';
import { numbersOk } from '../lib/numbers.ts';

const LINES: [string, LensSpec['agg']][] = [
  ['sleep_hours', 'avg'], ['bedtime', 'avg'], ['steps', 'avg'], ['workout_min', 'sum'], ['resting_hr', 'avg'],
  ['spend', 'sum'], ['tasks_done', 'sum'], ['events', 'sum'], ['music_min', 'sum'], ['screen_min', 'avg'],
];
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function weekValue(id: string, agg: LensSpec['agg'], from: string, to: string): number | null {
  const xs = [...BY_ID.get(id)!.rows(from, to, {}).values()];
  const s = BY_ID.get(id)!;
  if (!xs.length && !s.zero) return null;
  if (agg === 'sum') return xs.reduce((a, b) => a + b, 0);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** Facts of the week ending `today` (Mon..Sun) vs the week before: "label: this (прошлая: prev)". */
export function weekFacts(today: string): string[] {
  const from = shift(today, -6), pFrom = shift(today, -13), pTo = shift(today, -7);
  return LINES.flatMap(([id, agg]) => {
    const s = BY_ID.get(id)!;
    const cur = weekValue(id, agg, from, today), prev = weekValue(id, agg, pFrom, pTo);
    if (cur === null || (cur === 0 && !prev)) return [];
    const word = agg === 'sum' ? 'за неделю' : 'в среднем';
    return [`${s.label} ${word}: ${fmt(cur, s.unit, agg)}${prev !== null ? ` (прошлая неделя: ${fmt(prev, s.unit, agg)})` : ''}`];
  });
}

const SYSTEM = 'Ты — личный аналитик. По фактам недели напиши по-русски 2–3 коротких вывода (каждый до 160 символов): что улучшилось, что просело и одно конкретное действие на следующую неделю. Числа — только из фактов, как есть. Без диагнозов, без общих фраз. Обращайся на «ты». Ответ JSON: {"points":["..."]}.';

export async function weeklyReview(today: string): Promise<string> {
  const facts = weekFacts(today);
  const lenses = pinnedLenses('weekly').flatMap((l) => { try { return [runSavedLens(l)]; } catch { return []; } });
  const anomalies = findAnomalies(today).map((a) => a.text);
  const goals = goalsProgress(today);
  let points: string[] = [];
  if (assistantEnabled() && facts.length) {
    const input = ['Факты недели:', ...facts, ...lenses.map((r) => `${r.title}:\n${r.facts}`), ...(goals.length ? ['Цели:', ...goals] : []), ...(anomalies.length ? ['Замечено:', ...anomalies] : [])].join('\n');
    try {
      const j = await completeJSON(SYSTEM, input);
      points = (Array.isArray(j.points) ? j.points : []).map((x) => String(x ?? '').trim()).filter((x) => x && x.length <= 200 && numbersOk(x, input)).slice(0, 3);
    } catch { /* the numbers go out anyway */ }
  }
  return [
    `🗓 <b>Неделя ${shift(today, -6).slice(8, 10)}.${shift(today, -6).slice(5, 7)}–${today.slice(8, 10)}.${today.slice(5, 7)}</b>`,
    ...facts.map((f) => `• ${esc(f)}`),
    ...(goals.length ? ['', '<b>🎯 Цели</b>', ...goals.map((g) => esc(g))] : []),
    // Within Telegram's 4096 characters: lenses only while they fit.
    ...lenses.reduce((acc: string[], r) => (acc.join('').length + r.text.length < 1800 ? [...acc, `\n${esc(r.text)}`] : acc), []),
    ...(points.length ? ['', '<b>Выводы</b>', ...points.map((p) => `• ${esc(p)}`)] : []),
  ].join('\n');
}

/** Sunday after 19:00, once. */
export function weeklyDue(now: string): boolean {
  const today = now.slice(0, 10);
  if (new Date(today + 'T12:00:00Z').getUTCDay() !== 0 || now.slice(11, 16) < '19:00' || kvGet('weekly:day') === today) return false;
  kvSet('weekly:day', today);
  return true;
}
