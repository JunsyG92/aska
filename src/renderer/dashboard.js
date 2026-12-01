'use strict';
// Dashboard of the Bots mode: what the bots do, will do, and have done; the
// same for one bot; and the schedules of all of them, edited as in the
// settings. Live: read again when the main process says something changed,
// never polled.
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
  let page = 'dashboard'; // 'dashboard' | 'schedules' | 'bot:<id>'
  let list = []; // the bots as the settings know them (schedules…)
  const drafts = new Map(); // bot id -> { saved, schedules, error, message }, until saved or undone
  let added = null; // bot without schedules to which one is being added
  let live = null; // what is read again by itself: the rest keeps what is being typed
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

  // ---------- what runs, comes up, is done: all of it, or of one bot ----------

  function liveBlocks(bot) {
    const of = (xs) => (bot ? xs.filter((x) => x.bot === bot || (x.bots || []).includes(bot)) : xs);
    const running = of(data.running).map((x) => {
      const time = el('span', 'bd-time', elapsed(x.since));
      time.dataset.since = x.since;
      return row(x, {
        key: `${x.kind}/${x.id}/${x.n || ''}`,
        time,
        open: x.kind === 'tab' ? () => opts.onTab(x.id) : x.kind === 'task' ? () => opts.onTask(x.id) : null,
        stop: () => (x.kind === 'tab' ? opts.api.cancel(x.id) : x.kind === 'task' ? opts.api.cancelTask(x.id, x.n) : opts.api.cancelSchedule(x.id)),
      });
    });
    const next = of(data.upcoming).map((x) => row(x, { key: `next/${x.bot}/${x.id}`, time: el('span', 'bd-time', moment(x.at)) }));
    const done = of(data.results).map((x) =>
      row(x, {
        key: `${x.kind}/${x.id}`,
        time: el('span', 'bd-time', moment(x.at)),
        badge: { cls: x.status === 'review' ? 'check' : x.status, text: x.toSee && x.status === 'done' ? t('dashboard.toSee') : t(`dashboard.status.${x.status}`) },
        open: () => (x.kind === 'task' ? opts.onTask(x.id) : opts.onConversation(x.id)),
      })
    );
    return [
      ...(error ? [el('div', 'set-error', error)] : []),
      block(t('dashboard.running'), running, t(bot ? 'dashboard.notRunning' : 'dashboard.noneRunning')),
      block(t('dashboard.upcoming'), next, t('dashboard.noneUpcoming'), next.length ? t('dashboard.upcomingHint') : ''),
      block(t('dashboard.results'), done, t('dashboard.noneResults')),
    ];
  }

  function renderLive() {
    if (!live || !live.isConnected) return;
    const focused = live.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const scroll = root.scrollTop;
    live.replaceChildren(...liveBlocks(page.startsWith('bot:') ? page.slice(4) : null));
    root.scrollTop = scroll;
    const again = focused ? [...live.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focused) : null;
    if (again) again.focus({ preventScroll: true });
    clearInterval(clock);
    clock = live.querySelector('[data-since]') ? setInterval(tick, 1000) : null;
  }

  // ---------- schedules: the form of the settings, saved bot by bot ----------

  const isDirty = (d) => JSON.stringify(d.schedules) !== d.saved;
  function draftOf(b) {
    const now = window.AskaSettings.botSchedules(b);
    const d = drafts.get(b.id);
    if (d && isDirty(d)) return d;
    const fresh = { saved: JSON.stringify(now), schedules: now, error: '', message: (d && d.message) || { text: '', kind: '' } };
    drafts.set(b.id, fresh);
    return fresh;
  }

  function schedulesOf(b) {
    const holder = el('div', 'bd-schedules');
    holder.dataset.bot = b.id;
    let bot = b;
    const draw = () => {
      const active = holder.contains(document.activeElement) ? document.activeElement : null;
      const key = active && (active.dataset.focusKey || (active.dataset.action && `action:${active.dataset.action}`));
      const d = draftOf(bot);
      const say = el('span', 'set-message', d.message.text);
      say.dataset.kind = d.message.kind;
      say.setAttribute('role', 'status');
      const setMessage = (text, kind = '') => {
        d.message = { text, kind };
        say.textContent = text;
        say.dataset.kind = kind;
      };
      const box = window.AskaSettings.schedulesBox(bot, d, { api: opts.api, root: holder, render: draw, setMessage });
      const bar = el('div', 'set-inline wrap bd-save');
      const save = el('button', 'set-btn small primary', t('settings.save'));
      const undo = el('button', 'set-btn small', t('dashboard.undo'));
      for (const x of [save, undo]) x.type = 'button';
      save.dataset.action = 'schedules-save';
      undo.dataset.action = 'schedules-undo';
      const sync = () => {
        save.disabled = !isDirty(d);
        undo.hidden = !isDirty(d);
      };
      save.addEventListener('click', async () => {
        save.disabled = true;
        const r = await opts.api.saveBot(bot.id, { schedules: d.schedules });
        if (r.errors) {
          d.error = Object.values(r.errors)[0];
          return draw();
        }
        list = r.bots;
        drafts.delete(bot.id);
        bot = list.find((x) => x.id === bot.id && x.enabled !== false) || bot;
        draftOf(bot).message = { text: t('dashboard.saved'), kind: 'ok' };
        opts.onSaved(r.state);
        draw();
        load();
      });
      undo.addEventListener('click', () => {
        drafts.delete(bot.id);
        draw();
      });
      holder.oninput = sync;
      holder.onchange = sync;
      sync();
      bar.append(save, undo, say);
      holder.replaceChildren(box, ...(d.error ? [el('div', 'set-error', d.error)] : []), bar);
      const again = key && (key.startsWith('action:') ? holder.querySelector(`[data-action="${key.slice(7)}"]`) : holder.querySelector(`[data-focus-key="${key}"]`));
      if (again) again.focus({ preventScroll: true });
    };
    draw();
    return holder;
  }

  function schedulesPage() {
    const on = list.filter((b) => b.enabled !== false);
    const shown = on.filter((b) => (b.schedules || []).length || b.id === added || (drafts.has(b.id) && isDirty(drafts.get(b.id))));
    const parts = [el('h3', 'set-title', t('settings.bots.schedules')), el('p', 'set-hint', t('settings.bots.schedulesHint'))];
    for (const b of shown) {
      const s = el('section', 'bd-block');
      const head = el('div', 'bd-head');
      head.append(avatar({ bot: b.id, label: b.label }), el('b', 'bd-who', b.label));
      s.append(head, schedulesOf(b));
      parts.push(s);
    }
    const rest = on.filter((b) => !shown.includes(b));
    if (rest.length) {
      const pick = el('select', 'set-select');
      pick.dataset.focusKey = 'schedule-bot';
      pick.setAttribute('aria-label', t('dashboard.addFor'));
      const none = el('option', null, t('dashboard.addFor'));
      none.value = '';
      pick.append(none);
      for (const b of rest) {
        const o = el('option', null, b.label);
        o.value = b.id;
        pick.append(o);
      }
      pick.addEventListener('change', () => {
        added = pick.value || null;
        render();
        const add = added && root.querySelector(`.bd-schedules[data-bot="${added}"] [data-action="schedule-add"]`);
        if (add) add.click();
      });
      parts.push(pick);
    }
    return parts;
  }

  // ---------- one bot ----------

  function botPage(id) {
    const b = list.find((x) => x.id === id && x.enabled !== false);
    if (!b) return null;
    const head = el('div', 'bd-head');
    const title = el('div', 'bd-bot');
    title.append(el('h3', 'bd-name', b.label), el('div', 'bd-facts', [`@${b.id}`, b.runsOn, opts.modeLabel(b.maxMode), b.description].filter(Boolean).join(' · ')));
    if (b.fallbackFor) title.append(el('div', 'set-hint', t('settings.bots.fallback', { agent: b.fallbackFor, current: b.runsOn })));
    const btn = (text, action, onClick) => {
      const x = el('button', 'set-btn small', text);
      x.type = 'button';
      x.dataset.action = action;
      x.addEventListener('click', onClick);
      return x;
    };
    head.append(avatar({ bot: b.id, label: b.label }), title, btn(t('dashboard.chat'), 'bot-chat', () => opts.onChat(b.id)), btn(t('dashboard.settings'), 'bot-settings', () => opts.onSettings(b.id)));
    live = el('div', 'bd-live');
    const s = el('section', 'bd-block');
    s.append(el('h3', 'set-title', t('settings.bots.schedules')), el('p', 'set-hint', t('settings.bots.schedulesHint')), schedulesOf(b));
    return [head, live, s];
  }

  function render() {
    if (!root) return;
    live = null;
    clearInterval(clock);
    let parts = page === 'schedules' ? schedulesPage() : page.startsWith('bot:') ? botPage(page.slice(4)) : null;
    if (!parts) {
      // The dashboard; also when the bot shown is gone, or turned off.
      if (page !== 'dashboard') return opts.onGone();
      live = el('div', 'bd-live');
      parts = [live];
    }
    root.replaceChildren(...parts);
    renderLive();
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
    renderLive();
  }

  function init(rootEl, o) {
    root = rootEl;
    opts = o;
  }

  async function open(p = 'dashboard') {
    error = '';
    added = null;
    if (page !== p) root.scrollTop = 0;
    page = p;
    for (const [id, d] of drafts) if (!isDirty(d)) drafts.delete(id); // read again
    const mine = ++seq;
    const [overview, known] = await Promise.all([opts.api.botsOverview(), p === 'dashboard' ? null : opts.api.listBots()]);
    if (mine !== seq || page !== p) return; // another page since
    data = overview;
    if (known) list = known.bots;
    render();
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
