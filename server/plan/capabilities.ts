// "What can you do?" — built by code from what is actually connected and from the owner's own data,
// with ready-made examples as buttons (no AI call, instant).
import { db } from '../db.ts';
import { listLenses, lensLine } from '../lens/store.ts';
import { listSignals, signalLine } from '../lens/signals.ts';
import { listMemory } from './memory.ts';

const has = (sql: string) => Boolean(db.prepare(sql).get());
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Examples that will work with the data that exists (index = button id). */
export function quickExamples(opts: { gh: boolean; agent: boolean }): string[] {
  const out: string[] = ['Что у меня сегодня и завтра?'];
  const sleep = has('SELECT 1 FROM sleep_nights LIMIT 1'), events = has("SELECT 1 FROM plan_items WHERE kind = 'event' LIMIT 1");
  if (sleep && events) out.push('Как вечерние встречи влияют на мой сон?');
  if (has("SELECT 1 FROM q_daily WHERE type LIKE '%StepCount' LIMIT 1")) out.push('Шаги по дням недели за 3 месяца');
  if (has('SELECT 1 FROM expenses LIMIT 1')) out.push('Сколько я трачу в выходные и в будни?');
  if (sleep) out.push('Напиши, если я сплю меньше 6 часов три дня подряд');
  if (opts.gh) out.push('Клод, что с CI?');
  return out.slice(0, 6);
}

export function capabilitiesText(opts: { gh: boolean; agent: boolean; assistant: boolean }): string {
  const lenses = listLenses(), signals = listSignals(), mem = listMemory();
  return [
    '<b>Что я умею</b>',
    opts.assistant ? '🗓 Дела, встречи, заметки, траты и бюджеты — пиши или говори как человеку, напомню вовремя.' : '',
    opts.assistant ? '📊 <b>Своя аналитика</b> — спроси «как X влияет на Y», «по дням недели», «выходные против будней»: посчитаю по твоим данным и сохраню как линзу (L#). Линзу можно закрепить в утренней/вечерней сводке или недельном обзоре.' : '',
    opts.assistant ? '🔔 <b>Сигналы</b> — «напиши, если …» по любым данным: проверяю раз в час, ночью молчу.' : '',
    opts.assistant ? '🧠 <b>Память</b> — «запомни, что …»: учту во всех ответах; «что ты обо мне помнишь», «забудь M#…».' : '',
    '🗓 По воскресеньям в 19:00 — обзор недели; если в данных что-то необычное — напишу (не чаще раза в день).',
    opts.gh ? '⚙️ «Клод, что с CI / какие PR?» — отвечу за пару секунд.' : '',
    opts.agent ? '🤖 «Клод, почини/добавь …» — задача уйдёт Claude-агенту, ответ придёт сюда.' : '',
    '',
    lenses.length ? `Твои линзы: ${esc(lenses.slice(0, 5).map(lensLine).join('; '))}${lenses.length > 5 ? ` и ещё ${lenses.length - 5}` : ''}` : '',
    signals.length ? `Сигналы: ${esc(signals.slice(0, 5).map(signalLine).join('; '))}` : '',
    mem.length ? `Помню о тебе фактов: ${mem.length}.` : '',
    'Попробуй кнопкой 👇 · /status — что с источниками данных',
  ].filter((x) => x !== '').join('\n');
}
