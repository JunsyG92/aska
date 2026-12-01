'use strict';
// Dashboard of the Bots mode: what the bots do, will do, and have done. Live:
// read again when the main process says something changed, never polled.
// Built without innerHTML: the requests and answers shown are plain text.

(function () {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  let root = null;
  let opts = {};
  let data = { running: [], upcoming: [], results: [] };
  let seq = 0;
  let due = null; // one read for changes that come together
  let clock = null;
  let error = '';

  const t = (k, p) => opts.t(k, p);

  function elapsed(since) {
    const sec = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 1000));
    if (!Number.isFinite(sec)) return '';
    return sec < 60 ? `${sec} s` : sec < 3600 ? `${Math.floor(sec / 60)} min` : `${Math.floor(sec / 3600)} h ${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`;
  }

  // "10:30" today, else "Tue 10:30" within a week, else "8 Dec".
  function moment(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const days = Math.abs(new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000;
    const time = { hour: '2-digit', minute: '2-digit' };
    return d.toLocaleString(t('locale'), days < 0.5 ? time : days < 6.5 ? { weekday: 'short', ...time } : { day: 'numeric', month: 'short' });
  }

  function avatar(x) {
    const b = opts.bots().find((y) => y.id === x.bot);
    const img = el('img', 'bm-av');
    img.alt = '';
    img.src = (b && b.image) || window.AskaAvatar.avatarDataUrl((b && b.label) || x.label || '?', b ? { ...b.avatar, color: b.color } : {});
    return img;
  }

  // One line: who, what, when, and its button. A click on it opens it.
  function row(x, { time, badge, open, stop, key }) {
    const li = el('li', 'bd-row');
    li.dataset.kind = x.kind || 'upcoming';
    const main = el(open ? 'button' : 'div', 'bd-main');
    if (open) {
      main.type = 'button';
      main.dataset.key = `${key}:open`;
      main.addEventListener('click', open);
    }
    if (x.label) main.append(avatar(x), el('b', 'bd-who', x.label));
    main.append(el('span', 'bd-text', x.text));
    if (badge) main.append(el('span', `tk-status ${badge.cls}`, badge.text));
    main.append(time);
    li.append(main);
    if (stop) {
      const b = el('button', 'set-btn small', t('dashboard.stop'));
      b.type = 'button';
      b.dataset.key = `${key}:stop`;
      b.setAttribute('aria-label', t('dashboard.stopOne', { who: x.label || x.text }));
      b.addEventListener('click', async () => {
        b.disabled = true;
        const r = await stop();
        error = (r && r.error) || '';
        load();
      });
      li.append(b);
    }
    return li;
  }

  function block(title, rows, empty, hint) {
    const s = el('section', 'bd-block');
    s.append(el('h3', 'set-title', title));
    if (hint) s.append(el('p', 'set-hint', hint));
    if (!rows.length) s.append(el('p', 'bd-empty', empty));
    else {
      const ul = el('ul', 'bd-list');
      ul.append(...rows);
      s.append(ul);
    }
    return s;
  }

  function render() {
    if (!root) return;
    const focused = document.activeElement && root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const scroll = root.scrollTop;
    const running = data.running.map((x) => {
      const time = el('span', 'bd-time', elapsed(x.since));
      time.dataset.since = x.since;
      return row(x, {
        key: `${x.kind}/${x.id}/${x.n || ''}`,
        time,
        open: x.kind === 'tab' ? () => opts.onTab(x.id) : x.kind === 'task' ? () => opts.onTask(x.id) : null,
        stop: () => (x.kind === 'tab' ? opts.api.cancel(x.id) : x.kind === 'task' ? opts.api.cancelTask(x.id, x.n) : opts.api.cancelSchedule(x.id)),
      });
    });
    const next = data.upcoming.map((x) => row(x, { key: `next/${x.bot}/${x.id}`, time: el('span', 'bd-time', moment(x.at)) }));
    const done = data.results.map((x) =>
      row(x, {
        key: `${x.kind}/${x.id}`,
        time: el('span', 'bd-time', moment(x.at)),
        badge: { cls: x.status === 'review' ? 'check' : x.status, text: x.toSee && x.status === 'done' ? t('dashboard.toSee') : t(`dashboard.status.${x.status}`) },
        open: () => (x.kind === 'task' ? opts.onTask(x.id) : opts.onConversation(x.id)),
      })
    );
    const parts = [];
    if (error) parts.push(el('div', 'set-error', error));
    parts.push(
      block(t('dashboard.running'), running, t('dashboard.noneRunning')),
      block(t('dashboard.upcoming'), next, t('dashboard.noneUpcoming'), next.length ? t('dashboard.upcomingHint') : ''),
      block(t('dashboard.results'), done, t('dashboard.noneResults'))
    );
    root.replaceChildren(...parts);
    root.scrollTop = scroll;
    const again = focused ? [...root.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focused) : null;
    if (again) again.focus({ preventScroll: true });
    clearInterval(clock);
    clock = running.length ? setInterval(tick, 1000) : null;
  }

  // The time of what runs: only its text changes.
  function tick() {
    if (!root || root.hidden || document.hidden) return;
    for (const n of root.querySelectorAll('[data-since]')) n.textContent = elapsed(n.dataset.since);
  }

  async function load() {
    const mine = ++seq;
    const r = await opts.api.botsOverview();
    if (mine !== seq || !r) return; // a newer read
    data = r;
    render();
  }

  function init(rootEl, o) {
    root = rootEl;
    opts = o;
  }

  async function open() {
    error = '';
    await load();
    if (!root.hidden) root.focus({ preventScroll: true });
  }

  /** Something changed: read again, once, if it is in view. */
  function changed() {
    if (!root || root.hidden || due) return;
    due = setTimeout(() => {
      due = null;
      if (!root.hidden) load();
    }, 150);
  }

  function close() {
    clearInterval(clock);
    clock = null;
  }

  window.AskaDashboard = { init, open, changed, close };
})();
