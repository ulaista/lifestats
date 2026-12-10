// An external coding agent (for example Claude Code running in GitHub Actions) that the owner can hand a
// request to by saying "Клод, …" / "Claude, …" or with /claude. Off unless AGENT_GH_REPO and AGENT_GH_TOKEN
// are set. lifestats only starts the agent; the agent answers through POST /agent/reply (AGENT_REPLY_TOKEN),
// so this bot's token never has to leave the server.
//
// Security:
// - Only the owner's own words start it (chat text, voice, Siri with ASK_TOKEN, the Mini App). The trigger is
//   checked by plain code, never by the assistant model, and forwarded messages never get here — so a
//   forwarded text, a web page or a model mistake can't launch an agent that edits code.
// - AGENT_GH_TOKEN should be a fine-grained GitHub token with one permission: Actions (read/write) on the
//   agent's repository. Whoever holds it can give the agent tasks — keep it only in the server's env.
//   It never appears in replies or logs.
// - Attempts are rate-limited (AGENT_MAX_PER_HOUR, default 10) so a loop can't burn the agent's quota.
import { kvGet, kvSet } from '../db.ts';

// The name must be followed by punctuation ("Клод, …", "Claude: …"), so "Клод Моне — выставка" or
// "Claude Code обновился" stay ordinary notes for the assistant (a hyphen counts only after a space: "Клод-младший"). Whisper puts a comma after an address.
const TRIGGER = /^\s*(?:эй[\s,]+|hey[\s,]+)?(?:клод|клоуд|клауд|claude)(?:\s*[,.:;!?—–…]|\s+-)[\s,.:;!?—–…-]*([\s\S]+)$/iu;
const MEANINGFUL = /[\p{L}\p{N}]/u;
const REPO_RE = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const MAX_TEXT = 2000;
const HOUR = 3_600_000;

export interface AgentConfig { repo: string; workflow: string; deployWorkflow: string; confirmWorkflow?: string; ref: string; token: string; maxPerHour: number }

export function agentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig | null {
  const repo = (env.AGENT_GH_REPO ?? '').trim(), token = (env.AGENT_GH_TOKEN ?? '').trim();
  const workflow = (env.AGENT_GH_WORKFLOW ?? '').trim() || 'agent.yml';
  const deployWorkflow = (env.AGENT_GH_DEPLOY_WORKFLOW ?? '').trim() || 'deploy.yml';
  const confirmWorkflow = (env.AGENT_GH_CONFIRM_WORKFLOW ?? '').trim() || 'confirm.yml';
  const ref = (env.AGENT_GH_REF ?? '').trim() || 'main';
  if (!repo || !token || !REPO_RE.test(repo) || !WORKFLOW_RE.test(workflow) || !WORKFLOW_RE.test(deployWorkflow) || !WORKFLOW_RE.test(confirmWorkflow) || /\s/.test(ref)) return null;
  const max = Number(env.AGENT_MAX_PER_HOUR);
  return { repo, workflow, deployWorkflow, confirmWorkflow, ref, token, maxPerHour: Number.isFinite(max) && max > 0 ? Math.floor(max) : 10 };
}

export const agentEnabled = () => agentConfig() !== null;

/** The request after the trigger word ("Клод, добавь…" → "добавь…"), or null when it isn't addressed to the agent. */
export function agentRequest(text: string): string | null {
  const m = TRIGGER.exec(text);
  const req = m?.[1]?.trim();
  return req && MEANINGFUL.test(req) ? req.slice(0, MAX_TEXT) : null;
}

/** A Telegram message forwarded from someone (or somewhere) else — its words are never the owner's request. */
export function isForwarded(msg: Record<string, unknown> | null | undefined): boolean {
  return Boolean(msg && (msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_sender_name || msg.forward_date));
}

/** The agent's reports (POST /agent/reply): at most 120 an hour (3–4 per task), in case its key leaks. */
export function replyAllowed(now = Date.now()): boolean {
  let times: number[] = [];
  try { const v = JSON.parse(kvGet('agent:replies') || '[]'); if (Array.isArray(v)) times = v.map(Number); } catch { /* reset */ }
  const r = rateCheck(times, now, 120);
  if (r.ok) kvSet('agent:replies', JSON.stringify([...r.kept, now]));
  return r.ok;
}

/** Sliding one-hour window: the run times to keep, and whether one more run fits. */
export function rateCheck(times: number[], now: number, max: number): { ok: boolean; kept: number[] } {
  const kept = times.filter((t) => Number.isFinite(t) && now - t < HOUR && t <= now);
  return { ok: kept.length < max, kept };
}

function loadTimes(): number[] {
  try { const v = JSON.parse(kvGet('agent:runs') || '[]'); return Array.isArray(v) ? v.map(Number) : []; }
  catch { return []; }
}

/** `unsure`: no answer from GitHub (timeout, network) — the run may have started anyway. */
export type DispatchResult = { ok: true } | { ok: false; error: string; unsure?: boolean };

/**
 * Starts the agent's workflow with the request as its `text` input (and `task`, the Mini App card's id,
 * when given — the workflow reports the task's progress back to POST /agent/reply).
 */
export async function dispatchAgent(text: string, cfg = agentConfig(), fetchImpl: typeof fetch = fetch, now = Date.now(), task?: string): Promise<DispatchResult> {
  if (!cfg) return { ok: false, error: 'агент не подключён' };
  const request = text.trim().slice(0, MAX_TEXT);
  if (!request) return { ok: false, error: 'пустой запрос' };

  const rate = rateCheck(loadTimes(), now, cfg.maxPerHour);
  if (!rate.ok) return { ok: false, error: `лимит ${cfg.maxPerHour} запусков в час, попробуй позже` };
  kvSet('agent:runs', JSON.stringify([...rate.kept, now]));
  return dispatchWorkflow(cfg, cfg.workflow, task ? { text: request, task } : { text: request }, fetchImpl);
}

/** POST …/actions/workflows/<workflow>/dispatches; errors are readable and never include the token. */
export async function dispatchWorkflow(cfg: AgentConfig, workflow: string, inputs: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<DispatchResult> {
  const url = `https://api.github.com/repos/${cfg.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'lifestats',
      },
      body: JSON.stringify({ ref: cfg.ref, inputs }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return { ok: false, error: `GitHub не ответил (${(e as Error).name})`, unsure: true };
  }
  if (res.status === 204 || res.status === 200) return { ok: true };

  let detail = '';
  try { detail = String(((await res.json()) as { message?: unknown }).message ?? '').slice(0, 120); } catch { /* no body */ }
  const why = res.status === 401 || res.status === 403 ? 'токен не подходит или у него нет права Actions'
    : res.status === 404 ? 'репозиторий или workflow не найден'
    : res.status === 422 ? 'workflow не принимает запуск (нужен workflow_dispatch с этими полями)'
    : `GitHub ответил ${res.status}`;
  return { ok: false, error: detail ? `${why}: ${detail}` : why };
}

// Whisper "hears" these in silence or noise (subtitle credits from its training data).
const STT_NOISE = /продолжение следует|субтитр|спасибо за просмотр|подписывайтесь на канал|редактор субтитров|корректор/iu;

/**
 * A recording from the watch's "Claude" button goes to the agent without a trigger word — but only if it
 * really is a request: at least two words and not one of Whisper's silence hallucinations.
 */
export function voiceRequest(text: string): string | null {
  const t = text.trim();
  if (!/[\p{L}\p{N}]/u.test(t) || t.split(/\s+/).length < 2 || (STT_NOISE.test(t) && t.length < 80)) return null;
  return t.slice(0, MAX_TEXT);
}
