'use strict';
// Scheduled requests of the bots ("schedules" in bot.json): a bot asked the same
// thing at a set time, read-only, while Aska is running. Independent of
// Electron: the clock and the run itself are given. Loaded only when a bot has
// schedules.

const path = require('path');
const { readOwnedJson, writePrivate } = require('./security');
const { cleanFacts } = require('./bots');
const { t } = require('../i18n');

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_PER_BOT = 10;
const PROMPT_MAX = 4000;
const MIN_EVERY = 30; // minutes
const MAX_EVERY = 24 * 60;
const MINUTE = 60 * 1000;
const CATCH_UP_MS = 12 * 60 * MINUTE; // a run missed for longer is left out
const MAX_AT_ONCE = 2;
const TICK_MS = MINUTE;
const FIRST_TICK_MS = 5000;

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const GROUPS = { daily: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekends: [0, 6] };

/**
 * "daily 09:00", "weekdays 09:00", "weekends 10:00", "monday 08:30", "every 2h",
 * "every 45m" (30 minutes to 24 hours), in local time.
 * Returns { text, days, hour, minute } or { text, every } (minutes), or null.
 */
function parseWhen(when) {
  const s = typeof when === 'string' ? when.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  const every = /^every (\d{1,4}) ?([mh])$/.exec(s);
  if (every) {
    const minutes = Number(every[1]) * (every[2] === 'h' ? 60 : 1);
    if (minutes < MIN_EVERY || minutes > MAX_EVERY) return null;
    return { text: `every ${Number(every[1])}${every[2]}`, every: minutes };
  }
  const at = /^([a-z]+) (\d{1,2}):(\d{2})$/.exec(s);
  if (!at) return null;
  const [hour, minute] = [Number(at[2]), Number(at[3])];
  const days = Object.hasOwn(GROUPS, at[1]) ? GROUPS[at[1]] : DAYS.includes(at[1]) ? [DAYS.indexOf(at[1])] : null;
  if (!days || hour > 23 || minute > 59) return null;
  return { text: `${at[1]} ${String(hour).padStart(2, '0')}:${at[3]}`, days, hour, minute };
}

// Its time on the day that is n days from d (local time: changes of the clock included).
const onDay = (spec, d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, spec.hour, spec.minute, 0, 0);

/** Latest time due, at or before now (ms), or null. from (ms): when an "every" starts counting. */
function lastDue(spec, now, from) {
  if (spec.every) {
    const step = spec.every * MINUTE;
    const n = Math.floor((now - from) / step);
    return n >= 1 ? from + n * step : null;
  }
  for (let n = 0; n >= -7; n--) {
    const d = onDay(spec, new Date(now), n);
    if (spec.days.includes(d.getDay()) && d.getTime() <= now) return d.getTime();
  }
  return null;
}

/** Next time due, after now (ms). */
function nextDue(spec, now, from) {
  if (spec.every) {
    const step = spec.every * MINUTE;
    return from + (Math.max(0, Math.floor((now - from) / step)) + 1) * step;
  }
  for (let n = 0; n <= 8; n++) {
    const d = onDay(spec, new Date(now), n);
    if (spec.days.includes(d.getDay()) && d.getTime() > now) return d.getTime();
  }
  return null;
}

/**
 * The schedules of a bot.json, checked. checkDir(dir) => { path } or { error }.
 * Returns { schedules: [{ id, when, spec, prompt, cwd, enabled }], errors: [text] }.
 */
function cleanSchedules(list, { checkDir }) {
  if (!Array.isArray(list)) return { schedules: [], errors: [t('schedules.notAList')] };
  const schedules = [];
  const errors = [];
  for (const [i, s] of list.entries()) {
    const id = s && typeof s.id === 'string' ? s.id : '';
    const name = id || `#${i + 1}`;
    const refuse = (key, vars) => errors.push(t(`schedules.${key}`, { id: name, ...vars }));
    if (schedules.length >= MAX_PER_BOT) {
      refuse('tooMany', { max: MAX_PER_BOT });
      break;
    }
    if (!ID_RE.test(id) || schedules.some((x) => x.id === id)) { refuse('badId'); continue; }
    const spec = parseWhen(s.when);
    if (!spec) { refuse('badWhen', { when: String(s.when ?? ''), min: MIN_EVERY }); continue; }
    const prompt = typeof s.prompt === 'string' ? s.prompt.trim() : '';
    if (!prompt || prompt.length > PROMPT_MAX || prompt.includes('\0')) { refuse('badPrompt', { max: PROMPT_MAX }); continue; }
    let cwd = null;
    if (s.cwd !== undefined && s.cwd !== null) {
      const d = typeof s.cwd === 'string' && path.isAbsolute(s.cwd) ? checkDir(s.cwd) : { error: String(s.cwd) };
      if (d.error) { refuse('badCwd', { error: d.error }); continue; }
      cwd = d.path;
    }
    if (s.enabled !== undefined && typeof s.enabled !== 'boolean') { refuse('badEnabled'); continue; }
    schedules.push({ id, when: spec.text, spec, prompt, cwd, enabled: s.enabled !== false });
  }
  return { schedules, errors };
}

/** An id made from the request ("Rappelle-moi la pause" -> "rappelle-moi-la-pause"), not taken yet. */
function newId(prompt, taken) {
  const base = String(prompt).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter((x) => x.length > 1).join('-').slice(0, 24).replace(/-$/, '') || 'action';
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (!taken.includes(id)) return id;
  }
}

/** As written in bot.json. */
const toJson = (s) => ({ id: s.id, when: s.when, prompt: s.prompt, ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.enabled ? {} : { enabled: false }) });

/**
 * The schedules sent by the settings, checked, as bot.json keeps them. before:
 * what it holds; the ones it could not use (left out with a warning) stay there.
 * Returns { list } or { error }.
 */
function saveSchedules(values, before, opts) {
  if (!Array.isArray(values)) return { error: t('schedules.notAList') };
  const unusable = (Array.isArray(before) ? before : []).filter((s) => cleanSchedules([s], opts).errors.length);
  const taken = [...values, ...unusable].map((s) => (s && typeof s.id === 'string' ? s.id : '')).filter(Boolean);
  const named = values.map((s) => {
    if (!s || typeof s !== 'object' || s.id) return s;
    const id = newId(s.prompt, taken);
    taken.push(id);
    return { ...s, id };
  });
  const r = cleanSchedules(named, opts);
  if (r.errors.length) return { error: r.errors.join('\n') };
  return { list: [...r.schedules.map(toJson), ...unusable] };
}

/**
 * "/schedule" text: "[@bot] weekdays 09:00 text" or "[@bot] every 2h text".
 * Returns { botId (null: the tab's), when, prompt } or null.
 */
function parseCommand(text) {
  const words = String(text || '').trim().split(/\s+/);
  const botId = words[0].startsWith('@') ? words.shift().slice(1).toLowerCase() : null;
  const spec = parseWhen(words.slice(0, 2).join(' '));
  const prompt = words.slice(2).join(' ');
  return spec && prompt ? { botId, when: spec.text, prompt } : null;
}

const FACTS_MAX = 3;

/** Asked of a bot with a memory: the facts worth keeping (the user decides). */
function factsInstruction() {
  return [
    'Nobody is there to answer a question: give your answer as it is.',
    `Only if you learned something lasting and useful for next time, end with ONE JSON object alone on the last line (no code fence): {"remember": ["<a short fact>", ...]}, ${FACTS_MAX} at most. Usually, leave it out. The user decides whether they are kept; never a secret.`,
  ].join('\n');
}

/** The answer without the facts that end it, and these facts: { answer, facts }. */
function takeFacts(answer) {
  const s = String(answer || '');
  const none = { answer: s, facts: [] };
  const at = s.lastIndexOf('"remember"');
  const start = at === -1 ? -1 : s.lastIndexOf('{', at);
  const end = s.lastIndexOf('}');
  if (start === -1 || end < at) return none;
  const after = s.slice(end + 1).trim();
  if (after && after !== '```') return none;
  let j;
  try {
    j = JSON.parse(s.slice(start, end + 1));
  } catch {
    return none;
  }
  if (!j || !Array.isArray(j.remember) || Object.keys(j).length !== 1) return none;
  let head = s.slice(0, start).trimEnd();
  for (const fence of ['```json', '```']) if (head.endsWith(fence)) head = head.slice(0, -fence.length).trimEnd();
  return { answer: head, facts: cleanFacts(j.remember, FACTS_MAX) };
}

class Scheduler {
  /**
   * @param file    where the last runs are kept (private)
   * @param items   () => [{ bot, schedule }] (the ones turned on)
   * @param run     ({ bot, schedule }) => { cancel(), done: Promise }
   * @param room    () => how many requests may still start
   * @param now     () => ms
   */
  constructor({ file, items, run, room = () => Infinity, now = Date.now }) {
    Object.assign(this, { file, items, run, room, now });
    this.running = new Map(); // "bot/id" -> { handle, label, botId }
    this.timer = null;
    this.read();
  }

  read() {
    const saved = readOwnedJson(this.file).data;
    this.state = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  }

  get active() {
    return this.running.size;
  }

  /** Is a scheduled request of this bot running? */
  busy(botId) {
    return [...this.running.values()].some((r) => r.botId === botId);
  }

  save() {
    try {
      writePrivate(this.file, JSON.stringify(this.state, null, 2));
    } catch { /* at worst, a run is done again after a restart */ }
  }

  // Since when a schedule counts: its last run, or when it was first seen. A schedule
  // that is new, turned on again or changed never runs for a time already past.
  from(key, schedule, now) {
    const s = Object.hasOwn(this.state, key) ? this.state[key] : null;
    const at = s && s.when === schedule.when ? Date.parse(s.from) : NaN;
    if (Number.isFinite(at) && at <= now + MINUTE) return at;
    this.mark(key, schedule, now);
    return now;
  }

  mark(key, schedule, at) {
    this.state[key] = { when: schedule.when, from: new Date(at).toISOString() };
    this.changed = true;
  }

  /** Next run of a schedule (ms). */
  next(botId, schedule) {
    const now = this.now();
    return nextDue(schedule.spec, now, this.from(`${botId}/${schedule.id}`, schedule, now));
  }

  /** Starts what is due. Returns the keys started. */
  tick() {
    const now = this.now();
    const started = [];
    const keys = new Set();
    for (const { bot, schedule } of this.items()) {
      const key = `${bot.id}/${schedule.id}`;
      keys.add(key);
      const from = this.from(key, schedule, now);
      const due = lastDue(schedule.spec, now, from);
      if (due === null || due <= from) continue;
      // Missed for too long (computer off), or the previous run is not over: left out.
      if (now - due > CATCH_UP_MS || this.running.has(key)) {
        this.mark(key, schedule, due);
        continue;
      }
      // No room: still due at the next tick.
      if (this.active >= MAX_AT_ONCE || this.room() <= 0) continue;
      // Marked before it runs: whatever happens, once per time due.
      this.mark(key, schedule, due);
      this.save();
      this.start(key, bot, schedule);
      started.push(key);
    }
    for (const k of Object.keys(this.state)) {
      if (keys.has(k)) continue;
      delete this.state[k]; // removed or turned off
      this.changed = true;
    }
    if (this.changed) this.save();
    this.changed = false;
    return started;
  }

  /** Runs one at once, to try it: its times do not change. Returns {} or { error: 'busy' | 'full' }. */
  runNow(bot, schedule) {
    const key = `${bot.id}/${schedule.id}`;
    if (this.running.has(key)) return { error: 'busy' };
    if (this.active >= MAX_AT_ONCE || this.room() <= 0) return { error: 'full' };
    this.start(key, bot, schedule);
    return {};
  }

  start(key, bot, schedule) {
    let handle;
    try {
      handle = this.run({ bot, schedule });
    } catch {
      return;
    }
    this.running.set(key, { handle, botId: bot.id, label: bot.label, prompt: schedule.prompt, at: this.now() });
    const end = () => this.running.delete(key);
    handle.done.then(end, end);
  }

  /** Checks every minute while there is something to run; stops otherwise. */
  arm() {
    const wanted = this.items().length > 0;
    if (!wanted && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!wanted) {
      this.tick(); // forgets what is gone
      return;
    }
    if (this.timer) return;
    this.read(); // starting (again): as it was left
    const loop = () => {
      this.timer = setTimeout(loop, TICK_MS);
      if (this.timer.unref) this.timer.unref();
      this.tick();
    };
    this.timer = setTimeout(loop, FIRST_TICK_MS);
    if (this.timer.unref) this.timer.unref();
  }

  cancelAll() {
    for (const r of this.running.values()) r.handle.cancel();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.cancelAll();
  }
}

module.exports = { parseWhen, lastDue, nextDue, cleanSchedules, Scheduler, saveSchedules, parseCommand, factsInstruction, takeFacts, MIN_EVERY, MAX_PER_BOT, PROMPT_MAX, CATCH_UP_MS };
