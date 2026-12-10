// The external agent's tasks for the Mini App's "🤖 Агент" tab: what was asked, its status, the answer,
// pull requests and their deploys. Reports come from POST /agent/reply (see plan/agent.ts).
//
// Security:
// - Reports are untrusted data (their key could leak): every field is validated, a PR link must point to
//   the agent's own GitHub owner, and nothing a report says can start a deploy.
// - A deploy is started only by the owner (Mini App with initData, or a two-step button in the chat).
//   It sends the exact commit the owner saw (head) — the workflow refuses to merge anything else.
// - "deploying" is set with one compare-and-swap UPDATE, so a double tap (or app + chat) starts one deploy.
import crypto from 'node:crypto';
import { db, kvGet, kvSet } from '../db.ts';
import { agentConfig, dispatchWorkflow, rateCheck, type AgentConfig, type DispatchResult } from './agent.ts';

db.exec(`
CREATE TABLE IF NOT EXISTS agent_tasks (
  id      TEXT PRIMARY KEY,           -- random hex, sent to the workflow as input "task"
  at      TEXT NOT NULL,              -- ISO time of the request
  text    TEXT NOT NULL,
  status  TEXT NOT NULL,              -- sent | running | done | failed
  reply   TEXT,
  run     TEXT,                       -- link to the workflow run
  updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_prs (
  repo       TEXT NOT NULL,
  number     INTEGER NOT NULL,
  task       TEXT NOT NULL,
  url        TEXT NOT NULL,
  title      TEXT NOT NULL,
  head       TEXT NOT NULL,           -- the commit the owner sees and approves
  wip        INTEGER NOT NULL DEFAULT 0,
  state      TEXT NOT NULL,           -- open | deploying | merged | deployed | deploy_failed | manual
  deploy_run TEXT,
  note       TEXT,
  updated    TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);`);

const KEEP = 30;
const STALE_TASK = 40 * 60_000;
const STALE_DEPLOY = 30 * 60_000;
const DEPLOYS_PER_HOUR = 5;
const TASK_RE = /^[0-9a-f]{16,32}$/;
const NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const RUN_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+(?:\/[\w/-]*)?$/;
const TASK_STATES = new Set(['running', 'done', 'failed']);
const DEPLOY_STATES = new Set(['merged', 'deployed', 'deploy_failed', 'manual']);

export const newTaskId = () => crypto.randomBytes(8).toString('hex');
const iso = (t = Date.now()) => new Date(t).toISOString();
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
/** GitHub owner of the agent's repository: PR links in reports must belong to it. */
const owner = (cfg: AgentConfig | null) => cfg?.repo.split('/')[0] ?? '';

/** A new card, before the workflow is started. Old cards (beyond the last 30) are dropped. */
export function createTask(id: string, text: string, now = Date.now()) {
  db.prepare('INSERT INTO agent_tasks (id, at, text, status, updated) VALUES (?, ?, ?, ?, ?)').run(id, iso(now), text.slice(0, 2000), 'sent', iso(now));
  db.prepare(`DELETE FROM agent_tasks WHERE id NOT IN (SELECT id FROM agent_tasks ORDER BY at DESC LIMIT ${KEEP})`).run();
  db.prepare('DELETE FROM agent_prs WHERE task NOT IN (SELECT id FROM agent_tasks)').run();
}

export function failTask(id: string, error: string) {
  db.prepare('UPDATE agent_tasks SET status = ?, reply = ?, updated = ? WHERE id = ?').run('failed', `Не запустился: ${error}`.slice(0, 500), iso(), id);
}

export interface AgentPr { repo: string; number: number; url: string; title: string; head: string; wip: boolean }
export interface ReportResult { ok: boolean; error?: string; text: string; prs: AgentPr[]; deploy?: { repo: string; number: number; state: string } }

/**
 * Applies a report from the agent's workflow: {text?, task?, status?, run?, prs?, deploy?}.
 * Without task/deploy it is just a message (the old format). Invalid parts are ignored, never trusted.
 */
export function applyReport(body: unknown, cfg = agentConfig(), now = Date.now()): ReportResult {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const text = clip(b.text, 20_000);
  const out: ReportResult = { ok: true, text, prs: [] };
  const run = typeof b.run === 'string' && RUN_RE.test(b.run) ? b.run : null;
  const gh = owner(cfg);

  const task = typeof b.task === 'string' && TASK_RE.test(b.task) ? b.task : null;
  if (task && db.prepare('SELECT 1 FROM agent_tasks WHERE id = ?').get(task)) {
    const status = typeof b.status === 'string' && TASK_STATES.has(b.status) ? b.status : null;
    if (status) {
      // Never back: a late "running" must not undo "done".
      const from = status === 'running' ? "('sent')" : "('sent', 'running')";
      db.prepare(`UPDATE agent_tasks SET status = ?, run = COALESCE(?, run), reply = CASE WHEN ? = 'running' THEN reply ELSE ? END, updated = ? WHERE id = ? AND status IN ${from}`)
        .run(status, run, status, text ? text.slice(0, 4000) : null, iso(now), task);
    }
    if (Array.isArray(b.prs) && gh) {
      for (const p of b.prs.slice(0, 10) as Record<string, unknown>[]) {
        const repo = typeof p?.repo === 'string' && NAME_RE.test(p.repo) ? p.repo : '';
        const number = Number(p?.number);
        if (!repo || !Number.isInteger(number) || number <= 0 || number > 1e7) continue;
        if (p.url !== `https://github.com/${gh}/${repo}/pull/${number}`) continue;
        if (typeof p.head !== 'string' || !SHA_RE.test(p.head)) continue;
        const pr: AgentPr = { repo, number, url: p.url, title: clip(p.title, 200) || `${repo}#${number}`, head: p.head, wip: p.wip === true || /^\[WIP\]/i.test(clip(p.title, 200)) };
        // A PR the agent updated later (new commits on the same branch) gets its new head — unless a deploy
        // is running or done. A forged head is harmless: the deploy workflow checks it against GitHub.
        const r = db.prepare(`INSERT INTO agent_prs (repo, number, task, url, title, head, wip, state, updated) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
          ON CONFLICT (repo, number) DO UPDATE SET task = excluded.task, title = excluded.title, head = excluded.head, wip = excluded.wip,
            state = 'open', note = NULL, deploy_run = NULL, updated = excluded.updated
          WHERE agent_prs.state IN ('open', 'deploy_failed', 'manual', 'stale') AND agent_prs.head != excluded.head`)
          .run(pr.repo, pr.number, task, pr.url, pr.title, pr.head, pr.wip ? 1 : 0, iso(now));
        if (Number(r.changes) === 1) out.prs.push(pr);
      }
    }
  }

  const d = (b.deploy && typeof b.deploy === 'object' ? b.deploy : null) as Record<string, unknown> | null;
  if (d) {
    const repo = typeof d.repo === 'string' && NAME_RE.test(d.repo) ? d.repo : '';
    const number = Number(d.number);
    const state = typeof d.state === 'string' && DEPLOY_STATES.has(d.state) ? d.state : '';
    if (repo && Number.isInteger(number) && state) {
      const drun = typeof d.run === 'string' && RUN_RE.test(d.run) ? d.run : null;
      // Only a deploy that was actually started moves on; "merged" may still become "deployed".
      const r = db.prepare("UPDATE agent_prs SET state = ?, deploy_run = COALESCE(?, deploy_run), note = ?, updated = ? WHERE repo = ? AND number = ? AND state IN ('deploying', 'merged')")
        .run(state, drun, clip(d.note, 300) || null, iso(now), repo, number);
      if (Number(r.changes) === 1) out.deploy = { repo, number, state };
    }
  }
  return out;
}

export interface DeployResult { ok: boolean; message: string }

/** The owner pressed "Деплоить": merge exactly the commit they saw and roll it out (deploy workflow). */
export async function deployPr(repo: string, number: number, cfg = agentConfig(), fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<DeployResult> {
  if (!cfg) return { ok: false, message: 'агент не подключён' };
  const pr = db.prepare('SELECT repo, number, head, wip, state, updated FROM agent_prs WHERE repo = ? AND number = ?').get(repo, number) as
    { repo: string; number: number; head: string; wip: number; state: string; updated: string } | undefined;
  if (!pr) return { ok: false, message: 'PR не найден' };
  if (pr.wip) return { ok: false, message: 'PR помечен [WIP]: тесты не прошли — выкатывать нельзя' };
  if (pr.state === 'deployed' || pr.state === 'merged') return { ok: false, message: 'уже выкачено' };
  if (pr.state === 'manual') return { ok: false, message: 'этот PR выкатывается вручную' };

  let times: number[] = [];
  try { const v = JSON.parse(kvGet('agent:deploys') || '[]'); if (Array.isArray(v)) times = v.map(Number); } catch { /* reset */ }
  const rate = rateCheck(times, now, DEPLOYS_PER_HOUR);
  if (!rate.ok) return { ok: false, message: `не больше ${DEPLOYS_PER_HOUR} деплоев в час` };

  // Compare-and-swap: one deploy per PR, even if the button is pressed twice at once.
  const staleBefore = iso(now - STALE_DEPLOY);
  const prev = pr.state;
  // One deploy per repository at a time: GitHub keeps only one queued run per group and silently cancels
  // the rest, which would leave cards stuck in "deploying".
  const busy = db.prepare("SELECT number FROM agent_prs WHERE repo = ? AND number != ? AND state = 'deploying' AND updated >= ?").get(repo, number, staleBefore) as { number: number } | undefined;
  if (busy) return { ok: false, message: `сейчас выкатывается ${repo}#${busy.number} — дождись его` };
  const r = db.prepare(`UPDATE agent_prs SET state = 'deploying', note = NULL, deploy_run = NULL, updated = ? WHERE repo = ? AND number = ? AND wip = 0
    AND (state IN ('open', 'deploy_failed') OR (state = 'deploying' AND updated < ?))
    AND NOT EXISTS (SELECT 1 FROM agent_prs o WHERE o.repo = ? AND o.number != ? AND o.state = 'deploying' AND o.updated >= ?)`)
    .run(iso(now), repo, number, staleBefore, repo, number, staleBefore);
  if (Number(r.changes) !== 1) return { ok: false, message: 'уже выкатывается' };
  kvSet('agent:deploys', JSON.stringify([...rate.kept, now]));

  const d: DispatchResult = await dispatchWorkflow(cfg, cfg.deployWorkflow, { repo, pr: String(number), sha: pr.head }, fetchImpl);
  if (!d.ok) {
    db.prepare("UPDATE agent_prs SET state = ?, updated = ? WHERE repo = ? AND number = ? AND state = 'deploying'").run(prev === 'deploying' ? 'deploy_failed' : prev, iso(), repo, number);
    return { ok: false, message: d.error };
  }
  return { ok: true, message: `Запустил: смержу ${repo}#${number} и выкачу. Статус — во вкладке «Агент».` };
}

/** Cards for the Mini App, newest first. Stale states are only shown as such, never written. */
export function listTasks(now = Date.now()) {
  const tasks = db.prepare(`SELECT id, at, text, status, reply, run FROM agent_tasks ORDER BY at DESC LIMIT ${KEEP}`).all() as
    { id: string; at: string; text: string; status: string; reply: string | null; run: string | null }[];
  const prs = db.prepare('SELECT repo, number, task, url, title, head, wip, state, deploy_run, note, updated FROM agent_prs').all() as
    { repo: string; number: number; task: string; url: string; title: string; head: string; wip: number; state: string; deploy_run: string | null; note: string | null; updated: string }[];
  return tasks.map((t) => ({
    id: t.id, at: t.at, text: t.text, reply: t.reply, run: t.run,
    status: (t.status === 'sent' || t.status === 'running') && now - Date.parse(t.at) > STALE_TASK ? 'stale' : t.status,
    prs: prs.filter((p) => p.task === t.id).sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number).map((p) => ({
      repo: p.repo, number: p.number, url: p.url, title: p.title, sha: p.head.slice(0, 7), wip: Boolean(p.wip),
      state: p.state === 'deploying' && now - Date.parse(p.updated) > STALE_DEPLOY ? 'stale' : p.state,
      run: p.deploy_run, note: p.note,
    })),
  }));
}
