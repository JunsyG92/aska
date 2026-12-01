'use strict';
// What the dashboard of the Bots mode shows beside what runs: what comes next
// and what is done. Pure functions: main.js gives them what it knows.

const UPCOMING_MAX = 20;
const RESULTS_MAX = 30;

/**
 * The next runs of the schedules turned on, soonest first.
 * items: [{ bot, schedule }]; nextOf(bot, schedule) -> ms or null.
 */
function upcoming(items, nextOf) {
  return items
    .map(({ bot, schedule }) => ({ bot: bot.id, label: bot.label, id: schedule.id, when: schedule.when, text: schedule.prompt.slice(0, 200), at: nextOf(bot, schedule) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at)
    .slice(0, UPCOMING_MAX)
    .map((x) => ({ ...x, at: new Date(x.at).toISOString() }));
}

/**
 * What is done: the answers of the schedules and the tasks over, or waiting for
 * a review; what is to see first, then the latest.
 */
function results(conversations, tasks, labelOf) {
  const list = [];
  for (const c of conversations) {
    if (!c.scheduled) continue;
    const bot = c.scheduled.split('/')[0];
    list.push({ kind: 'schedule', id: c.id, bot, label: labelOf(bot), text: c.title, at: c.updatedAt, toSee: c.toSee === true, status: c.failed ? 'failed' : c.stopped ? 'stopped' : 'done' });
  }
  for (const x of tasks) {
    const review = !!x.proposal;
    if (!review && x.status !== 'done' && x.status !== 'stopped') continue;
    const failed = x.subtasks.some((s) => s.status === 'failed' || s.status === 'check');
    list.push({ kind: 'task', id: x.id, bot: null, bots: [...new Set(x.subtasks.map((s) => s.botId).filter(Boolean))], label: null, text: x.goal.slice(0, 200), at: x.updatedAt, toSee: review, status: review ? 'review' : x.status === 'stopped' ? 'stopped' : failed ? 'failed' : 'done' });
  }
  return list.sort((a, b) => Number(b.toSee) - Number(a.toSee) || String(b.at).localeCompare(String(a.at))).slice(0, RESULTS_MAX);
}

module.exports = { upcoming, results, UPCOMING_MAX, RESULTS_MAX };
