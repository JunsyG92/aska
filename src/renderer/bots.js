'use strict';
// Bots mode: what the bots do, apart from the chat. A side panel (sections,
// then the bots) and the section shown next to it. Built without innerHTML;
// nothing is granted here: the main process checks everything again.

(function () {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  let nav = null;
  let opts = {};
  let section = 'dashboard'; // 'dashboard' | 'tasks' | 'schedules' | 'bot:<id>'
  let running = []; // what runs now: [{ kind, id, n?, bot, label, text, since }]

  const t = (k, p) => opts.t(k, p);

  function entry(text, { key, count = 0, current = false, onClick }) {
    const b = el('button', 'bm-entry');
    b.type = 'button';
    b.dataset.key = key;
    if (current) b.setAttribute('aria-current', 'page');
    b.append(el('span', 'bm-name', text));
    if (count) b.append(el('span', 'bm-count', String(count)));
    b.addEventListener('click', onClick);
    return b;
  }

  function botEntry(b) {
    const busy = running.some((r) => r.bot === b.id);
    const e = entry(b.label, { key: `bot:${b.id}`, current: section === `bot:${b.id}`, onClick: () => open(`bot:${b.id}`) });
    const img = el('img', 'bm-av');
    img.alt = '';
    img.src = b.image || window.AskaAvatar.avatarDataUrl(b.label, { ...b.avatar, color: b.color });
    e.prepend(img);
    if (busy) {
      const dot = el('span', 'bm-dot');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', t('botsMode.working'));
      e.append(dot);
    }
    return e;
  }

  function render() {
    if (!nav) return;
    const focused = document.activeElement && nav.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const tasks = new Set(running.filter((r) => r.kind === 'task').map((r) => r.id)).size;
    const list = el('div', 'bm-list');
    list.append(
      entry(t('botsMode.dashboard'), { key: 'dashboard', count: opts.toSee(), current: section === 'dashboard', onClick: () => open('dashboard') }),
      entry(t('botsMode.tasks'), { key: 'tasks', count: tasks, current: section === 'tasks', onClick: () => open('tasks') }),
      entry(t('settings.bots.schedules'), { key: 'schedules', current: section === 'schedules', onClick: () => open('schedules') }),
      entry(t('botsMode.newTask'), { key: 'new-task', onClick: () => { open('tasks').then(() => window.AskaTasks.create()); } })
    );
    const title = el('div', 'bm-title', t('botsMode.bots'));
    title.id = 'bm-bots-title';
    const bots = el('div', 'bm-list bm-bots');
    bots.setAttribute('role', 'group');
    bots.setAttribute('aria-labelledby', title.id);
    for (const b of opts.bots()) bots.append(botEntry(b));
    nav.replaceChildren(list, title, bots);
    const again = focused ? [...nav.querySelectorAll('.bm-entry')].find((x) => x.dataset.key === focused) : null;
    if (again) again.focus({ preventScroll: true });
  }

  function init(navEl, o) {
    nav = navEl;
    opts = o;
  }

  async function open(s = section) {
    section = s;
    opts.onSection(section);
    render();
    if (section === 'tasks') await window.AskaTasks.open();
    else await window.AskaDashboard.open(section);
  }

  /** What runs now changed (aska:bots). */
  function onRunning(list) {
    running = Array.isArray(list) ? list : [];
    render();
    window.AskaDashboard.changed();
  }

  /** Esc: one step back in the section shown, then the chat. */
  function requestClose() {
    if (section === 'tasks') return window.AskaTasks.requestClose();
    opts.onClose();
    return true;
  }

  window.AskaBots = { init, open, onRunning, render, requestClose };
})();
