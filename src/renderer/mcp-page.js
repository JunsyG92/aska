'use strict';
// MCP page: every server Aska knows, where it comes from, what it gives the
// agent, and the forms to add, change, hide or remove one. The quick menu
// (Ctrl+I) stays for turning servers on and off in a conversation; this page
// is for managing them. The main process checks everything again
// (aska:mcp-save, see src/main/mcp-store.js). Built without innerHTML.

(function () {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  };
  const button = (cls, text, title) => {
    const b = el('button', cls, text);
    b.type = 'button';
    if (title) {
      b.title = title;
      b.setAttribute('aria-label', title);
    }
    return b;
  };
  const ICONS = {
    plus: 'M8 3.5v9M3.5 8h9',
    refresh: 'M12.6 8a4.6 4.6 0 1 1-1.5-3.4M12.8 3v2.4h-2.4',
    edit: 'M10.6 3.2 12.8 5.4 6 12.2H3.8V10z',
    copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7',
    hide: 'M2 8s2.3-4 6-4 6 4 6 4-2.3 4-6 4-6-4-6-4zM3 13 13 3',
    show: 'M2 8s2.3-4 6-4 6 4 6 4-2.3 4-6 4-6-4-6-4zM8 6.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z',
    trash: 'M3.5 4.5h9M6.5 4.5V3h3v1.5M4.8 4.5l.6 8.5h5.2l.6-8.5',
    back: 'M9.5 3.5 5 8l4.5 4.5',
    chevron: 'M6 4l4 4-4 4',
  };
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', ICONS[name]);
    svg.append(p);
    return svg;
  }
  const iconButton = (name, title, cls = '') => {
    const b = button('mcpp-icon ' + cls, undefined, title);
    b.dataset.act = name;
    b.append(icon(name));
    return b;
  };

  let root = null;
  let opts = {};
  const t = (k, p) => opts.t(k, p);

  let screen = 'list'; // 'list' | 'form'
  let filter = 'all'; // 'all' | 'active' | 'aska' | 'app' | 'cli' | 'hidden'
  let query = '';
  const open = new Set(); // ids of the servers shown in detail
  const details = new Map(); // id -> detail (aska:mcp-detail)
  let confirmRemove = null; // id waiting for a second click
  let banner = { text: '', kind: '' };
  // Form
  let form = null; // see blankForm()
  let formSaved = ''; // the form as opened, to know if it changed
  let formErrors = {};
  let formMsg = { text: '', kind: '' };
  let testResult = null; // { loading } | { tools } | { error }
  let armedClose = false;
  let pasteOpen = false;

  const state = () => opts.state(); // { servers, active, onDemand, errors }
  const tools = () => opts.tools; // shared with the quick menu: id -> { loading } | { tools } | { error }

  // ---------- list ----------

  const isCli = (s) => s.from.some((f) => f !== 'aska' && f !== 'app');
  const FILTERS = {
    all: (s) => !s.hidden,
    active: (s) => state().active.includes(s.id),
    aska: (s) => !s.hidden && s.from.includes('aska'),
    app: (s) => !s.hidden && s.from.includes('app'),
    cli: (s) => !s.hidden && isCli(s),
    hidden: (s) => s.hidden,
  };

  function shown() {
    const q = query.trim().toLowerCase();
    return state().servers.filter(FILTERS[filter]).filter((s) => !q || s.id.includes(q) || s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q) || (s.host || '').includes(q));
  }

  function toolsLine(s) {
    const info = tools().get(s.id);
    if (info && info.loading) return { text: t(s.host ? 'mcp.toolsConnecting' : 'mcp.toolsLoading', { name: s.name }) };
    if (info && info.error) return { text: info.error, cls: 'err' };
    if (info && info.tools) {
      const read = info.tools.filter((x) => x.read);
      const confirm = info.tools.filter((x) => x.confirm);
      if (!read.length && !confirm.length) return { text: t('mcp.toolsNone', { name: s.name }), cls: 'err' };
      const summary = t('mcp.toolsSummary', { read: read.length, total: info.tools.length, names: read.map((x) => x.name).join(', ') });
      return { text: confirm.length ? `${summary} · ${t('mcp.confirm', { names: confirm.map((x) => x.name).join(', ') })}` : summary };
    }
    return null;
  }

  async function loadTools(id, again) {
    const info = tools().get(id);
    if (!again && info && (info.loading || info.tools)) return;
    tools().set(id, { loading: true });
    render();
    const res = await opts.api.mcpTools(id);
    tools().set(id, res.error ? { error: res.error } : { tools: res.tools || [] });
    render();
  }

  async function loadDetail(id) {
    const d = await opts.api.mcpDetail(id);
    if (d && !d.error) details.set(id, d);
    render();
  }

  function toggleOpen(id) {
    if (open.has(id)) open.delete(id);
    else {
      open.add(id);
      loadDetail(id);
      loadTools(id);
    }
    render();
  }

  function setBanner(text, kind = '') {
    banner = { text, kind };
  }

  // Result of a change made in the main process: new state, or an error.
  function after(res, okText) {
    if (!res) return false;
    if (res.mcp || res.agents) opts.onState(res);
    if (res.error) {
      setBanner(res.error, 'err');
      render();
      return false;
    }
    if (okText) setBanner(okText, 'ok');
    details.clear();
    for (const id of open) loadDetail(id);
    render();
    return true;
  }

  async function turn(s, on) {
    const res = await opts.api.setMcp(s.id, on);
    opts.onState(res);
    setBanner(res.error || t(on ? 'mcp.turnedOn' : 'mcp.turnedOff', { name: s.name }), res.error ? 'err' : 'ok');
    render();
  }

  async function hide(s, hidden) {
    after(await opts.api.hideMcp(s.id, hidden), t(hidden ? 'mcpPage.hidden' : 'mcpPage.shownAgain', { name: s.name }));
  }

  async function remove(s) {
    if (confirmRemove !== s.id) {
      confirmRemove = s.id;
      render();
      setTimeout(() => {
        if (confirmRemove === s.id) {
          confirmRemove = null;
          render();
        }
      }, 4000);
      return false;
    }
    confirmRemove = null;
    tools().delete(s.id);
    open.delete(s.id);
    return after(await opts.api.removeMcp(s.id), t('mcpPage.removed', { name: s.name }));
  }

  async function copyToEdit(s) {
    const res = await opts.api.copyMcp(s.id);
    if (!after(res, t('mcpPage.copied', { name: s.name }))) return;
    if (res.id) await edit(res.id);
  }

  function badge(text, cls = '') {
    return el('span', 'mcpp-badge ' + cls, text);
  }

  function card(s) {
    const on = state().active.includes(s.id);
    const c = el('article', 'mcpp-card' + (on ? ' on' : '') + (s.hidden ? ' is-hidden' : '') + (open.has(s.id) ? ' open' : ''));
    c.dataset.id = s.id;

    const head = el('div', 'mcpp-card-head');
    const sw = el('input', 'set-switch');
    sw.type = 'checkbox';
    sw.checked = on;
    sw.disabled = s.hidden;
    sw.title = s.hidden ? t('mcpPage.hiddenNoUse') : t('mcp.toggleTitle');
    sw.setAttribute('aria-label', t('mcpPage.useHere', { name: s.name }));
    sw.addEventListener('change', () => turn(s, sw.checked));

    const exp = button('mcpp-title', undefined, t('mcpPage.details'));
    exp.setAttribute('aria-expanded', String(open.has(s.id)));
    const chev = icon('chevron');
    chev.classList.add('mcpp-chev');
    exp.append(chev, el('b', null, s.name));
    exp.addEventListener('click', () => toggleOpen(s.id));

    const badges = el('span', 'mcpp-badges');
    for (const f of s.from) badges.append(badge(t('mcp.from.' + f), 'from-' + f));
    badges.append(badge(s.host ? t('mcpPage.remoteAt', { host: s.host }) : t('mcpPage.local'), s.host ? 'remote' : 'local'));
    if (s.hidden) badges.append(badge(t('mcpPage.hiddenBadge'), 'warn'));
    if (on) badges.append(badge(t('mcpPage.inUse'), 'ok'));

    const actions = el('span', 'mcpp-actions');
    if (s.editable) {
      const e = iconButton('edit', t('mcpPage.edit'));
      e.addEventListener('click', () => edit(s.id));
      actions.append(e);
    } else {
      const e = iconButton('copy', t('mcpPage.copyToEdit'));
      e.addEventListener('click', () => copyToEdit(s));
      actions.append(e);
    }
    if (s.from.some((f) => f !== 'aska')) {
      const h = iconButton(s.hidden ? 'show' : 'hide', t(s.hidden ? 'mcpPage.show' : 'mcpPage.hide'));
      h.addEventListener('click', () => hide(s, !s.hidden));
      actions.append(h);
    }
    if (s.editable) {
      const confirming = confirmRemove === s.id;
      const d = confirming ? button('set-btn small danger', t('mcpPage.confirmRemove')) : iconButton('trash', t('mcpPage.remove'), 'danger');
      d.dataset.act = 'trash';
      d.addEventListener('click', () => remove(s));
      actions.append(d);
    }
    head.append(sw, exp, badges, actions);

    const line = toolsLine(s);
    const sub = el('div', 'mcpp-sub' + (line && line.cls ? ' ' + line.cls : ''), line ? line.text : s.description || (s.host ? t('mcp.remote', { host: s.host }) : t('mcpPage.noDescription')));
    c.append(head, sub);
    if (open.has(s.id)) c.append(detail(s));
    return c;
  }

  function kv(label, value, mono) {
    const row = el('div', 'mcpp-kv');
    row.append(el('span', 'mcpp-k', label));
    const v = el(mono ? 'code' : 'span', 'mcpp-v', value);
    row.append(v);
    return row;
  }

  function detail(s) {
    const box = el('div', 'mcpp-detail');
    const d = details.get(s.id);
    if (d) {
      const conn = el('div', 'mcpp-conn');
      if (d.url) {
        conn.append(kv(t('mcpPage.url'), d.url, true));
        conn.append(kv(t('mcpPage.transport'), t('mcpPage.transports.' + (d.transport === 'stdio' ? 'auto' : d.transport))));
        if (d.headerNames.length) conn.append(kv(t('mcpPage.headers'), t('mcpPage.namesOnly', { names: d.headerNames.join(', ') })));
      } else {
        conn.append(kv(t('mcpPage.command'), [d.command, ...d.args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '), true));
        if (d.cwd) conn.append(kv(t('mcpPage.cwd'), d.cwd, true));
        if (d.envNames.length) conn.append(kv(t('mcpPage.env'), t('mcpPage.namesOnly', { names: d.envNames.join(', ') })));
      }
      for (const f of d.files) if (f.file) conn.append(kv(t('mcpPage.from', { where: t('mcp.from.' + f.from) }), f.file, true));
      box.append(conn);
    }
    const info = tools().get(s.id);
    const th = el('div', 'mcpp-tools-head');
    th.append(el('span', 'set-title', t('mcpPage.toolsTitle')));
    const again = button('set-btn small outline', t('mcpPage.readAgain'));
    again.disabled = !!(info && info.loading);
    again.addEventListener('click', () => loadTools(s.id, true));
    th.append(again);
    box.append(th);
    if (!info || info.loading) box.append(el('div', 'mcpp-muted', t(s.host ? 'mcp.toolsConnecting' : 'mcp.toolsLoading', { name: s.name })));
    else if (info.error) box.append(el('div', 'mcpp-muted err', info.error));
    else box.append(toolTable(info.tools));
    return box;
  }

  function toolTable(list) {
    if (!list.length) return el('div', 'mcpp-muted', t('mcpPage.noTools'));
    const ul = el('ul', 'mcpp-tools');
    // Reading tools, then the ones approved call by call, then the ones left out.
    const rank = (x) => (x.read ? 0 : x.confirm ? 1 : 2);
    const sorted = [...list].sort((a, b) => rank(a) - rank(b));
    for (const x of sorted) {
      const li = el('li', x.read ? 'read' : x.confirm ? 'confirm' : 'write');
      const mark = el('span', 'mcpp-mark', x.read ? '✓' : x.confirm ? '?' : '–');
      mark.title = x.read ? t('mcpPage.toolRead') : x.confirm ? t('mcpPage.toolConfirm') : t('mcpPage.toolHidden');
      const name = el('code', null, x.name);
      const tag = x.read ? (x.guessed ? badge(t('mcp.guessed'), 'muted') : null) : x.confirm ? badge(t('mcpPage.confirmTag'), 'remote') : badge(t('mcpPage.writeTag'), 'warn');
      const desc = el('span', 'mcpp-tool-desc', x.description || '');
      li.append(mark, name);
      if (tag) li.append(tag);
      li.append(desc);
      ul.append(li);
    }
    const wrap = el('div');
    const read = list.filter((x) => x.read).length;
    const confirm = list.filter((x) => x.confirm).length;
    wrap.append(el('div', 'mcpp-muted', t('mcpPage.toolsCount', { read, total: list.length }) + (confirm ? ' · ' + t('mcpPage.toolsConfirmCount', { count: confirm }) : '')), ul);
    return wrap;
  }

  function renderList() {
    const st = state();
    const head = el('div', 'mcpp-head');
    const titleBox = el('div', 'mcpp-heading');
    titleBox.append(el('h2', 'mcpp-h', t('mcp.label')));
    const visible = st.servers.filter((s) => !s.hidden).length;
    titleBox.append(el('span', 'mcpp-muted', t('mcpPage.summary', { count: visible, active: st.active.length })));
    const search = el('input', 'mcpp-search');
    search.type = 'search';
    search.placeholder = t('mcp.search');
    search.setAttribute('aria-label', t('mcp.searchLabel'));
    search.value = query;
    search.dataset.focusKey = 'search';
    search.spellcheck = false;
    search.addEventListener('input', () => {
      query = search.value;
      renderBody();
    });
    const add = button('set-btn primary small mcpp-add', undefined, t('mcpPage.addTitle'));
    add.append(icon('plus'), el('span', null, t('mcpPage.add')));
    add.dataset.act = 'add';
    add.addEventListener('click', () => edit(null));
    const refresh = iconButton('refresh', t('mcp.refresh'));
    refresh.addEventListener('click', async () => {
      refresh.classList.add('busy');
      tools().clear();
      details.clear();
      const res = await opts.api.listMcp(true);
      opts.onMcp(res);
      for (const id of open) {
        loadDetail(id);
        loadTools(id);
      }
      setBanner(t('mcpPage.refreshed'), 'ok');
      render();
    });
    head.append(titleBox, search, add, refresh);

    const tabs = el('div', 'set-tabs mcpp-filters');
    tabs.setAttribute('role', 'tablist');
    for (const f of Object.keys(FILTERS)) {
      const n = st.servers.filter(FILTERS[f]).length;
      if (f === 'hidden' && !n && filter !== 'hidden') continue;
      const b = button('set-tab', `${t('mcpPage.filters.' + f)} ${n}`);
      b.setAttribute('role', 'tab');
      b.dataset.filter = f;
      b.setAttribute('aria-selected', String(filter === f));
      b.addEventListener('click', () => {
        filter = f;
        render();
      });
      tabs.append(b);
    }
    const body = el('div', 'mcpp-body');
    body.id = 'mcpp-body';
    const bar = el('div', 'set-actions');
    const msg = el('span', 'set-message', banner.text);
    msg.dataset.kind = banner.kind;
    msg.setAttribute('role', 'status');
    const close = button('set-btn', t('mcpPage.close'));
    close.addEventListener('click', () => opts.onClose());
    bar.append(msg, close);
    root.replaceChildren(head, tabs, body, bar);
    renderBody();
  }

  function renderBody() {
    const body = root.querySelector('#mcpp-body');
    if (!body) return;
    const st = state();
    const list = shown();
    const nodes = [];
    if (st.errors && st.errors.length) {
      const e = el('details', 'mcpp-errors');
      e.append(el('summary', null, t('mcpPage.readErrors', { count: st.errors.length })));
      for (const x of st.errors) e.append(el('div', null, x));
      nodes.push(e);
    }
    if (!opts.agentMcp()) nodes.push(el('div', 'mcpp-note warn', t('mcp.unsupported', { agent: opts.agentName() })));
    if (!list.length) {
      const empty = el('div', 'mcpp-empty');
      empty.append(el('p', null, st.servers.length ? t('mcp.noMatch') : t('mcp.empty')));
      if (!st.servers.length) {
        const add = button('set-btn outline', t('mcpPage.addFirst'));
        add.addEventListener('click', () => edit(null));
        empty.append(add);
      }
      nodes.push(empty);
    } else nodes.push(...list.map(card));
    nodes.push(el('p', 'set-note', filter === 'hidden' ? t('mcpPage.hiddenNote') : t('mcpPage.note')));
    body.replaceChildren(...nodes);
  }

  // ---------- form ----------

  const blankForm = () => ({ original: null, name: '', description: '', type: 'local', command: '', args: [], cwd: '', env: [], url: '', transport: 'auto', headers: [] });
  const snapshot = () => JSON.stringify(form);
  const formDirty = () => screen === 'form' && form && snapshot() !== formSaved;

  async function edit(id) {
    if (id === null) form = blankForm();
    else {
      const d = await opts.api.mcpDetail(id);
      if (!d || d.error || !d.form) {
        setBanner((d && d.error) || t('mcp.unknown', { name: id }), 'err');
        render();
        return;
      }
      form = d.form;
    }
    for (const p of [...form.env, ...form.headers]) if (p.value === null) p.kept = true;
    formSaved = snapshot();
    formErrors = {};
    formMsg = { text: '', kind: '' };
    testResult = null;
    armedClose = false;
    pasteOpen = false;
    screen = 'form';
    render();
    const first = root.querySelector('[data-focus-key="name"]');
    if (first) first.focus();
  }

  function backToList(force) {
    if (!force && formDirty() && !armedClose) {
      armedClose = true;
      setFormMsg(t('settings.unsaved'), 'warn');
      return false;
    }
    screen = 'list';
    form = null;
    armedClose = false;
    render();
    return true;
  }

  function setFormMsg(text, kind = '') {
    formMsg = { text, kind };
    const m = root.querySelector('.mcpp-form-msg');
    if (m) {
      m.textContent = text;
      m.dataset.kind = kind;
    }
  }

  function input(key, { placeholder = '', mono = false, type = 'text' } = {}) {
    const i = el('input', 'mcpp-input' + (mono ? ' mono' : ''));
    i.type = type;
    i.value = form[key];
    i.placeholder = placeholder;
    i.spellcheck = false;
    i.autocomplete = 'off';
    i.dataset.focusKey = key;
    i.addEventListener('input', () => {
      form[key] = i.value;
      armedClose = false;
    });
    return i;
  }

  function row(labelText, control, { hint, error, id } = {}) {
    const r = el('div', 'mcpp-row');
    const lab = el('label', 'mcpp-label', labelText);
    const cid = id || 'mcpp-' + Math.random().toString(36).slice(2, 8);
    if (control.matches && control.matches('input, select, textarea')) {
      control.id = cid;
      lab.htmlFor = cid;
    }
    r.append(lab, control);
    if (hint) r.append(el('div', 'set-hint', hint));
    if (error) r.append(el('div', 'set-error', error));
    return r;
  }

  // env / headers: one row per key, the value hidden; a saved value shows as "kept".
  function pairs(key, { keyPlaceholder, addLabel }) {
    const box = el('div', 'mcpp-pairs');
    form[key].forEach((p, i) => {
      const line = el('div', 'mcpp-pair');
      const k = el('input', 'mcpp-input mono');
      k.value = p.key;
      k.placeholder = keyPlaceholder;
      k.spellcheck = false;
      k.dataset.focusKey = `${key}.${i}.key`;
      k.setAttribute('aria-label', keyPlaceholder);
      k.addEventListener('input', () => {
        p.key = k.value;
        armedClose = false;
      });
      const v = el('input', 'mcpp-input mono');
      v.type = 'password';
      v.autocomplete = 'off';
      v.value = p.value === null ? '' : p.value;
      v.placeholder = p.value === null ? t('mcpForm.kept') : t('mcpForm.value');
      v.dataset.focusKey = `${key}.${i}.value`;
      v.setAttribute('aria-label', t('mcpForm.value'));
      v.addEventListener('input', () => {
        p.value = v.value === '' && p.kept ? null : v.value;
        armedClose = false;
      });
      const x = button('set-chip-x', '×', t('mcpForm.removeRow'));
      x.addEventListener('click', () => {
        form[key].splice(i, 1);
        armedClose = false;
        render();
      });
      line.append(k, v, x);
      box.append(line);
    });
    const add = button('set-btn small outline', '+ ' + addLabel);
    add.dataset.act = 'add-' + key;
    add.addEventListener('click', () => {
      form[key].push({ key: '', value: '' });
      render();
      const f = root.querySelector(`[data-focus-key="${key}.${form[key].length - 1}.key"]`);
      if (f) f.focus();
    });
    box.append(add);
    return box;
  }

  // A JSON config pasted from a server's README: { "mcpServers": { name: {…} } }, { name: {…} } or {…}.
  function importJson(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return t('mcpForm.pasteInvalid', { error: e.message });
    }
    const isEntry = (o) => o && typeof o === 'object' && !Array.isArray(o) && (typeof o.command === 'string' || typeof o.url === 'string' || typeof o.serverUrl === 'string');
    let name = form.name;
    let entry = null;
    if (data && data.mcpServers && typeof data.mcpServers === 'object') data = data.mcpServers;
    if (isEntry(data)) entry = data;
    else if (data && typeof data === 'object') {
      const first = Object.entries(data).find(([, v]) => isEntry(v));
      if (first) [name, entry] = first;
    }
    if (!entry) return t('mcpForm.pasteNothing');
    const map = (m) => (m && typeof m === 'object' && !Array.isArray(m) ? Object.entries(m).filter(([, v]) => typeof v === 'string').map(([key, value]) => ({ key, value })) : []);
    const url = entry.url || entry.serverUrl;
    form = {
      ...form,
      name: name || form.name,
      description: typeof entry.description === 'string' ? entry.description : form.description,
      type: url ? 'remote' : 'local',
      command: typeof entry.command === 'string' ? entry.command : '',
      args: Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : [],
      cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
      env: map(entry.env),
      url: typeof url === 'string' ? url : '',
      transport: entry.type === 'sse' ? 'sse' : entry.type === 'http' || entry.type === 'streamable-http' ? 'http' : 'auto',
      headers: map(entry.headers),
    };
    return null;
  }

  function renderForm() {
    const head = el('div', 'mcpp-head');
    const back = iconButton('back', t('mcpPage.backToList'));
    back.addEventListener('click', () => backToList(false));
    const titleBox = el('div', 'mcpp-heading');
    titleBox.append(el('h2', 'mcpp-h', form.original === null ? t('mcpForm.addTitle') : t('mcpForm.editTitle', { name: form.original })));
    titleBox.append(el('span', 'mcpp-muted', t('mcpForm.subtitle')));
    const paste = button('set-btn small outline', t('mcpForm.paste'));
    paste.dataset.act = 'paste';
    paste.setAttribute('aria-expanded', String(pasteOpen));
    paste.addEventListener('click', () => {
      pasteOpen = !pasteOpen;
      render();
      const a = root.querySelector('.mcpp-paste textarea');
      if (a) a.focus();
    });
    head.append(back, titleBox, paste);

    const body = el('div', 'mcpp-body mcpp-form');
    if (pasteOpen) {
      const box = el('div', 'mcpp-paste');
      const area = el('textarea', 'mcpp-input mono');
      area.rows = 5;
      area.spellcheck = false;
      area.placeholder = '{\n  "mcpServers": {\n    "notes": { "command": "npx", "args": ["-y", "notes-mcp"] }\n  }\n}';
      area.setAttribute('aria-label', t('mcpForm.paste'));
      const go = button('set-btn small primary', t('mcpForm.pasteApply'));
      go.dataset.act = 'paste-apply';
      const err = el('div', 'set-error');
      go.addEventListener('click', () => {
        const e = importJson(area.value);
        if (e) {
          err.textContent = e;
          return;
        }
        pasteOpen = false;
        armedClose = false;
        render();
        setFormMsg(t('mcpForm.pasted'), 'ok');
      });
      box.append(el('div', 'set-hint', t('mcpForm.pasteHint')), area, go, err);
      body.append(box);
    }

    body.append(
      row(t('mcpForm.name'), input('name', { placeholder: 'notes' }), { hint: t('mcpForm.nameHint'), error: formErrors.name }),
      row(t('mcpForm.description'), input('description', { placeholder: t('mcpForm.descriptionPlaceholder') }), { error: formErrors.description })
    );

    // Kind of server: two buttons.
    const seg = el('div', 'mcpp-seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', t('mcpForm.type'));
    for (const k of ['local', 'remote']) {
      const b = button('mcpp-seg-btn', t('mcpForm.types.' + k));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(form.type === k));
      b.dataset.type = k;
      b.addEventListener('click', () => {
        form.type = k;
        armedClose = false;
        render();
      });
      seg.append(b);
    }
    body.append(row(t('mcpForm.type'), seg, { hint: t('mcpForm.typeHint.' + form.type), error: formErrors.type }));

    if (form.type === 'local') {
      const args = el('textarea', 'mcpp-input mono');
      args.rows = Math.min(6, Math.max(2, form.args.length + 1));
      args.value = form.args.join('\n');
      args.spellcheck = false;
      args.placeholder = '-y\n@acme/notes-mcp';
      args.dataset.focusKey = 'args';
      args.addEventListener('input', () => {
        form.args = args.value.split('\n').map((a) => a.replace(/\r$/, '')).filter((a, i, all) => a !== '' || i < all.length - 1);
        armedClose = false;
      });
      body.append(
        row(t('mcpForm.command'), input('command', { placeholder: 'npx', mono: true }), { hint: t('mcpForm.commandHint'), error: formErrors.command }),
        row(t('mcpForm.args'), args, { hint: t('mcpForm.argsHint'), error: formErrors.args }),
        row(t('mcpForm.cwd'), input('cwd', { placeholder: t('mcpForm.cwdPlaceholder'), mono: true }), { error: formErrors.cwd }),
        row(t('mcpForm.env'), pairs('env', { keyPlaceholder: 'API_KEY', addLabel: t('mcpForm.addVar') }), { hint: t('mcpForm.envHint'), error: formErrors.env })
      );
    } else {
      const sel = el('select', 'set-select');
      for (const k of ['auto', 'http', 'sse']) {
        const o = el('option', null, t('mcpPage.transports.' + k));
        o.value = k;
        sel.append(o);
      }
      sel.value = form.transport;
      sel.addEventListener('change', () => {
        form.transport = sel.value;
        armedClose = false;
      });
      body.append(
        row(t('mcpForm.url'), input('url', { placeholder: 'https://mcp.example.com/mcp', mono: true, type: 'url' }), { error: formErrors.url }),
        row(t('mcpPage.transport'), sel, { hint: t('mcpForm.transportHint') }),
        row(t('mcpPage.headers'), pairs('headers', { keyPlaceholder: 'Authorization', addLabel: t('mcpForm.addHeader') }), { hint: t('mcpForm.headersHint'), error: formErrors.headers })
      );
    }

    // Result of "Test".
    if (testResult) {
      const box = el('div', 'mcpp-test');
      box.append(el('span', 'set-title', t('mcpForm.testTitle')));
      if (testResult.loading) box.append(el('div', 'mcpp-muted', t('mcpForm.testing')));
      else if (testResult.error) box.append(el('div', 'mcpp-muted err', testResult.error));
      else box.append(toolTable(testResult.tools));
      body.append(box);
    }
    if (formErrors._) body.append(el('div', 'set-error', formErrors._));

    const bar = el('div', 'set-actions');
    if (form.original !== null) {
      const id = (state().servers.find((s) => s.editable && s.name === form.original) || {}).id;
      if (id) {
        const confirming = confirmRemove === id;
        const del = button('set-btn outline danger', confirming ? t('mcpPage.confirmRemove') : t('mcpPage.remove'));
        del.addEventListener('click', async () => {
          const s = state().servers.find((x) => x.id === id);
          if (s && (await remove(s))) backToList(true);
        });
        bar.append(del);
      }
    }
    const msg = el('span', 'set-message mcpp-form-msg', formMsg.text);
    msg.dataset.kind = formMsg.kind;
    msg.setAttribute('role', 'status');
    const test = button('set-btn outline', t('mcpForm.test'));
    test.dataset.act = 'test';
    test.disabled = !!(testResult && testResult.loading);
    test.addEventListener('click', runTest);
    const cancel = button('set-btn', t('settings.cancel'));
    cancel.addEventListener('click', () => backToList(true));
    const save = button('set-btn primary', t('settings.save'));
    save.dataset.act = 'save';
    save.addEventListener('click', saveForm);
    bar.append(msg, test, cancel, save);
    root.replaceChildren(head, body, bar);
  }

  const payload = () => ({ ...form, env: form.env.map(({ key, value }) => ({ key, value })), headers: form.headers.map(({ key, value }) => ({ key, value })) });

  async function runTest() {
    testResult = { loading: true };
    formErrors = {};
    render();
    const res = await opts.api.testMcp(payload());
    if (res.errors) {
      formErrors = res.errors;
      testResult = null;
      render();
      setFormMsg(formErrors._ || t('settings.hasErrors'), 'err');
      return;
    }
    testResult = res.error ? { error: res.error } : { tools: res.tools || [] };
    render();
    if (!res.error) setFormMsg(t('mcpForm.testOk', { read: res.tools.filter((x) => x.read).length, total: res.tools.length }), 'ok');
  }

  async function saveForm() {
    const res = await opts.api.saveMcp(payload());
    if (!res || res.errors) {
      formErrors = (res && res.errors) || {};
      render();
      setFormMsg(formErrors._ || t('settings.hasErrors'), 'err');
      const first = root.querySelector('.set-error');
      if (first) first.scrollIntoView({ block: 'nearest' });
      return;
    }
    const name = form.name.trim();
    if (res.id) {
      tools().delete(res.id);
      details.delete(res.id);
      if (testResult && testResult.tools) tools().set(res.id, { tools: testResult.tools });
    }
    opts.onState(res);
    setBanner(t(form.original === null ? 'mcpPage.added' : 'mcpPage.saved', { name }), 'ok');
    if (res.id) {
      filter = 'all';
      open.add(res.id);
      loadDetail(res.id);
    }
    backToList(true);
    const c = res.id && root.querySelector(`.mcpp-card[data-id="${CSS.escape(res.id)}"]`);
    if (c) c.scrollIntoView({ block: 'nearest' });
  }

  // ---------- public ----------

  function render() {
    if (!root || !opts.t) return;
    const focusKey = document.activeElement && root.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    if (screen === 'form' && form) renderForm();
    else renderList();
    if (focusKey) {
      const f = root.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
      if (f) {
        f.focus();
        if (typeof f.setSelectionRange === 'function' && f.type !== 'number' && f.type !== 'url') {
          try {
            f.setSelectionRange(f.value.length, f.value.length);
          } catch { /* not a text field */ }
        }
      }
    }
  }

  function init(rootEl, o) {
    root = rootEl;
    opts = o;
  }

  function show() {
    screen = 'list';
    form = null;
    query = '';
    confirmRemove = null;
    banner = { text: '', kind: '' };
    if (filter === 'hidden') filter = 'all';
    render();
    const s = root.querySelector('.mcpp-search');
    if (s) s.focus();
  }

  /** Esc: back to the list from the form (a change asks twice), else closes. */
  function requestClose() {
    if (screen === 'form') {
      backToList(false);
      return false;
    }
    opts.onClose();
    return true;
  }

  window.AskaMcpPage = { init, show, render, requestClose, isDirty: formDirty, edit };
})();
