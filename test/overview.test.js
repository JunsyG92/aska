'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { upcoming, results, UPCOMING_MAX, RESULTS_MAX } = require('../src/main/overview');

test('dashboard: what comes next, soonest first, without what has no time', () => {
  const item = (bot, id, prompt = 'p') => ({ bot: { id: bot, label: bot.toUpperCase() }, schedule: { id, when: 'daily 09:00', prompt } });
  const at = { a: 3000, b: 1000, c: null };
  const list = upcoming([item('a', 'x', 'y'.repeat(300)), item('b', 'x'), item('c', 'x')], (bot) => at[bot.id]);
  assert.deepEqual(list.map((x) => x.bot), ['b', 'a']);
  assert.deepEqual(list[0], { bot: 'b', label: 'B', id: 'x', when: 'daily 09:00', text: 'p', at: new Date(1000).toISOString() });
  assert.equal(list[1].text.length, 200);
  assert.equal(upcoming(Array.from({ length: 50 }, (_, i) => item('b', 's' + i)), () => 1).length, UPCOMING_MAX);
});

test('dashboard: what is done, what is to see first', () => {
  const conv = (id, updatedAt, more = {}) => ({ id, title: 'T ' + id, updatedAt, scheduled: 'coach/' + id, ...more });
  const task = (id, status, updatedAt, more = {}) => ({ id, goal: 'G ' + id, status, updatedAt, subtasks: [{ status: 'done', botId: 'trad' }, { status: 'done', botId: 'trad' }], ...more });
  const list = results(
    [conv('c1', '2026-12-01', { stopped: true }), conv('c2', '2026-11-01', { toSee: true, failed: true }), { id: 'chat', title: 'x', updatedAt: '2026-12-02' }],
    [task('t1', 'done', '2026-12-03'), task('t2', 'running', '2026-12-04'), task('t3', 'ready', '2026-12-04'), task('t4', 'done', '2026-10-01', { proposal: {} }), task('t5', 'done', '2026-09-01', { subtasks: [{ status: 'failed' }] }), task('t6', 'stopped', '2026-08-01')],
    (id) => id.toUpperCase()
  );
  assert.deepEqual(list.map((x) => [x.id, x.status, x.toSee]), [
    ['c2', 'failed', true], ['t4', 'review', true], ['t1', 'done', false], ['c1', 'stopped', false], ['t5', 'failed', false], ['t6', 'stopped', false],
  ]);
  assert.deepEqual(list[2].bots, ['trad'], 'the bots of a task');
  assert.deepEqual([list[0].kind, list[0].bot, list[0].label], ['schedule', 'coach', 'COACH']);
  assert.equal(results(Array.from({ length: 60 }, (_, i) => conv('c' + i, '2026')), [], (x) => x).length, RESULTS_MAX);
});
