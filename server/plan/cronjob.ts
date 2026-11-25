// cron-job.org switches a job off after a run of failed calls (a deploy hiccup, a provider outage …).
// With CRONJOB_API_KEY set, the server checks its own every-minute job and switches it back on.
import { kvGet, kvSet } from '../db.ts';

export type CronState = { status: 'ok' | 'reenabled' | 'missing' | 'skipped' | 'error'; detail: string };

export async function ensureCronJob(): Promise<CronState> {
  const key = process.env.CRONJOB_API_KEY;
  const base = (process.env.APP_URL || '').replace(/\/app\/?$/, '').replace(/\/$/, '');
  if (!key || !base) return { status: 'skipped', detail: 'CRONJOB_API_KEY или APP_URL не заданы' };
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`https://api.cron-job.org${path}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`cron-job.org ${r.status}`);
    const t = await r.text();
    return t ? JSON.parse(t) : {};
  };
  try {
    const { jobs = [] } = await api('GET', '/jobs') as { jobs?: { jobId: number; url: string; enabled: boolean }[] };
    const job = jobs.find((j) => j.url === `${base}/tick`);
    if (!job) return { status: 'missing', detail: `нет задачи для ${base}/tick — создай её (scripts/cronjob-setup.ts)` };
    if (job.enabled) return { status: 'ok', detail: 'задача включена' };
    await api('PATCH', `/jobs/${job.jobId}`, { job: { enabled: true } });
    kvSet('cron:reenabled', new Date().toISOString());
    return { status: 'reenabled', detail: 'cron-job.org отключил задачу после ошибок — включил обратно' };
  } catch (e) {
    return { status: 'error', detail: (e as Error).message };
  }
}

/** Cheap check for request paths (bot messages, Mini App): heal when ticks stopped, at most every 10 minutes. */
export function tickStale(): boolean {
  const last = Date.parse(kvGet('tick:last') ?? '') || 0;
  const tried = Date.parse(kvGet('cron:heal:last') ?? '') || 0;
  if (Date.now() - last < 5 * 60_000 || Date.now() - tried < 10 * 60_000) return false;
  kvSet('cron:heal:last', new Date().toISOString());
  return true;
}
