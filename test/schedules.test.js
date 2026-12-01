'use strict';
// Scheduled requests of the bots (ticket 24): the times, the checks, the
// scheduler with a simulated clock.
process.env.TZ = 'Europe/Paris'; // the changes of the clock below are its own

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const i18n = require('../src/i18n');
const { parseWhen, lastDue, nextDue, cleanSchedules, Scheduler } = require('../src/main/schedules');
const { loadBots, exportBot, saveBot } = require('../src/main/bots');
const { resolveAgents } = require('../src/main/agents');

i18n.setLanguage('en');
const POSIX = process.platform !== 'win32';
const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aska-sched-')));
const at = (s) => new Date(s).getTime(); // local time
const H = 3600 * 1000;
const MIN = 60 * 1000;

test('schedules: the times understood', () => {
  assert.deepEqual(parseWhen(' Daily  9:05 '), { text: 'daily 09:05', days: [0, 1, 2, 3, 4, 5, 6], hour: 9, minute: 5 });
  assert.deepEqual(parseWhen('weekdays 09:00').days, [1, 2, 3, 4, 5]);
  assert.deepEqual(parseWhen('weekends 10:00').days, [0, 6]);
  assert.deepEqual(parseWhen('monday 08:30').days, [1]);
  assert.deepEqual(parseWhen('every 2h'), { text: 'every 2h', every: 120 });
  assert.deepEqual(parseWhen('every 45 m'), { text: 'every 45m', every: 45 });
  for (const bad of ['', null, 'daily', 'daily 24:00', 'daily 09:60', 'lundi 09:00', '0 9 * * 1-5', 'every 29m', 'every 0h', 'every 25h', 'every 2', 'constructor 09:00', 'daily 09:00 x']) {
    assert.equal(parseWhen(bad), null, String(bad));
  }
});

test('schedules: last and next time due, week days, changes of the clock', () => {
  const daily = parseWhen('daily 09:00');
  assert.equal(lastDue(daily, at('2026-12-01T08:59:00')), at('2026-11-30T09:00:00'));
  assert.equal(lastDue(daily, at('2026-12-01T09:00:00')), at('2026-12-01T09:00:00'));
  assert.equal(nextDue(daily, at('2026-12-01T09:00:00')), at('2026-12-02T09:00:00'));
  // 2026-12-05 is a Saturday.
  const week = parseWhen('weekdays 09:00');
  assert.equal(lastDue(week, at('2026-12-06T12:00:00')), at('2026-12-04T09:00:00'));
  assert.equal(nextDue(week, at('2026-12-04T10:00:00')), at('2026-12-07T09:00:00'));
  const monday = parseWhen('monday 08:30');
  assert.equal(lastDue(monday, at('2026-12-07T08:00:00')), at('2026-11-30T08:30:00'));
  assert.equal(nextDue(monday, at('2026-12-07T08:30:00')), at('2026-12-14T08:30:00'));
  // Summer time starts on 2026-03-29 (02:00 -> 03:00) and ends on 2026-10-25: 09:00 stays 09:00.
  assert.equal(nextDue(daily, at('2026-03-28T10:00:00')) - at('2026-03-28T09:00:00'), 23 * H);
  assert.equal(nextDue(daily, at('2026-10-24T10:00:00')) - at('2026-10-24T09:00:00'), 25 * H);
  // A time that does not exist that day still runs once.
  const night = parseWhen('daily 02:30');
  assert.equal(new Date(nextDue(night, at('2026-03-28T12:00:00'))).getDate(), 29);
  const every = parseWhen('every 2h');
  const from = at('2026-12-01T08:00:00');
  assert.equal(lastDue(every, from + 2 * H - 1, from), null);
  assert.equal(lastDue(every, from + 5 * H, from), from + 4 * H);
  assert.equal(nextDue(every, from + 5 * H, from), from + 6 * H);
});

test('schedules: checked like the rest of a bot.json', () => {
  const root = tmp();
  const checkDir = (d) => (d === root ? { path: d } : { error: 'refused' });
  const ok = cleanSchedules([{ id: 'pause', when: 'every 2h', prompt: ' Rappelle-moi la pause ' }, { id: 'pr', when: 'weekdays 9:00', prompt: 'x', cwd: root, enabled: false }], { checkDir });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.schedules.map((s) => [s.id, s.when, s.prompt, s.cwd, s.enabled]), [['pause', 'every 2h', 'Rappelle-moi la pause', null, true], ['pr', 'weekdays 09:00', 'x', root, false]]);
  const bad = (s, re) => {
    const r = cleanSchedules([s], { checkDir });
    assert.equal(r.schedules.length, 0);
    assert.match(r.errors[0], re);
  };
  const base = { id: 'a', when: 'daily 09:00', prompt: 'x' };
  bad({ ...base, id: 'A b' }, /"id" must be unique/);
  bad({ ...base, when: 'every 5m' }, /"every 5m" not understood.*30 minutes at least/);
  bad({ ...base, prompt: '  ' }, /1 to 4000 characters/);
  bad({ ...base, prompt: 'x'.repeat(4001) }, /1 to 4000 characters/);
  bad({ ...base, cwd: path.join(root, 'no') }, /folder refused/);
  bad({ ...base, cwd: 'relative' }, /folder refused/);
  bad({ ...base, enabled: 'yes' }, /true or false/);
  bad(null, /#1: "id"/);
  assert.match(cleanSchedules('daily', { checkDir }).errors[0], /must be a list/);
  const many = cleanSchedules(Array.from({ length: 12 }, (_, i) => ({ ...base, id: `s${i}` })), { checkDir });
  assert.equal(many.schedules.length, 10);
  assert.match(many.errors[0], /10 schedules at most/);
  assert.match(cleanSchedules([base, base], { checkDir }).errors[0], /unique/);
});

test('schedules: read with the bot, kept by the settings, not exported', () => {
  const home = tmp();
  const dir = path.join(home, '.aska', 'bots', 'coach');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'You remind.', { mode: 0o600 });
  const schedules = [{ id: 'pause', when: 'every 2h', prompt: 'Pause ?' }, { id: 'bad', when: 'now', prompt: 'x' }];
  fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ agent: 'claude', label: 'Coach', schedules }), { mode: 0o600 });
  const { agents } = resolveAgents({});
  const r = loadBots(path.dirname(dir), { agents, home });
  assert.deepEqual(r.bots.coach.schedules.map((s) => s.id), ['pause'], 'the good one is kept');
  assert.ok(r.warnings.some((w) => /Bot "coach", schedule ignored: bad: time "now"/.test(w)), r.warnings.join('\n'));
  assert.deepEqual(saveBot(dir, { label: 'Coach 2' }, { agents }), {});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'bot.json'), 'utf8')).schedules.length, 2);
  assert.ok(!exportBot(r.bots.coach).includes('schedules'), 'a schedule belongs to this computer');
});

// A scheduler on a simulated clock; runs end when told.
function simulated(list, { room = () => 4, file = path.join(tmp(), 'schedules.json'), start = '2026-12-01T08:00:00' } = {}) {
  const clock = { now: at(start) };
  const runs = [];
  const items = { list };
  const make = () => new Scheduler({
    file,
    items: () => items.list,
    room,
    now: () => clock.now,
    run: ({ bot, schedule }) => {
      let end;
      const r = { key: `${bot.id}/${schedule.id}`, at: clock.now, cancelled: false, done: new Promise((resolve) => { end = resolve; }) };
      r.end = end;
      runs.push(r);
      return { cancel: () => { r.cancelled = true; end(); }, done: r.done };
    },
  });
  return { clock, runs, items, file, make, s: make() };
}
const item = (id, when, botId = 'coach') => ({ bot: { id: botId, label: botId }, schedule: { id, when: parseWhen(when).text, spec: parseWhen(when), prompt: 'x', enabled: true } });
const settle = () => new Promise((r) => setImmediate(r));

test('scheduler: runs once per time due, never for a time already past when added', async () => {
  const { clock, runs, s, file } = simulated([item('nine', 'daily 09:00'), item('seven', 'daily 07:00')]);
  assert.deepEqual(s.tick(), [], 'seven is past: tomorrow');
  clock.now = at('2026-12-01T09:00:20');
  assert.deepEqual(s.tick(), ['coach/nine']);
  assert.equal(s.active, 1);
  assert.ok(s.busy('coach') && !s.busy('other'));
  assert.deepEqual(s.tick(), [], 'once');
  runs[0].end();
  await settle();
  assert.equal(s.active, 0);
  clock.now += MIN;
  assert.deepEqual(s.tick(), []);
  assert.equal(s.next('coach', item('nine', 'daily 09:00').schedule), at('2026-12-02T09:00:00'));
  if (POSIX) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // The clock set back does not run it again, and does not block it for days.
  clock.now = at('2026-11-20T08:00:00');
  assert.deepEqual(s.tick(), []);
  clock.now = at('2026-11-20T09:00:10');
  assert.deepEqual(s.tick(), ['coach/nine']);
});

test('scheduler: a missed run is caught up once, within 12 hours', async () => {
  const list = [item('nine', 'daily 09:00'), item('often', 'every 2h', 'b2')];
  const a = simulated(list);
  a.s.tick();
  // Off from 08:00 to 17:00: one run each, not one per time missed.
  a.clock.now = at('2026-12-01T17:30:00');
  const again = a.make();
  assert.deepEqual(again.tick().sort(), ['b2/often', 'coach/nine']);
  for (const r of a.runs) r.end();
  await settle();
  assert.deepEqual(again.tick(), []);
  // Off for two days, back 13 hours after the last one: left out, the next day runs.
  a.items.list = [list[0]];
  a.clock.now = at('2026-12-03T22:00:00');
  const late = a.make();
  assert.deepEqual(late.tick(), []);
  a.clock.now = at('2026-12-04T09:00:05');
  assert.deepEqual(late.tick(), ['coach/nine']);
});

test('scheduler: one run at a time per schedule, two in all, and the shared limit', async () => {
  let room = 4;
  const { clock, runs, s } = simulated([item('a', 'every 30m'), item('b', 'every 30m'), item('c', 'every 30m')], { room: () => room });
  s.tick();
  clock.now += 31 * MIN;
  assert.deepEqual(s.tick(), ['coach/a', 'coach/b'], 'two in all');
  runs[0].end();
  await settle();
  room = 0;
  clock.now += MIN;
  assert.deepEqual(s.tick(), [], 'no room for a request: waits');
  room = 1;
  assert.deepEqual(s.tick(), ['coach/c'], 'still due');
  // b is still running at its next time: that one is left out.
  clock.now += 30 * MIN;
  runs[2].end();
  await settle();
  assert.deepEqual(s.tick().filter((k) => k === 'coach/b'), []);
  s.cancelAll();
  assert.ok(runs[1].cancelled);
  await settle();
  clock.now += MIN;
  assert.deepEqual(s.tick().filter((k) => k === 'coach/b'), [], 'not caught up after the one skipped');
});

test('scheduler: changed, turned off then on, or removed: starts over', () => {
  const { clock, s, items, file } = simulated([item('nine', 'daily 09:00')]);
  s.tick();
  items.list = [item('nine', 'daily 10:00')];
  clock.now = at('2026-12-01T10:30:00');
  assert.deepEqual(s.tick(), [], 'changed at 10:30: 10:00 is past');
  items.list = [];
  s.tick();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {}, 'forgotten');
  items.list = [item('nine', 'daily 09:00')];
  assert.deepEqual(s.tick(), []);
  // A broken file is as no file.
  fs.writeFileSync(file, '[1', { mode: 0o600 });
  assert.deepEqual(new Scheduler({ file, items: () => [], run: () => {} }).state, {});
});

// ---------- ticket 25: answers to see, facts proposed ----------

const { takeFacts, factsInstruction } = require('../src/main/schedules');
const { ConversationStore } = require('../src/main/conversations');
const { trayModel } = require('../src/main/tray');

test('scheduled answers: the facts proposed are taken out of the answer', () => {
  assert.match(factsInstruction(), /\{"remember": \["<a short fact>", ...\]\}, 3 at most/);
  assert.deepEqual(takeFacts('Pause à 10 h 30.\n\n{"remember": ["Flo boit\\n du thé", "Flo boit du thé", 4, "b", "c", "d"]}'), { answer: 'Pause à 10 h 30.', facts: ['Flo boit du thé', 'b', 'c'] });
  assert.deepEqual(takeFacts('Voilà.\n```json\n{"remember": ["a"]}\n```\n'), { answer: 'Voilà.', facts: ['a'] });
  // Anything else stays in the answer.
  for (const s of ['Rien.', '', 'Le champ "remember" existe.', '{"remember": ["a"]} et la suite', '{"remember": ["a"], "status": "done"}', '{"remember": "a"}', '{"remember": [']) {
    assert.deepEqual(takeFacts(s), { answer: s, facts: [] }, s);
  }
});

test('scheduled answers: to see until opened, the latest ones kept, the date unchanged', () => {
  const store = new ConversationStore(tmp());
  const add = (prompt, { status = 'ok', scheduled = { bot: 'coach', id: 'pause' }, unread = true, turns = 1 } = {}) => {
    const c = store.create('/x');
    if (scheduled) c.scheduled = scheduled;
    if (unread) c.unread = true;
    for (let i = 0; i < turns; i++) c.turns.push({ prompt, agent: 'claude', label: 'Claude', answer: 'a', status });
    store.save(c);
    return c;
  };
  const mine = add('la mienne', { scheduled: null });
  const ok = add('rappel');
  add('panne', { status: 'error' });
  const by = (title) => store.list().find((c) => c.title === title);
  assert.deepEqual([by('la mienne').toSee, by('rappel').toSee, by('rappel').failed, by('panne').failed, by('rappel').scheduled], [false, true, false, true, 'coach/pause']);
  const date = by('rappel').updatedAt;
  delete ok.unread;
  store.keep(ok);
  assert.deepEqual([by('rappel').toSee, by('rappel').updatedAt], [false, date]);
  // Only the latest ones of a schedule; never the user's, nor one that was answered.
  const answered = add('répondue', { turns: 2 });
  for (let i = 0; i < 14; i++) add('r' + i);
  add('autre', { scheduled: { bot: 'coach', id: 'autre' } });
  store.pruneScheduled('coach/pause');
  const left = store.list();
  assert.equal(left.filter((c) => c.scheduled === 'coach/pause' && c.turns === 1).length, 10);
  assert.ok(store.exists(mine.id) && store.exists(answered.id) && by('autre'));
  assert.equal(store.exists('../x'), false);
});

test('tray: scheduled answers to see', () => {
  const m = trayModel({ toSee: 2 });
  assert.equal(m.tooltip, 'Aska · 2 scheduled answers to see');
  assert.equal(m.items[1].id, 'inbox');
  assert.ok(!trayModel({}).items.some((i) => i.id === 'inbox'));
});

// ---------- ticket 26: settings, "run now", /schedule, aska --help ----------

const { saveSchedules, parseCommand } = require('../src/main/schedules');

test('schedules: saved by the settings, the unusable ones of the file kept', () => {
  const checkDir = (d) => ({ path: d });
  const before = [{ id: 'old', when: 'daily 08:00', prompt: 'x' }, { id: 'bad', when: 'now', prompt: 'x' }];
  const r = saveSchedules([
    { id: 'old', when: 'daily 9:00', prompt: ' Bonjour ', enabled: false },
    { when: 'every 2h', prompt: 'Prévois la pause', enabled: true },
    { when: 'every 4h', prompt: 'Prévois la pause', enabled: true },
    { when: 'every 4h', prompt: '???', enabled: true },
  ], before, { checkDir });
  assert.deepEqual(r.list, [
    { id: 'old', when: 'daily 09:00', prompt: 'Bonjour', enabled: false },
    { id: 'prevois-la-pause', when: 'every 2h', prompt: 'Prévois la pause' },
    { id: 'prevois-la-pause-2', when: 'every 4h', prompt: 'Prévois la pause' },
    { id: 'action', when: 'every 4h', prompt: '???' },
    { id: 'bad', when: 'now', prompt: 'x' },
  ]);
  assert.match(saveSchedules([{ when: 'daily 09:00', prompt: '' }], [], { checkDir }).error, /1 to 4000 characters/);
  assert.match(saveSchedules('x', [], { checkDir }).error, /must be a list/);
  // Through saveBot: nothing written when one is refused; emptied, the field goes away.
  const dir = path.join(tmp(), 'coach');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'bot.json');
  fs.writeFileSync(file, JSON.stringify({ agent: 'claude', label: 'Coach' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'x', { mode: 0o600 });
  const { agents } = resolveAgents({});
  assert.match(saveBot(dir, { schedules: [{ when: 'every 5m', prompt: 'x' }] }, { agents }).errors.schedules, /not understood/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schedules, undefined);
  assert.deepEqual(saveBot(dir, { schedules: [{ when: 'every 1h', prompt: 'x', enabled: true }] }, { agents }), {});
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).schedules, [{ id: 'action', when: 'every 1h', prompt: 'x' }]);
  assert.deepEqual(saveBot(dir, { schedules: [] }, { agents }), {});
  assert.ok(!('schedules' in JSON.parse(fs.readFileSync(file, 'utf8'))));
});

test('schedules: the /schedule command', () => {
  assert.deepEqual(parseCommand('@Coach weekdays 9:00 Rappelle-moi  ma pause'), { botId: 'coach', when: 'weekdays 09:00', prompt: 'Rappelle-moi ma pause' });
  assert.deepEqual(parseCommand('every 2h bois'), { botId: null, when: 'every 2h', prompt: 'bois' });
  for (const s of ['', '@coach', '@coach daily 09:00', 'demain 09:00 x', 'every 5m x', null]) assert.equal(parseCommand(s), null, String(s));
});

test('scheduler: "run now" does not change its times, and follows the limits', async () => {
  let room = 4;
  const x = item('nine', 'daily 09:00');
  const { s, runs, clock } = simulated([x], { room: () => room });
  s.tick();
  const next = s.next('coach', x.schedule);
  assert.deepEqual(s.runNow(x.bot, x.schedule), {});
  assert.deepEqual(s.runNow(x.bot, x.schedule), { error: 'busy' });
  assert.equal(s.next('coach', x.schedule), next);
  room = 0;
  assert.deepEqual(s.runNow(x.bot, { ...x.schedule, id: 'other' }), { error: 'full' });
  room = 4;
  runs[0].end();
  await settle();
  clock.now = at('2026-12-01T09:00:05');
  assert.deepEqual(s.tick(), ['coach/nine'], 'still runs at its time');
});

test('aska --help: the scheduled requests turned on', () => {
  const { execFileSync } = require('child_process');
  const { paths } = require('../src/main/config');
  const home = tmp();
  const env = { ...process.env, NO_COLOR: '1', LC_ALL: 'en_US.UTF-8', ...(POSIX ? { HOME: home } : { USERPROFILE: home, APPDATA: path.join(home, 'R'), LOCALAPPDATA: path.join(home, 'L') }) };
  for (const k of Object.keys(env)) if (/^XDG_/.test(k)) delete env[k];
  const dir = path.join(paths(env, home).bots, 'coach');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'x', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ agent: 'claude', schedules: [{ id: 'a', when: 'weekdays 10:30', prompt: 'Break time' }, { id: 'b', when: 'every 2h', prompt: 'Never', enabled: false }] }), { mode: 0o600 });
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), '--help'], { env, encoding: 'utf8' });
  assert.match(out, /Scheduled requests\n +@coach +weekdays 10:30 +Break time/);
  assert.ok(!out.includes('Never'));
});
