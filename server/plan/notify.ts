// Gate for messages the owner didn't ask for: quiet hours, and at most one unsolicited message a day
// (anomalies, nudges). Signals the owner set up himself skip the daily limit but still wait for the morning.
import { kvGet, kvSet } from '../db.ts';

export const QUIET_FROM = '23:00', QUIET_TO = '08:00';
export const quiet = (nowLocal: string) => { const t = nowLocal.slice(11, 16); return t >= QUIET_FROM || t < QUIET_TO; };

/** Can an unsolicited message go out now? `take` marks it sent (call it only when you really send). */
export function canNudge(nowLocal: string, opts: { urgent?: boolean } = {}): { ok: boolean; take: () => void } {
  const day = nowLocal.slice(0, 10);
  const used = kvGet('nudge:day') === day;
  const ok = opts.urgent ? true : !quiet(nowLocal) && !used;
  return { ok, take: () => kvSet('nudge:day', day) };
}
