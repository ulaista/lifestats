// Cloud entry point (Vercel serverless function). One handler for everything:
//   GET  /                 Mini App page
//   GET  /api/view|wait|reads  Mini App API (owner's Telegram signature required)
//   POST /tg               Telegram webhook (secret token header required)
//   POST /ingest           health data from the iPhone (Bearer INGEST_TOKEN)
//   POST /screen           {app[, event]} from iPhone app open/close automations (Bearer INGEST_TOKEN)
//   POST /hc               Android Health Connect via the «HC Webhook» app (Bearer INGEST_TOKEN)
//   POST /health           { sleep, steps, energy, distance } sample lines from a Shortcut (Bearer INGEST_TOKEN)
//   POST /sleep            sleep samples straight from Apple Health (Shortcut, Bearer INGEST_TOKEN)
//   GET  /cron             daily summaries (Vercel Cron, Bearer CRON_SECRET)
//   POST /calendar         iPhone calendar events from a Shortcut (Bearer INGEST_TOKEN)
//   GET  /cal/<key>.ics    the bot's records as a subscribed calendar (secret in the URL)
//   GET  /tick             every minute: planner reminders + morning plan (cron-job.org, Bearer CRON_SECRET)
// State lives in Turso; this function keeps nothing between requests.
import type { IncomingMessage, ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
if (process.env.APP_TZ) process.env.TZ = process.env.APP_TZ; // dates are computed in the owner's time zone

import PAGE from '../app/index.html';
import { syncDb, kvGet, kvSet, writes } from '../db.ts';
import { view, viewParams, readsParams, authorize, json, SECURITY, routineAction, itemAction } from '../app/server.ts';
import { readsMark } from '../app/reads.ts';
import { transcribe } from '../plan/voice.ts';
import { replyAllowed } from '../plan/agent.ts';
import { deployPr } from '../plan/agent-tasks.ts';
import { Bot } from '../bot/bot.ts';
import { ingestHealthExport, isHealthExport } from '../import/healthexport.ts';
import { ingestHealthAutoExport } from '../import/hae.ts';
import { ingestHealthConnect, isHealthConnect } from '../import/health-connect.ts';
import { parseSleepText, syncSleep, syncHealth } from '../import/health-sleep.ts';
import { makeDigest } from '../plan/digest.ts';
import { screenEvent } from '../import/screen-events.ts';
import { applyMusicSnapshot, parseMusicSnap } from '../import/mac-music.ts';
import { runChecks, statusHtml } from '../plan/watchdog.ts';
import { ensureCronJob, tickStale } from '../plan/cronjob.ts';
import { lastfmEnabled, syncLastfm } from '../import/lastfm.ts';
import { syncCalendar, parseCalendarText, syncReminders, parseRemindersText, reminderOps } from '../plan/store.ts';
import { icsFeed, feedKey } from '../plan/ics.ts';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? '';
const bot = TOKEN ? new Bot(TOKEN) : null;

/** Secret Telegram must echo in X-Telegram-Bot-Api-Secret-Token (derived from the bot token). */
export const webhookSecret = (token: string) => crypto.createHash('sha256').update('lifestats-webhook:' + token).digest('hex').slice(0, 48);

const safeEqual = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const bearer = (req: IncomingMessage) => String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

async function bodyBuf(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw new Error('too large'); chunks.push(c as Buffer); }
  return Buffer.concat(chunks);
}
async function body(req: IncomingMessage, limit = 4_000_000): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw new Error('too large'); chunks.push(c as Buffer); }
  return Buffer.concat(chunks).toString('utf8');
}

const viewCache = new Map<string, string>();
const dataVersion = () => Number(kvGet('data:ver') || 1);
const bump = () => kvSet('data:ver', String(Date.now()));

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'https://x');
  // vercel.json rewrites every path to this function and passes the original one as ?__path=
  const path = url.searchParams.get('__path') ?? url.pathname;
  try {
    if (req.method === 'GET' && (path === '/' || path === '/app' || path === '/index.html')) {
      res.writeHead(200, { ...SECURITY, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(PAGE);
    }
    if (!bot) return json(res, 500, { error: 'TELEGRAM_BOT_TOKEN не задан' });
    syncDb(); // pick up writes made by other invocations

    if (path === '/tg' && req.method === 'POST') {
      if (!safeEqual(String(req.headers['x-telegram-bot-api-secret-token'] ?? ''), webhookSecret(TOKEN))) return json(res, 403, { error: 'forbidden' });
      const update = JSON.parse(await body(req));
      // Answer Telegram at once (the assistant can take a while) and keep working in the background.
      const last = Number(kvGet('tg:last_update') || 0);
      if (update.update_id && update.update_id <= last) return json(res, 200, { ok: true, dup: true });
      if (update.update_id) kvSet('tg:last_update', String(update.update_id));
      const w0 = writes();
      waitUntil(bot.processUpdate(update).catch((e) => console.error('[tg]', e)).then(() => { if (writes() !== w0) bump(); }));
      if (tickStale()) waitUntil(ensureCronJob().then(async (r) => { if (r.status === 'reenabled') await bot!.notifyOwner('🛡 ' + r.detail); }).catch(() => {}));
      return json(res, 200, { ok: true });
    }

    if ((path === '/ingest' || path === '/hc') && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      const data = JSON.parse(await body(req));
      const r = isHealthExport(data) ? ingestHealthExport(data) : path === '/hc' || isHealthConnect(data) ? ingestHealthConnect(data) : ingestHealthAutoExport(data);
      kvSet('hae:last', new Date().toISOString());
      bump();
      return json(res, 200, { ok: true, ...r });
    }

    if (path === '/sleep' && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      const raw = await body(req);
      let text = raw;
      try { const d = JSON.parse(raw); if (typeof d?.text === 'string') text = d.text; } catch { /* plain text */ }
      const r = syncSleep(parseSleepText(text));
      kvSet('hae:last', new Date().toISOString());
      bump();
      return json(res, 200, { ok: true, ...r });
    }

    if (path === '/screen' && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      const raw = await body(req);
      let d: any;
      try { d = JSON.parse(raw); } catch { const [app, event] = raw.split('|'); d = { app, event }; }
      try { const r = screenEvent(d?.app, d?.event); bump(); return json(res, 200, { ok: true, ...r }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }

    // Music from the Mac (scripts/mac-music-push.ts): changed library tracks → plays. Replaces Last.fm.
    if (path === '/music' && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      let snap;
      try { snap = parseMusicSnap(JSON.parse(await body(req))); } catch (e) { return json(res, 400, { error: (e as Error).message }); }
      const r = applyMusicSnapshot(snap, new Date().toLocaleString('sv-SE', { hour12: false }).replace(' ', 'T').slice(0, 19));
      if (r.changed) bump();
      return json(res, 200, { ok: true, added: r.added });
    }

    if (path === '/health' && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      let data: any;
      try { data = JSON.parse(await body(req)); } catch { return json(res, 400, { error: 'expected JSON' }); }
      const r = syncHealth(data ?? {});
      kvSet('hae:last', new Date().toISOString());
      bump();
      return json(res, 200, { ok: true, ...r });
    }

    if (path === '/calendar' && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      const raw = await body(req);
      let data: any;
      try { data = JSON.parse(raw); } catch { data = { text: raw }; }
      const events = Array.isArray(data?.events) ? data.events : parseCalendarText(String(data?.text ?? ''));
      const r = syncCalendar(events);
      bump();
      return json(res, 200, { ok: true, ...r });
    }

    if (path === '/reminders/ops' && req.method === 'GET') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      return json(res, 200, reminderOps());
    }

    if (path === '/reminders' && req.method === 'POST') {
      const want = process.env.INGEST_TOKEN ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      const raw = await body(req);
      let text = raw;
      try { text = String(JSON.parse(raw)?.text ?? ''); } catch { /* plain text */ }
      const r = syncReminders(parseRemindersText(text));
      bump();
      return json(res, 200, { ok: true, ...r });
    }

    if (req.method === 'GET' && path.startsWith('/cal/') && safeEqual(path, `/cal/${feedKey(TOKEN)}.ics`)) {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Disposition': 'inline; filename="lifestats.ics"' });
      return res.end(icsFeed());
    }

    if (path === '/cron') {
      const want = process.env.CRON_SECRET ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      if (lastfmEnabled()) await syncLastfm().then((r) => r.added && bump()).catch((e) => console.error('[lastfm]', e.message));
      await bot.schedule(true);
      // Independent of cron-job.org: if the every-minute tick stopped, switch the job back on and tell the owner.
      const tick = (await runChecks({ network: false, fromCron: true })).find((x) => x.key === 'tick');
      if (tick && !tick.ok) {
        const cj = await ensureCronJob();
        if (cj.status === 'reenabled') tick.detail += ' · ' + cj.detail;
        await bot.notifyOwner(statusHtml([{ ...tick, ok: cj.status === 'reenabled' }])).catch((e) => console.error('[watchdog]', e.message));
      }
      return json(res, 200, { ok: true });
    }

    // Siri has its own key, so a shared data Shortcut can't drive the assistant. The old shared key keeps
    // working only until the Siri Shortcut has been switched (first request with the new key retires it).
    if (path === '/ask' && req.method === 'POST') {
      const ask = process.env.ASK_TOKEN ?? '', got = bearer(req);
      const okNew = Boolean(ask) && safeEqual(got, ask);
      const okOld = !kvGet('ask:migrated') && Boolean(process.env.INGEST_TOKEN) && safeEqual(got, process.env.INGEST_TOKEN!);
      // Every answer carries "speech": the Shortcut reads it aloud, and a missing key would fail the Shortcut.
      if (!okNew && !okOld) return json(res, 403, { error: 'forbidden', speech: 'Неверный ключ Siri.' });
      try {
        if (okNew && !kvGet('ask:migrated')) kvSet('ask:migrated', new Date().toISOString());
        // ?agent=1 — the watch's "Claude" button: the whole request goes to the agent.
        const toAgent = url.searchParams.get('agent') === '1';
        const type = String(req.headers['content-type'] || '');
        let text = '', heard = '';
        // octet-stream counts as audio only for the agent button: older text Shortcuts may send it as a file.
        if (/^audio\//.test(type) || (toAgent && /octet-stream/.test(type))) {
          // A recording instead of Apple's dictation: Whisper understands Russian much better. Siri key only.
          if (!okNew) return json(res, 403, { error: 'forbidden', speech: 'Запись принимается только с ключом Siri.' });
          let buf: Buffer;
          try { buf = await bodyBuf(req, 4_000_000); } catch { return json(res, 413, { error: 'too large', speech: 'Запись слишком длинная, до трёх минут.' }); }
          if (buf.length < 800) return json(res, 400, { error: 'short', speech: 'Запись слишком короткая.' });
          const ext = /ogg|opus/.test(type) ? 'ogg' : /wav/.test(type) ? 'wav' : /mpeg|mp3/.test(type) ? 'mp3' : /webm/.test(type) ? 'webm' : 'm4a';
          try { heard = text = (await transcribe(buf, `voice.${ext}`)).trim(); }
          catch (e) { console.warn('[ask] stt', (e as Error).message); return json(res, 502, { error: 'stt', speech: 'Не смог расшифровать запись.' }); }
          if (!text) return json(res, 400, { error: 'empty', speech: 'Ничего не расслышал.' });
        } else {
          let raw: string;
          try { raw = await body(req, 100_000); } catch { return json(res, 413, { error: 'too large', speech: 'Слишком длинный запрос.' }); }
          text = raw;
          try { const j = JSON.parse(raw); text = String(j.text ?? j.q ?? ''); } catch { /* plain text body */ }
        }
        if (!text.trim()) return json(res, 400, { error: 'empty', speech: 'Пустой запрос.' });
        // Only the Siri key may start the external agent; the old shared data key just talks to the assistant.
        const speech = await bot.siri(text.trim().slice(0, 2000), okNew, { agent: toAgent, voice: Boolean(heard) });
        return json(res, 200, { ok: true, heard, speech });
      } catch (e) {
        console.error('[ask]', e);
        return json(res, 500, { error: 'server', speech: 'Ошибка на сервере, попробуй ещё раз.' });
      }
    }

    // The external agent's answer (plan/agent.ts). Its key can only post a message to the owner, so the
    // bot token — which also signs the webhook and the Mini App — never has to leave this server.
    if (path === '/agent/reply' && req.method === 'POST') {
      const want = process.env.AGENT_REPLY_TOKEN ?? '';
      // A short key is refused outright: this one is meant to be long and random (openssl rand -hex 32).
      if (want.length < 24 || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      let report: unknown;
      try { report = JSON.parse(await body(req, 40_000)); } catch { return json(res, 400, { error: 'bad request' }); }
      if (!report || typeof report !== 'object') return json(res, 400, { error: 'bad request' });
      if (!replyAllowed()) return json(res, 429, { error: 'too many messages' });
      const r = await bot.agentReply(report);
      bump(); // the "🤖 Агент" tab shows the new status
      return json(res, 200, { ok: r.ok });
    }

    if (path === '/tick') {
      const want = process.env.CRON_SECRET ?? '';
      if (!want || !safeEqual(bearer(req), want)) return json(res, 403, { error: 'forbidden' });
      // Always 200: a failing step is logged for the watchdog; failed calls would make cron-job.org switch the job off.
      const w0 = writes();
      try {
        const r = await bot.tick();
        if (writes() !== w0) bump();
        return json(res, 200, { ok: r.errors.length === 0, ...r });
      } catch (e) {
        console.error('[tick]', e);
        return json(res, 200, { ok: false, error: (e as Error).message.slice(0, 300) });
      }
    }

    if (path === '/api/item' && req.method === 'POST') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      try { itemAction(Number(url.searchParams.get('id')), String(url.searchParams.get('a')), url.searchParams.get('to')); bump(); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }

    // The assistant from the Mini App: text or a voice recording; the reply also lands in the chat.
    if (path === '/api/ask' && req.method === 'POST') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      const type = String(req.headers['content-type'] || '');
      let text = '', heard = '';
      if (/^audio\/|octet-stream/.test(type)) {
        const buf = await bodyBuf(req, 8_000_000);
        if (buf.length < 800) return json(res, 400, { error: 'Запись слишком короткая' });
        heard = text = (await transcribe(buf, /mp4|m4a|aac/.test(type) ? 'voice.m4a' : /ogg/.test(type) ? 'voice.ogg' : 'voice.webm')).trim();
        if (!text) return json(res, 400, { error: 'Не расслышал, попробуй ещё раз' });
      } else {
        try { text = String(JSON.parse(await body(req, 20_000)).text ?? ''); } catch { /* empty */ }
      }
      if (!text.trim()) return json(res, 400, { error: 'Пусто' });
      const w0 = writes();
      const r = await bot.fromApp(text.trim().slice(0, 2000), Boolean(heard));
      if (writes() !== w0) bump();
      return json(res, 200, { ok: r ? ('ok' in r ? r.ok : true) : false, heard, text: r?.text ?? 'Ассистент сейчас недоступен, попробуй через минуту.', notes: r?.notes ?? [] });
    }

    if (path === '/api/digest' && req.method === 'POST') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      const k = url.searchParams.get('k');
      if (k !== 'morning' && k !== 'evening') return json(res, 400, { error: 'bad kind' });
      if (Date.now() - Number(kvGet('digest:manual') || 0) < 60_000) return json(res, 429, { error: 'Разбор обновлялся меньше минуты назад.' });
      kvSet('digest:manual', String(Date.now()));
      const d = await makeDigest(k);
      bump();
      return json(res, 200, { digest: d });
    }

    // "🚀 Деплоить" in the Mini App's agent tab (the owner only, via initData).
    if (path === '/api/agent/deploy' && req.method === 'POST') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      const repo = String(url.searchParams.get('repo') ?? ''), number = Number(url.searchParams.get('pr'));
      if (!/^[A-Za-z0-9_.-]{1,100}$/.test(repo) || !Number.isInteger(number) || number <= 0) return json(res, 400, { error: 'bad request' });
      const r = await deployPr(repo, number);
      bump();
      return r.ok ? json(res, 200, { ok: true, message: r.message }) : json(res, 409, { error: r.message });
    }

    if (path === '/api/reads/mark' && req.method === 'POST') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      try { return json(res, 200, { done: readsMark(String(url.searchParams.get('r')), url.searchParams.get('on') === '1') }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }
    if (path === '/api/routine' && req.method === 'POST') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      try { const r = routineAction(Number(url.searchParams.get('id')), String(url.searchParams.get('a'))); bump(); return json(res, 200, { routines: r }); }
      catch (e) { return json(res, 400, { error: (e as Error).message }); }
    }

    if (path.startsWith('/api/') && req.method === 'GET') {
      const denied = authorize(req.headers.authorization, TOKEN);
      if (denied) return json(res, denied.code, { error: denied.error });
      if (path === '/api/wait') return json(res, 200, { ver: dataVersion() }); // no long polling in serverless
      if (path === '/api/reads') {
        const page = readsParams(url);
        if (page == null) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(page);
      }
      if (path === '/api/view') {
        const v = viewParams(url);
        if (!v) return json(res, 400, { error: 'bad view' });
        // Fresh music on open (Last.fm) in the background: the new version reaches the page via /api/wait.
        if (lastfmEnabled() && v.o === 0 && Date.now() - Date.parse(kvGet('lastfm:last_sync') ?? '0') > 5 * 60_000) {
          kvSet('lastfm:last_sync', new Date().toISOString()); // one sync at a time
          waitUntil(syncLastfm().then((r) => { if (r.added) bump(); }).catch((e) => console.warn('[lastfm]', e.message)));
        }
        // Screens only change when data does: keep built ones per data version (and day) in this instance.
        const fb = url.searchParams.get('fb') === '1', ver = dataVersion();
        const key = `${v.s}|${v.k}|${v.o}|${fb ? 1 : 0}|${ver}|${new Date().toLocaleDateString('sv-SE')}`;
        // The agent tab shows "stale" states by the clock and read marks change without a data version, so
        // neither is cached.
        const live = v.s === 'agent' || v.s === 'reads';
        let out = live ? undefined : viewCache.get(key);
        if (!out) {
          out = JSON.stringify(view(v.s, v.k, v.o, ver, fb));
          if (!live) viewCache.set(key, out);
          if (viewCache.size > 60) viewCache.delete(viewCache.keys().next().value!);
        }
        res.writeHead(200, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(out);
      }
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[cloud]', e);
    return json(res, 500, { error: 'Ошибка на сервере' });
  }
}
