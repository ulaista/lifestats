// Fast GitHub answers inside lifestats (1–3 s) for questions like «Клод, что с CI?» / «какие у меня PR?»,
// instead of starting the coding agent in GitHub Actions (~45 s). Read-only: a separate fine-grained token
// with read access only (GITHUB_READ_TOKEN), GET requests only, nothing from GitHub goes to the AI.
import crypto from 'node:crypto';
import { kvGet, kvSet } from '../db.ts';

const API = 'https://api.github.com';
export const ghReadEnabled = () => Boolean(process.env.GITHUB_READ_TOKEN);

/** Questions about the state of things — not requests to change something (those go to the agent). */
const ASKS = /(ci\b|сборк|билд|тест|деплой|actions|workflow|воркфлоу|пайплайн|\bpr\b|\bпр\b|пулл?[ -]?реквест|пул[ -]?реквест|issue|ишью|иш(ь)?ю|гитхаб|github)/i;
const CHANGES = /(почини|чини|исправ|поправ|добав|удали|смерж|смёрж|мерж|мёрж|влей|откат|верни|разбер|задеплой|выкат|созда|измени|закрой|сделай|напиши|перезапуст|запусти|обнови|переименуй|отрефактор|реализуй|допиши)/i;
export function isGhQuestion(text: string): boolean { return ASKS.test(text) && !CHANGES.test(text); }

type GetJson = (path: string) => Promise<any>;
function getter(fetchImpl: typeof fetch): GetJson {
  return async (path) => {
    if (!/^\/[A-Za-z0-9/_.?=&:+%-]*$/.test(path)) throw new Error('bad path');
    const res = await fetchImpl(API + path, {
      method: 'GET',
      headers: { Authorization: `Bearer ${process.env.GITHUB_READ_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'lifestats' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    return res.json();
  };
}

const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const ago = (iso: string, now: number) => { const m = Math.round((now - Date.parse(iso)) / 60000); return m < 60 ? `${Math.max(1, m)} мин назад` : m < 48 * 60 ? `${Math.round(m / 60)} ч назад` : `${Math.round(m / 1440)} дн назад`; };
const RUN_ICON: Record<string, string> = { success: '✅', failure: '❌', cancelled: '⏹', timed_out: '⌛', action_required: '✋', skipped: '⏭' };

async function login(get: GetJson): Promise<string> {
  const fp = crypto.createHash('sha256').update(String(process.env.GITHUB_READ_TOKEN)).digest('hex').slice(0, 12);
  const [cfp, cached] = (kvGet('gh:login') ?? '').split(':');
  if (cfp === fp && cached) return cached; // a new token → ask again
  const u = await get('/user');
  if (!NAME.test(String(u?.login ?? ''))) throw new Error('не удалось узнать владельца токена');
  kvSet('gh:login', `${fp}:${u.login}`);
  return u.login;
}

/** Repos to look at: GITHUB_READ_REPOS (comma list) or the 5 most recently pushed. */
async function repos(get: GetJson, owner: string): Promise<string[]> {
  const fixed = (process.env.GITHUB_READ_REPOS ?? '').split(',').map((x) => x.trim()).filter((x) => NAME.test(x));
  if (fixed.length) return fixed.slice(0, 8);
  const list = await get(`/users/${owner}/repos?sort=pushed&per_page=5`);
  return (Array.isArray(list) ? list : []).map((r: any) => String(r?.name ?? '')).filter((n: string) => NAME.test(n));
}

/** The answer as plain text (the bot escapes it) and a one-line spoken version. Never throws. */
export async function ghAnswer(text: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<{ text: string; speech: string }> {
  const get = getter(fetchImpl);
  try {
    const owner = await login(get);
    const wantCi = /(ci\b|сборк|билд|тест|деплой|actions|workflow|воркфлоу|пайплайн|упал|красн|зелен)/i.test(text);
    const wantPr = /(\bpr\b|\bпр\b|реквест)/i.test(text);
    const wantIssues = /(issue|ишью|иш(ь)?ю)/i.test(text);
    const all = !wantCi && !wantPr && !wantIssues;
    const parts: string[] = [], said: string[] = [];
    const [ci, prs, issues] = await Promise.all([
      wantCi || all ? repos(get, owner).then((rs) => Promise.all(rs.map(async (r) => {
        // A renamed/removed repo (404) is skipped; a bad token or rate limit fails the whole answer.
        const j = await get(`/repos/${owner}/${r}/actions/runs?per_page=1&exclude_pull_requests=true`).catch((e) => { if (/GitHub 404/.test(e.message)) return null; throw e; });
        const run = j?.workflow_runs?.[0];
        if (!run) return null;
        const state = run.status === 'completed' ? `${RUN_ICON[run.conclusion] ?? '•'} ${run.conclusion}` : `⏳ ${run.status}`;
        return `${state} ${r} · ${String(run.name ?? '').slice(0, 60)} · ${ago(run.updated_at, now)}\n   ${run.html_url}`;
      }))) : null,
      wantPr || all ? get(`/search/issues?q=${encodeURIComponent(`is:open is:pr user:${owner}`)}&per_page=10&sort=updated`) : null,
      wantIssues || all ? get(`/search/issues?q=${encodeURIComponent(`is:open is:issue user:${owner}`)}&per_page=10&sort=updated`) : null,
    ]);
    if (ci) {
      const rows = ci.filter(Boolean) as string[];
      parts.push(['⚙️ CI (последний запуск):', ...rows].join('\n'));
      const bad = rows.filter((r) => /^(❌|⌛|⏹)/.test(r)).map((r) => r.split(' ')[2]);
      said.push(bad.length ? `CI упал: ${bad.join(', ')}` : `CI в порядке`);
    }
    const line = (x: any) => `• ${String(x.repository_url ?? '').split('/').pop()}#${x.number} ${String(x.title ?? '').slice(0, 100)} · ${ago(x.updated_at, now)}\n   ${x.html_url}`;
    if (prs) said.push(`открытых PR: ${prs.total_count ?? 0}`);
    if (issues) said.push(`открытых задач: ${issues.total_count ?? 0}`);
    if (prs) parts.push(prs.items?.length ? [`🔀 Открытые PR (${prs.total_count}):`, ...prs.items.map(line)].join('\n') : '🔀 Открытых PR нет.');
    if (issues) parts.push(issues.items?.length ? [`📌 Открытые issues (${issues.total_count}):`, ...issues.items.map(line)].join('\n') : '📌 Открытых issues нет.');
    return { text: parts.join('\n\n') + '\n\nЧтобы что-то изменить — «Клод, почини …» (это уже агент).', speech: said.join('. ') + '. Подробности в Телеграме.' };
  } catch (e) {
    const t = `GitHub не ответил: ${(e as Error).message}. Попробуй позже или спроси агента.`;
    return { text: t, speech: 'GitHub не ответил, попробуй позже.' };
  }
}
