'use strict';
// Settings view: a form over the values sent by the main process, which
// checks everything again before writing config.json (see src/main/settings.js).
// Built without innerHTML. Nothing is written before "Save".

(function () {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const LANGUAGE_NAMES = { en: 'English', fr: 'Français' };
  const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS', 'Hyper', 'Super'];
  const NAMED = ['Tab', 'PageUp', 'PageDown', 'Home', 'End', 'Insert', 'Enter', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

  let root = null;
  let opts = {};
  let data = null; // { values, defaults, actions, languages, agents, gnome, keyNames, configError }
  let draft = null;
  let errors = {};
  let capture = null; // { kind: 'global', key: 'shortcut' | 'selectionShortcut' } | { kind: 'key', action }
  let armedClose = false;
  let message = { text: '', kind: '' };
  let page = 'general'; // 'general' | 'keys' | 'cli' | 'bots'
  const PAGE_OF_ERROR = (k) => (k === 'shortcut' || k === 'selectionShortcut' || k.startsWith('keybindings') ? 'keys' : k.startsWith('agentPaths') ? 'cli' : 'general');
  // Bots tab: its own list and drafts, saved by the same "Save" (see saveBot in the main process).
  let botData = null; // { bots: [...], folder }
  let botDrafts = {}; // id -> fields being edited
  let botErrors = {}; // id -> { field: message }
  let botSel = null;
  const RANK = ['read', 'edit', 'auto'];
  const DAYS = ['daily', 'weekdays', 'weekends', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'every'];
  const EVERY = ['30m', '1h', '2h', '4h', '6h', '8h', '12h', '24h'];
  const SOUL_WARN = 4000;
  const SOUL_MAX = 8000;
  const MEMORY_SENT = 6000; // newest entries sent with each request
  const MEMORY_MAX = 50000;

  const t = (k, p) => opts.t(k, p);

  // ---------- combos ----------

  // In-window shortcut, from a key event, as written in the config: "Ctrl+Shift+J".
  function keyCombo(e) {
    const key = e.key.length === 1 ? e.key.toUpperCase() : NAMED.includes(e.key) || /^F\d{1,2}$/.test(e.key) ? e.key : null;
    if (!key) return null;
    return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', key].filter(Boolean).join('+');
  }
  // Global shortcut, as an Electron accelerator. A letter comes from the layout
  // (AZERTY: the A key gives A), like GNOME does; digits, F keys and Space from the key itself.
  function globalCombo(e) {
    const c = e.code;
    const key = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase()
      : /^Digit\d$/.test(c) ? c.slice(5)
      : /^F\d{1,2}$/.test(c) ? c
      : c === 'Space' ? 'Space'
      : null;
    if (!key) return null;
    return [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super', key].filter(Boolean).join('+');
  }
  // Readable label in the current language ("Ctrl+Maj+J").
  function label(text) {
    if (!text) return t('settings.none');
    const names = data.keyNames || {};
    return text
      .split('+')
      .map((p) => (p === 'Control' ? names.Ctrl || 'Ctrl' : names[p] || p))
      .join('+');
  }

  function onCaptureKey(e) {
    if (!capture) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (MODIFIER_KEYS.includes(e.key)) return; // wait for the actual key
    if (capture.kind === 'global' || capture.kind === 'bot') {
      // Esc alone cancels; a global shortcut is never a plain Esc.
      if (e.key !== 'Escape' || e.ctrlKey || e.altKey || e.metaKey) {
        const combo = globalCombo(e);
        if (!combo) return; // key not usable for a global shortcut: wait for another
        if (capture.kind === 'bot') {
          const b = botList().find((x) => x.id === capture.botId);
          if (b) draftOf(b).shortcut = combo;
        } else draft[capture.key] = combo;
      }
    } else {
      // In the window, Esc can be a shortcut too: the "Cancel" button stops the capture.
      const combo = keyCombo(e);
      const list = draft.keybindings[capture.action];
      if (combo && !list.includes(combo)) list.push(combo);
    }
    capture = null;
    armedClose = false;
    render();
  }

  // ---------- form ----------

  function changed() {
    const patch = {};
    for (const [k, v] of Object.entries(draft)) {
      if (JSON.stringify(v) !== JSON.stringify(data.values[k])) patch[k] = v;
    }
    // The shortcuts are checked together (conflicts): all of them, or none.
    if (patch.keybindings) patch.keybindings = draft.keybindings;
    if ('shortcut' in patch || 'selectionShortcut' in patch) {
      patch.shortcut = draft.shortcut;
      patch.selectionShortcut = draft.selectionShortcut;
    }
    return patch;
  }
  // ---------- bots ----------

  // What the form edits, from a bot of the list (a bot turned off: only whether it is on).
  const botFields = (b) =>
    b.enabled === false
      ? { enabled: false }
      : {
          enabled: true,
          label: b.label,
          description: b.description,
          color: b.color,
          agent: b.agent,
          model: b.model,
          mode: b.mode,
          maxMode: b.maxMode,
          allow: (b.allow || []).join(', '),
          remote: b.remote || 'ask',
          memoryOn: b.memoryOn !== false,
          starters: (b.starters || []).join('\n'),
          schedules: (b.schedules || []).map(({ id, when, prompt, cwd, enabled }) => ({ id, when, prompt, cwd, enabled })),
          shortcut: b.shortcut || '',
          autoCopy: b.autoCopy === true,
          soul: b.soul,
          memory: b.memory || '',
          avatar: { variant: b.avatar.variant || 0, shape: b.avatar.shape || 'auto', emblem: b.avatar.emblem || 'auto' },
        };
  let creating = null; // { label, describe, busy, proposal, error } while a new bot is being made
  let compacting = null; // { botId, busy, proposal, error } while a memory is being compacted
  let drawing = null; // { botId, wish, busy, proposal, error } while a robot is being drawn
  let removeArmed = null; // bot whose deletion waits for a second click
  const botList = () => (botData ? botData.bots : []);
  const draftOf = (b) => (botDrafts[b.id] = botDrafts[b.id] || botFields(b));
  function botChanged(b) {
    if (!botDrafts[b.id]) return {};
    const orig = botFields(b);
    const patch = {};
    for (const [k, v] of Object.entries(botDrafts[b.id])) if (JSON.stringify(v) !== JSON.stringify(orig[k])) patch[k] = v;
    // Allowed commands: typed as a comma list, saved as a list.
    if ('allow' in patch) patch.allow = patch.allow.split(',').map((c) => c.trim()).filter(Boolean);
    // Suggestions: one per line.
    if ('starters' in patch) patch.starters = patch.starters.split('\n').map((x) => x.trim()).filter(Boolean);
    return patch;
  }
  const botPatches = () => botList().map((b) => [b.id, botChanged(b)]).filter(([, p]) => Object.keys(p).length);
  const avatarUrl = (b, d) => b.image || window.AskaAvatar.avatarDataUrl(d.label || b.label || b.id, { ...(d.avatar || {}), color: d.color || null });

  async function createNow() {
    if (creating.busy) return;
    // With a proposal (reviewed by the user): its fields are saved too.
    const p = creating.proposal;
    const req = p
      ? { label: creating.label, description: p.description, soul: p.soul, emblem: p.emblem, maxMode: p.maxMode, allow: p.allow.split(',').map((c) => c.trim()).filter(Boolean), memoryOn: p.memoryOn === true, starters: (p.starters || '').split('\n').map((x) => x.trim()).filter(Boolean), autoCopy: p.autoCopy === true, importToken: creating.importToken }
      : creating.label;
    const r = await opts.api.createBot(req);
    if (r.errors) {
      creating.error = r.errors.label || r.errors._ || Object.values(r.errors)[0];
      render();
      return;
    }
    creating = null;
    botData = { ...botData, bots: r.bots };
    botSel = r.id;
    opts.onSaved(r.state);
    render();
    setMessage(t('settings.bots.created', { id: r.id }), 'ok');
    const soul = root.querySelector('[data-focus-key="bot-soul"]');
    if (soul) soul.focus();
  }

  // A proposal written by the default agent from the description: shown to be
  // reviewed, saved only by "Create".
  async function draftNow() {
    if (!creating || creating.busy || !creating.describe.trim()) return;
    creating.busy = true;
    creating.error = null;
    render();
    const r = await opts.api.draftBot(creating.describe);
    if (!creating) return; // closed meanwhile
    creating.busy = false;
    if (r.error) creating.error = r.error;
    else if (r.draft) {
      creating.proposal = { ...r.draft, allow: r.draft.allow.join(', '), starters: (r.draft.starters || []).join('\n') };
      if (!creating.label.trim()) creating.label = r.draft.label;
    }
    render();
  }

  // Compacting a bot's memory: one proposal at a time (shared with the drafts).
  async function compactNow(b) {
    if (compacting && compacting.busy) return;
    compacting = { botId: b.id, busy: true };
    render();
    const r = await opts.api.compactMemory(b.id);
    if (!compacting || compacting.botId !== b.id) return; // closed meanwhile
    compacting = r.cancelled ? null : r.error ? { botId: b.id, error: r.error } : { botId: b.id, proposal: r };
    render();
  }

  function stopCompact() {
    if (compacting && compacting.busy) opts.api.cancelBotDraft();
    compacting = null;
    render();
  }

  // Replace (with the reviewed proposal) or undo: written at once, the list read again.
  async function memoryChange(b, call, done) {
    const r = await call();
    if (r.error) return setMessage(r.error, 'err');
    compacting = null;
    botData = { ...botData, bots: r.bots };
    const now = r.bots.find((x) => x.id === b.id);
    if (botDrafts[b.id] && now) botDrafts[b.id].memory = now.memory || '';
    opts.onSaved(r.state);
    render();
    setMessage(t(done), 'ok');
  }

  // A .askabot file: read and checked by the main process, shown here as a new
  // bot to review (read-only); "Create" saves it with its picture and memory.
  async function importNow() {
    const r = await opts.api.importBot();
    if (!r || r.canceled) return;
    if (r.error) return setMessage(r.error, 'err');
    const p = r.draft;
    creating = {
      label: p.label,
      describe: '',
      busy: false,
      error: null,
      importToken: r.token,
      importInfo: { image: r.image },
      proposal: { ...p, allow: p.allow.join(', '), starters: (p.starters || []).join('\n') },
    };
    removeArmed = null;
    render();
    const notes = [t('settings.bots.imported', { agent: r.agent })];
    if (r.asked.maxMode !== 'read') notes.push(t('settings.bots.importedMode', { mode: opts.modeLabel(r.asked.maxMode) }));
    if (r.asked.refused.length) notes.push(t('settings.bots.importedRefused', { commands: r.asked.refused.join(', ') }));
    if (r.memory.chars || r.memory.notes) notes.push(t('settings.bots.importedMemory', { chars: r.memory.chars.toLocaleString(), count: r.memory.notes }));
    setMessage(notes.join(' '), r.asked.maxMode !== 'read' || r.asked.refused.length ? 'warn' : '');
  }

  // Export: one .askabot file, with or without the memory.
  async function exportNow(b, withMemory) {
    const r = await opts.api.exportBot(b.id, withMemory);
    if (!r || r.canceled) return;
    setMessage(r.error || t('settings.bots.exported', { file: r.file }), r.error ? 'err' : 'ok');
  }

  function stopCreating() {
    if (creating && creating.busy) opts.api.cancelBotDraft();
    creating = null;
    render();
  }

  // Two clicks: the first one arms, the second one deletes (to the trash).
  async function removeNow(b) {
    if (removeArmed !== b.id) {
      removeArmed = b.id;
      render();
      setMessage(t('settings.bots.removeConfirm', { bot: b.label }), 'warn');
      return;
    }
    removeArmed = null;
    const r = await opts.api.deleteBot(b.id);
    delete botDrafts[b.id];
    delete botErrors[b.id];
    if (r.bots) botData = { ...botData, bots: r.bots };
    if (r.state) opts.onSaved(r.state);
    if (!botList().some((x) => x.id === botSel)) botSel = botList()[0] ? botList()[0].id : null;
    render();
    setMessage(r.error || t('settings.bots.removed'), r.error ? 'err' : 'ok');
  }

  async function refreshBots() {
    botData = await opts.api.listBots();
    if (!botList().some((b) => b.id === botSel)) botSel = botList()[0] ? botList()[0].id : null;
    render();
  }

  // Picture added by hand: written at once (not by "Save"), like the folder of a tab.
  async function botPicture(id, remove) {
    const s = remove ? await opts.api.clearBotAvatar(id) : await opts.api.pickBotAvatar(id);
    if (s.error) setMessage(s.error, 'err');
    opts.onSaved(s);
    await refreshBots();
  }

  // A robot drawn by the bot's agent: shown next to the current one, kept only by "Use it".
  async function drawNow(b) {
    if (!drawing || drawing.busy) return;
    Object.assign(drawing, { busy: true, error: null });
    render();
    const mine = drawing;
    const r = await opts.api.drawBotAvatar(b.id, mine.wish);
    if (drawing !== mine) return; // closed meanwhile
    mine.busy = false;
    if (r.error) mine.error = r.error;
    else if (r.image) mine.proposal = r;
    render();
  }

  function stopDrawing() {
    if (drawing && drawing.busy) opts.api.cancelBotDraft();
    drawing = null;
    render();
  }

  async function keepDrawing(b) {
    const r = await opts.api.keepBotDrawing(b.id);
    if (r.error) return setMessage(r.error, 'err');
    drawing = null;
    botData = { ...botData, bots: r.bots };
    opts.onSaved(r.state);
    render();
    setMessage(t('settings.bots.drawKept'), 'ok');
  }

  function drawingBox(b, d) {
    const box = el('div', 'set-stack set-drawing');
    const act = (text, onClick, action, cls = 'set-btn small') => {
      const x = el('button', cls, text);
      x.type = 'button';
      x.dataset.action = action;
      x.addEventListener('click', onClick);
      return x;
    };
    const line = el('div', 'set-inline wrap');
    const wish = textInput(drawing.wish, (v) => { drawing.wish = v; }, { focusKey: 'draw-wish', max: 200, placeholder: t('settings.bots.drawWish') });
    wish.setAttribute('aria-label', t('settings.bots.drawWish'));
    wish.disabled = drawing.busy;
    wish.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      drawNow(b);
    });
    line.append(wish);
    if (drawing.busy) line.append(el('span', 'set-unit', t('settings.bots.drawing', { agent: b.runsOn })));
    else line.append(act(t(drawing.proposal ? 'settings.bots.drawAgain' : 'settings.bots.drawStart'), () => drawNow(b), 'draw-start'));
    line.append(act(t('settings.cancel'), stopDrawing, 'draw-cancel'));
    box.append(line);
    if (drawing.error) box.append(el('div', 'set-error', drawing.error));
    if (drawing.proposal && !drawing.busy) {
      const row = el('div', 'set-inline wrap');
      for (const [src, px, name] of [[avatarUrl(b, d), 72, t('settings.bots.drawCurrent')], [drawing.proposal.image, 72, t('settings.bots.drawNew')], [drawing.proposal.image, 24, t('settings.bots.drawNew')]]) {
        const img = el('img', 'set-drawn');
        img.src = src;
        img.alt = name;
        img.title = name;
        img.style.setProperty('--px', `${px}px`);
        row.append(img);
      }
      row.append(act(t('settings.bots.drawKeep'), () => keepDrawing(b), 'draw-keep', 'set-btn small primary'));
      box.append(row);
    }
    return box;
  }

  function textInput(value, onInput, { focusKey, max, placeholder } = {}) {
    const i = el('input', 'set-input');
    i.type = 'text';
    i.value = value;
    if (max) i.maxLength = max;
    if (placeholder) i.placeholder = placeholder;
    i.dataset.focusKey = focusKey;
    i.addEventListener('input', () => {
      onInput(i.value);
      armedClose = false;
    });
    return i;
  }

  // A control without a label of its own: named for the tooltip and screen readers.
  const named = (name, control) => {
    control.title = name;
    control.setAttribute('aria-label', name);
    return control;
  };
  const wide = (row) => {
    row.classList.add('wide');
    return row;
  };

  function botsPage() {
    const list = botList();
    const b = creating ? null : list.find((x) => x.id === botSel) || list[0] || null;
    botSel = b ? b.id : null;

    // The bots, as a row of chips: avatar, name, @id; then "New bot".
    const nav = el('div', 'set-bots');
    for (const x of list) {
      const dx = botDrafts[x.id] || botFields(x);
      const on = dx.enabled !== false;
      const chip = el('button', 'set-bot' + (b && x.id === b.id ? ' active' : '') + (on ? '' : ' off') + (Object.keys(botChanged(x)).length ? ' dirty' : '') + (botErrors[x.id] ? ' has-error' : ''));
      chip.type = 'button';
      chip.dataset.bot = x.id;
      chip.setAttribute('aria-pressed', String(!!b && x.id === b.id));
      const img = el('img', 'set-bot-av');
      img.alt = '';
      img.src = avatarUrl(x, dx);
      chip.append(img, el('span', 'set-bot-name', dx.label || x.label || x.id), el('span', 'set-bot-id', on ? '@' + x.id : t('settings.bots.off')));
      chip.addEventListener('click', () => {
        botSel = x.id;
        creating = null;
        removeArmed = null;
        render();
      });
      nav.append(chip);
    }
    const add = el('button', 'set-bot new' + (creating ? ' active' : ''), '+ ' + t('settings.bots.newBot'));
    add.type = 'button';
    add.addEventListener('click', () => {
      creating = creating || { label: '', describe: '', busy: false, proposal: null, error: null };
      removeArmed = null;
      render();
      const input = root.querySelector('[data-focus-key="bot-new"]');
      if (input) input.focus();
    });
    nav.append(add);
    const imp = el('button', 'set-bot new', t('settings.bots.import'));
    imp.type = 'button';
    imp.dataset.action = 'bot-import';
    imp.addEventListener('click', importNow);
    nav.append(imp);

    const button = (text, onClick, cls = 'set-btn small') => {
      const btn = el('button', cls, text);
      btn.type = 'button';
      btn.addEventListener('click', onClick);
      return btn;
    };

    // Naming a new bot: its folder (the @id) comes from the name.
    if (creating) {
      const name = textInput(creating.label, (v) => { creating.label = v; }, { focusKey: 'bot-new', max: 24 });
      name.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          createNow();
        }
      });
      const box = el('div', 'set-inline wrap');
      const create = button(t('settings.bots.create'), createNow, 'set-btn small primary');
      create.disabled = !!creating.busy;
      box.append(name, create, button(t('settings.cancel'), stopCreating));

      // Or a description, from which an agent writes a proposal.
      const describe = el('textarea', 'set-textarea short');
      describe.rows = 3;
      describe.value = creating.describe;
      describe.placeholder = t('settings.bots.describePlaceholder');
      describe.dataset.focusKey = 'bot-describe';
      describe.disabled = !!creating.busy;
      describe.addEventListener('input', () => { creating.describe = describe.value; });
      const gen = button(creating.busy ? t('settings.bots.generating') : t('settings.bots.generate'), draftNow, 'set-btn small');
      gen.disabled = !!creating.busy;
      gen.dataset.action = 'draft';
      const describeBox = el('div', 'set-stack');
      const genRow = el('div', 'set-inline wrap');
      genRow.append(gen);
      describeBox.append(describe, genRow);

      const rows = [
        field(t('settings.bots.newName'), box, { error: creating.error }),
        wide(field(t('settings.bots.describe'), describeBox, { hint: t('settings.bots.describeHint') })),
      ];
      const p = creating.proposal;
      if (p) {
        // The proposal, to review: everything stays editable.
        const preview = el('img', 'set-bot-preview');
        preview.alt = '';
        preview.src = (creating.importInfo && creating.importInfo.image) || window.AskaAvatar.avatarDataUrl(creating.label || p.label, { emblem: p.emblem });
        const maxSelect = select(['read', 'edit'].map((m) => ({ value: m, label: opts.modeLabel(m) })), p.maxMode, (v) => {
          p.maxMode = v;
          render();
        });
        maxSelect.dataset.focusKey = 'draft-max-mode';
        const soul = el('textarea', 'set-textarea');
        soul.rows = 10;
        soul.value = p.soul;
        soul.dataset.focusKey = 'draft-soul';
        soul.addEventListener('input', () => { p.soul = soul.value; });
        const rights = [];
        if (p.maxMode !== 'read') rights.push(t('settings.bots.writeWarning'));
        if (p.maxMode !== 'read' && p.allow.trim()) rights.push(t('settings.bots.commandsWarning', { commands: p.allow }));
        rows.push(
          el('p', 'set-note', t('settings.bots.proposal')),
          wide(field(t('settings.bots.avatar'), preview)),
          field(t('settings.bots.description'), textInput(p.description, (v) => { p.description = v; }, { focusKey: 'draft-description', max: 120 })),
          field(t('settings.bots.maxMode'), maxSelect, { hint: rights.join(' ') || t('settings.bots.maxModeHint') }),
          field(t('settings.bots.allow'), textInput(p.allow, (v) => { p.allow = v; }, { focusKey: 'draft-allow', placeholder: t('settings.bots.allowPlaceholder') }), { hint: t('settings.bots.allowHint') }),
          wide(field(t('settings.bots.starters'), startersInput(p.starters, (v) => { p.starters = v; }, 'draft-starters'), { hint: t('settings.bots.startersHint') })),
          field(t('settings.bots.autoCopy'), toggle(p.autoCopy, (v) => { p.autoCopy = v; }), { hint: t('settings.bots.autoCopyHint') }),
          field(t('settings.bots.memoryOn'), toggle(p.memoryOn, (v) => { p.memoryOn = v; }), { hint: t('settings.bots.memoryOnHint') }),
          wide(field(t('settings.bots.soul'), soul))
        );
      }
      return [nav, section(t('settings.bots.newBot'), ...rows)];
    }
    if (!b) return [nav, el('p', 'set-note', t('settings.bots.empty', { folder: botData ? botData.folder : '' }))];

    const d = draftOf(b);
    const errs = botErrors[b.id] || {};
    const removeButton = button(
      removeArmed === b.id ? t('settings.bots.removeConfirm', { bot: b.label }) : t('settings.bots.remove'),
      () => removeNow(b),
      'set-btn small danger' + (removeArmed === b.id ? ' armed' : '')
    );
    const onRow = field(t('settings.bots.enabled'), toggle(d.enabled, (v) => {
      d.enabled = v;
      render();
    }), { hint: t('settings.bots.enabledHint'), error: errs.enabled });

    // A bot turned off: only turn it on again, open its folder, or delete it.
    if (b.enabled === false) {
      const tools = el('div', 'set-inline wrap');
      tools.append(button(t('settings.bots.openFolder'), () => opts.api.openBotFolder(b.id)), removeButton);
      return [nav, section(b.label, onRow, field('', tools))];
    }

    // Avatar: preview, another variant, shape, emblem, a picture of your own.
    const preview = el('img', 'set-bot-preview');
    preview.alt = '';
    preview.src = avatarUrl(b, d);
    const redraw = () => {
      preview.src = avatarUrl(b, d);
      armedClose = false;
    };
    const avatarBox = el('div', 'set-bot-avatar');
    const tools = el('div', 'set-inline wrap');
    if (!b.image) {
      tools.append(
        button(t('settings.bots.variant'), () => {
          d.avatar = { ...d.avatar, variant: (d.avatar.variant + 1) % 10000 };
          armedClose = false;
          render();
        }),
        named(t('settings.bots.shape'), select([{ value: 'auto', label: t('settings.bots.shapeAuto') }, ...window.AskaAvatar.SHAPES.map((s) => ({ value: s, label: t(`settings.bots.shapes.${s}`) }))], d.avatar.shape, (v) => {
          d.avatar = { ...d.avatar, shape: v };
          render();
        })),
        named(t('settings.bots.emblem'), select(
          [{ value: 'auto', label: t('settings.bots.emblemAuto') }, { value: 'none', label: t('settings.bots.none') }, ...window.AskaAvatar.EMBLEMS.map((e) => ({ value: e, label: t(`settings.bots.emblems.${e}`) }))],
          d.avatar.emblem,
          (v) => {
            d.avatar = { ...d.avatar, emblem: v };
            render();
          }
        ))
      );
    }
    tools.append(button(t('settings.bots.importImage'), () => botPicture(b.id, false)));
    if (b.image) tools.append(button(t('settings.bots.removeImage'), () => botPicture(b.id, true)));
    const mineDrawing = drawing && drawing.botId === b.id;
    if (!mineDrawing) {
      const draw = button(t('settings.bots.draw'), () => {
        if (drawing && drawing.busy) return;
        drawing = { botId: b.id, wish: '', busy: false, proposal: null, error: null };
        render();
        const f = root.querySelector('[data-focus-key="draw-wish"]');
        if (f) f.focus();
      });
      draw.dataset.action = 'draw';
      tools.append(draw);
    }
    avatarBox.append(preview, tools);
    const avatarStack = el('div', 'set-stack');
    avatarStack.append(avatarBox);
    if (mineDrawing) avatarStack.append(drawingBox(b, d));

    const name = textInput(d.label, (v) => {
      d.label = v;
      redraw();
    }, { focusKey: 'bot-label', max: 24 });
    const description = textInput(d.description, (v) => { d.description = v; }, { focusKey: 'bot-description', max: 120 });

    // Color: the avatar's, or one picked.
    const colorBox = el('div', 'set-inline');
    const auto = d.color === '';
    const picker = el('input', 'set-color');
    picker.type = 'color';
    picker.value = auto ? window.AskaAvatar.avatarColor(d.label || b.id, d.avatar.variant) : d.color;
    picker.disabled = auto;
    picker.addEventListener('input', () => {
      d.color = picker.value;
      redraw(); // the robot takes the color
    });
    const autoSwitch = toggle(auto, (v) => {
      d.color = v ? '' : picker.value;
      render();
    });
    colorBox.append(picker, autoSwitch, el('span', 'set-unit', t('settings.bots.colorAuto')));

    // Model: the agent's by default, or one of its list (the window's model
    // picker adds the names typed by hand to that list). Every choice stays
    // visible, whatever is picked (a text field with suggestions only showed
    // the names starting like the current one).
    // Another CLI chosen: only its default model until saved (the list is the current CLI's).
    const sameAgent = d.agent === b.agent;
    const newAgent = data.agents.find((a) => a.id === d.agent);
    const modelNames = sameAgent ? [...new Set([...b.models, ...(d.model ? [d.model] : [])])] : [];
    const modelBox = select(
      [{ value: '', label: t('settings.bots.modelDefault', { agent: sameAgent ? b.agentLabel : newAgent ? newAgent.label : d.agent }) }, ...modelNames.map((m) => ({ value: m, label: m }))],
      d.model,
      (v) => { d.model = v; }
    );
    modelBox.dataset.focusKey = 'bot-model';

    // Its CLI: the installed ones, and its own even if missing.
    const agentBox = select(
      data.agents.filter((a) => a.available || a.id === b.agent).map((a) => ({ value: a.id, label: a.available ? a.label : `${a.label} (${t('settings.cli.unavailable')})` })),
      d.agent,
      (v) => {
        d.agent = v;
        d.model = v === b.agent ? b.model : '';
        render();
      }
    );
    agentBox.dataset.focusKey = 'bot-agent';

    // Maximum mode: set here by the user (a bot can never change it). Lowering
    // it brings the starting mode down with it.
    const maxSelect = select(
      b.maxModes.map((m) => ({ value: m, label: opts.modeLabel(m) })),
      d.maxMode,
      (v) => {
        d.maxMode = v;
        if (RANK.indexOf(d.mode) > RANK.indexOf(v)) d.mode = v === 'auto' ? 'edit' : v;
        render();
      }
    );
    maxSelect.dataset.focusKey = 'bot-max-mode';
    // Starting mode: up to the maximum, among the agent's modes; never auto at startup.
    const modeSelect = select(
      ['read', 'edit'].map((m) => ({ value: m, label: opts.modeLabel(m), disabled: !b.modes.includes(m) || RANK.indexOf(m) > RANK.indexOf(d.maxMode) })),
      d.mode,
      (v) => { d.mode = v; }
    );
    modeSelect.dataset.focusKey = 'bot-mode';
    // Commands allowed without asking, in a writing mode (Claude; Copilot: a program and its subcommand).
    const allowInput = textInput(d.allow, (v) => { d.allow = v; }, { focusKey: 'bot-allow', placeholder: t('settings.bots.allowPlaceholder') });
    const allowNote =
      !b.allowSupported ? t('settings.bots.allowUnsupported', { agent: b.agentLabel })
      : b.allowIgnored && b.allowIgnored.length ? t('settings.bots.allowTooLong', { agent: b.agentLabel, commands: b.allowIgnored.join(', ') })
      : '';
    const allowHint = d.maxMode === 'read' ? t('settings.bots.allowOff') : [t('settings.bots.allowHint'), allowNote].filter(Boolean).join(' ');
    // Remote actions (push, PR, workflow…): confirmed at each request, or not.
    const remoteSelect = select(['ask', 'auto'].map((v) => ({ value: v, label: t(`settings.bots.remoteOptions.${v}`) })), d.remote, (v) => {
      d.remote = v;
      render();
    });
    remoteSelect.dataset.focusKey = 'bot-remote';

    // Personality, with its length: a warning from 4,000 characters, refused beyond 8,000.
    const soul = el('textarea', 'set-textarea');
    soul.rows = 8;
    soul.spellcheck = false;
    soul.value = d.soul;
    soul.dataset.focusKey = 'bot-soul';
    const count = el('div', 'set-count');
    const syncCount = () => {
      const n = soul.value.trim().length;
      count.textContent = t('settings.bots.soulCount', { count: n.toLocaleString(), max: SOUL_MAX.toLocaleString() }) + (n > SOUL_WARN && n <= SOUL_MAX ? ' · ' + t('settings.bots.soulLong') : '');
      count.dataset.kind = n > SOUL_MAX ? 'err' : n > SOUL_WARN ? 'warn' : '';
    };
    soul.addEventListener('input', () => {
      d.soul = soul.value;
      armedClose = false;
      syncCount();
    });
    syncCount();
    const soulBox = el('div', 'set-stack');
    soulBox.append(soul, count);

    // Memory (MEMORY.md): one entry per line, the newest at the end; only the
    // newest 6,000 characters go with each request. "/remember" adds to it.
    const memory = el('textarea', 'set-textarea');
    memory.rows = 6;
    memory.spellcheck = false;
    memory.value = d.memory;
    memory.placeholder = t('settings.bots.memoryPlaceholder');
    memory.dataset.focusKey = 'bot-memory';
    const memCount = el('div', 'set-count');
    const syncMemCount = () => {
      const n = memory.value.trim().length;
      memCount.textContent = t('settings.bots.memoryCount', { count: n.toLocaleString(), max: MEMORY_SENT.toLocaleString() }) + (n > MEMORY_SENT && n <= MEMORY_MAX ? ' · ' + t('settings.bots.memoryLong') : '');
      memCount.dataset.kind = n > MEMORY_MAX ? 'err' : n > MEMORY_SENT ? 'warn' : '';
    };
    memory.addEventListener('input', () => {
      d.memory = memory.value;
      armedClose = false;
      syncMemCount();
    });
    syncMemCount();
    const memoryBox = el('div', 'set-stack');
    memoryBox.append(memory, memCount);

    // "Compact": the bot's agent proposes a shorter memory; nothing is written before "Replace".
    const c = compacting && compacting.botId === b.id ? compacting : null;
    const memRow = el('div', 'set-inline wrap');
    if (c && c.busy) {
      memRow.append(el('span', 'set-unit', t('settings.bots.compacting')), button(t('settings.cancel'), stopCompact));
    } else {
      const saved = (b.memory || '').trim();
      const compact = button(t('settings.bots.compact'), () => compactNow(b), 'set-btn small' + (saved.length > MEMORY_SENT ? ' primary' : ''));
      compact.dataset.action = 'compact';
      // The saved memory is compacted: unsaved edits first.
      compact.disabled = !saved || d.memory.trim() !== saved;
      compact.title = d.memory.trim() !== saved ? t('settings.bots.compactSaveFirst') : '';
      memRow.append(compact);
      if (b.memoryPrev) {
        const undo = button(t('settings.bots.memoryUndo'), () => memoryChange(b, () => opts.api.undoMemory(b.id), 'settings.bots.memoryRestored'));
        undo.dataset.action = 'memory-undo';
        memRow.append(undo);
      }
    }
    memoryBox.append(memRow);

    // memory/: detailed notes, one file per topic, sent only when a message names the topic.
    const topics = Array.isArray(b.topics) ? b.topics : [];
    const topicBox = el('div', 'set-stack');
    topicBox.append(el('div', 'set-unit', topics.length
      ? t('settings.bots.topicsList', { topics: topics.map((tp) => `${tp.name} (${tp.length.toLocaleString()})`).join(', ') })
      : t('settings.bots.topicsNone')));
    const topicRow = el('div', 'set-inline wrap');
    const folder = button(t('settings.bots.topicsFolder'), () => opts.api.openMemoryFolder(b.id));
    folder.dataset.action = 'memory-folder';
    const exp = button(t('settings.bots.memoryExport'), async () => {
      const r = await opts.api.exportMemory(b.id);
      if (r && r.error) setMessage(r.error, 'err');
      else if (r && r.file) setMessage(t('settings.bots.memoryExported', { file: r.file }), 'ok');
    });
    exp.dataset.action = 'memory-export';
    topicRow.append(folder, exp);
    topicBox.append(topicRow);
    memoryBox.append(topicBox);
    if (c && c.error) memoryBox.append(el('div', 'set-error', c.error));
    if (c && c.proposal) {
      const prop = el('textarea', 'set-textarea');
      prop.rows = 6;
      prop.readOnly = true;
      prop.value = c.proposal.memory;
      prop.dataset.focusKey = 'memory-proposal';
      const line = el('div', 'set-inline wrap');
      const replace = button(t('settings.bots.memoryReplace'), () => memoryChange(b, () => opts.api.replaceMemory(b.id, c.proposal.memory, c.proposal.notes), 'settings.bots.memoryReplaced'), 'set-btn small primary');
      replace.dataset.action = 'memory-replace';
      line.append(
        el('span', 'set-unit', t('settings.bots.compactResult', { before: c.proposal.before.toLocaleString(), after: c.proposal.after.toLocaleString(), agent: c.proposal.agent })),
        replace,
        button(t('settings.bots.memoryIgnore'), () => { compacting = null; render(); })
      );
      memoryBox.append(el('div', 'set-label', t('settings.bots.compactProposal')), prop);
      for (const n of c.proposal.notes) {
        const note = el('textarea', 'set-textarea');
        note.rows = 3;
        note.readOnly = true;
        note.value = n.entries;
        note.dataset.focusKey = `memory-note-${n.name}`;
        const name = t(topics.some((tp) => tp.name === n.name) ? 'settings.bots.compactNoteAdd' : 'settings.bots.compactNoteNew', { name: n.name });
        note.setAttribute('aria-label', name);
        memoryBox.append(el('div', 'set-label', name), note);
      }
      memoryBox.append(line);
    }

    // What stays in the files: the agent, the ceiling, the folder.
    const filesBox = el('div', 'set-inline wrap');
    filesBox.append(
      el('span', 'set-unit', t('settings.bots.files', { agent: b.agentLabel, cwd: b.cwd || t('settings.bots.tabFolder') })),
      button(t('settings.bots.openFolder'), () => opts.api.openBotFolder(b.id))
    );
    const exportBox = el('div', 'set-inline wrap');
    const expBot = button(t('settings.bots.export'), () => exportNow(b, false));
    expBot.dataset.action = 'bot-export';
    exportBox.append(expBot);
    // With its memory: only when it has one (it may hold personal things).
    if ((b.memory || '').trim() || (b.topics || []).length) {
      const expMem = button(t('settings.bots.exportWithMemory'), () => exportNow(b, true));
      expMem.dataset.action = 'bot-export-memory';
      exportBox.append(expMem);
    }

    return [
      nav,
      section(
        d.label || b.id,
        onRow,
        wide(field(t('settings.bots.avatar'), avatarStack, { error: errs.avatar, hint: mineDrawing ? t('settings.bots.drawHint', { agent: b.runsOn }) : undefined })),
        field(t('settings.bots.name'), name, { error: errs.label }),
        field(t('settings.bots.description'), description, { error: errs.description }),
        field(t('settings.bots.color'), colorBox, { error: errs.color }),
        field(t('settings.bots.agent'), agentBox, { error: errs.agent }),
        field(t('settings.bots.model'), modelBox, { error: errs.model }),
        field(t('settings.bots.maxMode'), maxSelect, { hint: t('settings.bots.maxModeHint'), error: errs.maxMode }),
        field(t('settings.bots.mode'), modeSelect, { hint: t('settings.bots.modeHint', { max: opts.modeLabel(d.maxMode) }), error: errs.mode }),
        field(t('settings.bots.allow'), allowInput, { hint: allowHint, error: errs.allow }),
        ...(d.maxMode === 'read' ? [] : [field(t('settings.bots.remote'), remoteSelect, { hint: t(d.remote === 'auto' ? 'settings.bots.remoteAutoHint' : 'settings.bots.remoteAskHint'), error: errs.remote })]),
        wide(field(t('settings.bots.soul'), soulBox, { hint: t('settings.bots.soulHint'), error: errs.soul })),
        wide(field(t('settings.bots.starters'), startersInput(d.starters, (v) => { d.starters = v; }, 'bot-starters'), { hint: t('settings.bots.startersHint'), error: errs.starters })),
        wide(field(t('settings.bots.schedules'), schedulesBox(b, d), { hint: t('settings.bots.schedulesHint'), error: errs.schedules })),
        field(t('settings.bots.shortcut'), botShortcutBox(b, d), { hint: t('settings.bots.shortcutHint', { id: b.id }), error: errs.shortcut }),
        field(t('settings.bots.autoCopy'), toggle(d.autoCopy, (v) => { d.autoCopy = v; }), { hint: t('settings.bots.autoCopyHint'), error: errs.autoCopy }),
        field(t('settings.bots.memoryOn'), toggle(d.memoryOn, (v) => { d.memoryOn = v; render(); }), { hint: t(d.memoryOn ? 'settings.bots.memoryOnHint' : 'settings.bots.memoryOffHint'), error: errs.memoryOn }),
        ...(d.memoryOn ? [wide(field(t('settings.bots.memory'), memoryBox, { hint: t('settings.bots.memoryHint'), error: errs.memory }))] : []),
        field(t('settings.bots.filesHint'), filesBox, { hint: b.fallbackFor ? t('settings.bots.fallback', { agent: b.fallbackFor, current: b.runsOn }) : undefined }),
        field(t('settings.bots.exportLabel'), exportBox, { hint: t('settings.bots.exportHint') }),
        field('', removeButton)
      ),
    ];
  }

  const isDirty = () => !!data && (Object.keys(changed()).length > 0 || botPatches().length > 0);

  function setMessage(text, kind = '') {
    message = { text, kind };
    const m = root && root.querySelector('.set-message');
    if (m) {
      m.textContent = text;
      m.dataset.kind = kind;
    }
  }

  function field(labelText, control, { hint, error } = {}) {
    const row = el('div', 'set-row');
    const lab = el('label', 'set-label', labelText);
    const id = 'set-' + Math.random().toString(36).slice(2, 8);
    if (control.matches && control.matches('input, select')) {
      control.id = id;
      lab.htmlFor = id;
    }
    row.append(lab, control);
    if (hint) row.append(el('div', 'set-hint', hint));
    if (error) row.append(el('div', 'set-error', error));
    return row;
  }

  function select(options, value, onChange) {
    const s = el('select', 'set-select');
    for (const o of options) {
      const opt = el('option', null, o.label);
      opt.value = o.value;
      if (o.disabled) opt.disabled = true;
      s.append(opt);
    }
    s.value = value;
    s.addEventListener('change', () => {
      onChange(s.value);
      armedClose = false;
    });
    return s;
  }

  // Suggested first requests: one per line, three at most.
  // Requests sent at a set time: when, what, and a try. Written by "Save".
  // ctx: where it is shown, the settings by default (the Bots mode shows it too).
  function schedulesBox(b, d, ctx = { api: opts.api, root, render, setMessage }) {
    const { render, setMessage } = ctx;
    const box = el('div', 'set-stack set-schedules');
    const btn = (text, onClick, action) => {
      const x = el('button', 'set-btn small', text);
      x.type = 'button';
      x.dataset.action = action;
      x.addEventListener('click', () => {
        armedClose = false;
        onClick();
      });
      return x;
    };
    const saved = new Map((b.schedules || []).map((s) => [s.id, s]));
    d.schedules.forEach((s, i) => {
      const card = el('div', 'set-schedule');
      card.dataset.i = String(i);
      const every = s.when.startsWith('every ');
      const [group, rest] = s.when.split(' ');
      const line = el('div', 'set-inline wrap');
      const on = named(t('settings.bots.scheduleOn'), toggle(s.enabled, (v) => { s.enabled = v; render(); }));
      on.dataset.focusKey = `schedule-on-${i}`;
      const day = named(t('settings.bots.scheduleDays'), select(
        DAYS.map((x) => ({ value: x, label: t(`settings.bots.days.${x}`) })),
        group,
        (v) => {
          s.when = v === 'every' ? 'every 2h' : `${v} ${every ? '09:00' : rest}`;
          render();
        }
      ));
      day.dataset.focusKey = `schedule-day-${i}`;
      line.append(on, day);
      if (every) {
        const steps = EVERY.includes(rest) ? EVERY : [rest, ...EVERY];
        const step = named(t('settings.bots.scheduleEvery'), select(steps.map((x) => ({ value: x, label: x.endsWith('m') ? t('settings.bots.minutes', { n: x.slice(0, -1) }) : t('settings.bots.hours', { n: x.slice(0, -1) }) })), rest, (v) => {
          s.when = `every ${v}`;
          render();
        }));
        step.dataset.focusKey = `schedule-every-${i}`;
        line.append(step);
      } else {
        const time = el('input', 'set-input set-time');
        time.type = 'time';
        time.required = true;
        time.value = rest.padStart(5, '0');
        time.dataset.focusKey = `schedule-time-${i}`;
        named(t('settings.bots.scheduleTime'), time);
        time.addEventListener('input', () => {
          if (time.value) s.when = `${group} ${time.value}`;
          armedClose = false;
        });
        line.append(time);
      }
      const old = saved.get(s.id);
      const same = !!old && JSON.stringify([old.when, old.prompt, old.cwd, old.enabled]) === JSON.stringify([s.when, s.prompt, s.cwd, s.enabled]);
      if (same && old.next) line.append(el('span', 'set-unit', t('settings.bots.scheduleNext', { next: old.next })));
      const prompt = el('textarea', 'set-textarea short');
      prompt.rows = 2;
      prompt.maxLength = 4000;
      prompt.value = s.prompt;
      prompt.placeholder = t('settings.bots.schedulePrompt');
      prompt.dataset.focusKey = `schedule-prompt-${i}`;
      prompt.setAttribute('aria-label', t('settings.bots.schedulePromptLabel'));
      const folder = textInput(s.cwd || '', (v) => { s.cwd = v; sync(); }, { focusKey: `schedule-cwd-${i}`, placeholder: t('settings.bots.scheduleFolder') });
      folder.setAttribute('aria-label', t('settings.bots.scheduleFolder'));
      const run = btn(t('settings.bots.scheduleRun'), async () => {
        const r = await ctx.api.runSchedule(b.id, s.id);
        setMessage(r.error || t('settings.bots.scheduleStarted'), r.error ? 'err' : 'ok');
      }, 'schedule-run');
      // What is saved is what runs: changes first.
      const sync = () => {
        const ok = !!old && JSON.stringify([old.when, old.prompt, old.cwd, old.enabled]) === JSON.stringify([s.when, s.prompt, s.cwd, s.enabled]);
        run.disabled = !ok;
        run.title = ok ? '' : t('settings.bots.scheduleSaveFirst');
      };
      prompt.addEventListener('input', () => {
        s.prompt = prompt.value;
        armedClose = false;
        sync();
      });
      sync();
      const tools = el('div', 'set-inline wrap');
      tools.append(folder, run, btn(t('settings.bots.scheduleRemove'), () => {
        d.schedules.splice(i, 1);
        render();
      }, 'schedule-remove'));
      card.append(line, prompt, tools);
      box.append(card);
    });
    const add = btn(t('settings.bots.scheduleAdd'), () => {
      d.schedules.push({ id: '', when: 'weekdays 09:00', prompt: '', cwd: '', enabled: true });
      render();
      const f = ctx.root.querySelector(`[data-focus-key="schedule-prompt-${d.schedules.length - 1}"]`);
      if (f) f.focus();
    }, 'schedule-add');
    add.disabled = d.schedules.length >= 10;
    box.append(add);
    return box;
  }

  // CLI page: the folders each CLI may work in, one per line (none: everywhere).
  function cliPage() {
    const paths = draft.agentPaths || (draft.agentPaths = {});
    return [
      el('p', 'set-note', t('settings.cli.intro')),
      ...data.agents.map((a) => {
        const area = el('textarea', 'set-textarea short');
        area.rows = 3;
        area.value = (paths[a.id] || []).join('\n');
        area.placeholder = t('settings.cli.everywhere');
        area.spellcheck = false;
        area.dataset.focusKey = `agentPaths.${a.id}`;
        area.setAttribute('aria-label', `${t('settings.cli.paths')} (${a.label})`);
        area.addEventListener('input', () => {
          const list = area.value.split('\n').map((x) => x.trim()).filter(Boolean);
          if (list.length) paths[a.id] = list;
          else delete paths[a.id];
          armedClose = false;
        });
        const title = a.available ? a.label : `${a.label} (${t('settings.cli.unavailable')})`;
        return section(title, field(t('settings.cli.paths'), area, { hint: t('settings.cli.pathsHint'), error: errors[`agentPaths.${a.id}`] }));
      }),
      ...(errors.agentPaths ? [el('div', 'set-error', errors.agentPaths)] : []),
    ];
  }

  function startersInput(value, onChange, focusKey) {
    const a = el('textarea', 'set-textarea');
    a.rows = 3;
    a.value = value || '';
    a.placeholder = t('settings.bots.startersPlaceholder');
    a.dataset.focusKey = focusKey;
    a.addEventListener('input', () => {
      onChange(a.value);
      armedClose = false;
    });
    return a;
  }

  function toggle(value, onChange) {
    const c = el('input', 'set-switch');
    c.type = 'checkbox';
    c.checked = !!value;
    c.addEventListener('change', () => {
      onChange(c.checked);
      armedClose = false;
    });
    return c;
  }

  function section(title, ...rows) {
    const s = el('section', 'set-section');
    s.append(el('h3', 'set-title', title), ...rows);
    return s;
  }

  function cancelRecordButton() {
    const b = el('button', 'set-btn small', t('settings.cancelRecord'));
    b.type = 'button';
    b.addEventListener('click', () => {
      capture = null;
      render();
    });
    return b;
  }

  // A bot's global shortcut: recorded as Aska's own ones, cleared with ×.
  function botShortcutBox(b, d) {
    const box = el('div', 'set-keys');
    const recording = capture && capture.kind === 'bot' && capture.botId === b.id;
    const btn = el('button', 'set-kbd' + (recording ? ' recording' : ''), recording ? t('settings.record') : label(d.shortcut));
    btn.type = 'button';
    btn.title = t('settings.change');
    btn.dataset.action = 'bot-shortcut';
    btn.addEventListener('click', () => {
      capture = { kind: 'bot', botId: b.id };
      render();
    });
    box.append(btn);
    if (recording) box.append(cancelRecordButton());
    if (d.shortcut && !recording) {
      const clear = el('button', 'set-icon', '×');
      clear.type = 'button';
      clear.title = t('settings.clear');
      clear.setAttribute('aria-label', t('settings.clear'));
      clear.addEventListener('click', () => {
        d.shortcut = '';
        armedClose = false;
        render();
      });
      box.append(clear);
    }
    return box;
  }

  // A global shortcut: "shortcut" (show / hide) or "selectionShortcut" (ask about the selection).
  function globalShortcutRow(key) {
    const box = el('div', 'set-keys');
    box.dataset.key = key;
    const recording = capture && capture.kind === 'global' && capture.key === key;
    const btn = el('button', 'set-kbd' + (recording ? ' recording' : ''), recording ? t('settings.record') : label(draft[key]));
    btn.type = 'button';
    btn.title = t('settings.change');
    btn.addEventListener('click', () => {
      capture = { kind: 'global', key };
      render();
    });
    box.append(btn);
    if (recording) box.append(cancelRecordButton());
    if (draft[key] && !recording) {
      const clear = el('button', 'set-icon', '×');
      clear.type = 'button';
      clear.title = t('settings.clear');
      clear.setAttribute('aria-label', t('settings.clear'));
      clear.addEventListener('click', () => {
        draft[key] = false;
        armedClose = false;
        render();
      });
      box.append(clear);
    }
    const g = data.gnome || {};
    const sel = key === 'selectionShortcut';
    const hint = g.active
      ? t(sel ? 'settings.selectionGnomeHint' : 'settings.gnomeHint')
      : g.error
        ? t('settings.gnomeError', { error: g.error })
        : t(sel ? 'settings.selectionHint' : 'settings.shortcutHint');
    return field(t(sel ? 'settings.selectionShortcut' : 'settings.shortcut'), box, { hint, error: errors[key] });
  }

  // The bot the selection goes to: the tab switches to it (none: the tab's bot).
  function selectionBotRow() {
    const list = botList().filter((b) => b.enabled !== false);
    const options = [{ value: '', label: t('settings.selectionBotNone') }, ...list.map((b) => ({ value: b.id, label: `${b.label} (@${b.id})` }))];
    // A bot removed or turned off since: still shown, so that the choice is seen.
    if (draft.selectionBot && !list.some((b) => b.id === draft.selectionBot)) options.push({ value: draft.selectionBot, label: `@${draft.selectionBot}` });
    const s = select(options, draft.selectionBot || '', (v) => {
      draft.selectionBot = v;
      armedClose = false;
      render();
    });
    s.dataset.focusKey = 'selection-bot';
    return field(t('settings.selectionBot'), s, { hint: t('settings.selectionBotHint'), error: errors.selectionBot });
  }

  function keyRow(action) {
    const list = draft.keybindings[action];
    const box = el('div', 'set-keys');
    for (const combo of list) {
      const chip = el('span', 'set-chip');
      const x = el('button', 'set-chip-x', '×');
      x.type = 'button';
      x.title = t('settings.removeKey', { key: label(combo) });
      x.setAttribute('aria-label', x.title);
      x.addEventListener('click', () => {
        draft.keybindings[action] = list.filter((c) => c !== combo);
        armedClose = false;
        render();
      });
      chip.append(el('kbd', null, label(combo)), x);
      box.append(chip);
    }
    if (!list.length) box.append(el('span', 'set-none', t('settings.none')));
    const recording = capture && capture.kind === 'key' && capture.action === action;
    if (recording) box.append(el('span', 'set-kbd recording', t('settings.record')), cancelRecordButton());
    else {
      const add = el('button', 'set-icon', '+');
      add.type = 'button';
      add.title = t('settings.addKey');
      add.setAttribute('aria-label', add.title);
      add.addEventListener('click', () => {
        capture = { kind: 'key', action };
        render();
      });
      box.append(add);
    }
    if (JSON.stringify(list) !== JSON.stringify(data.defaults.keybindings[action])) {
      const reset = el('button', 'set-icon', '↺');
      reset.type = 'button';
      reset.title = t('settings.resetKey');
      reset.setAttribute('aria-label', reset.title);
      reset.addEventListener('click', () => {
        draft.keybindings[action] = [...data.defaults.keybindings[action]];
        armedClose = false;
        render();
      });
      box.append(reset);
    }
    const row = field(t(`settings.actions.${action}`), box, { error: errors[`keybindings.${action}`] });
    row.dataset.action = action;
    return row;
  }

  function render() {
    if (!root || !data) return;
    const focusKey = document.activeElement && root.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    const agentOptions = data.agents
      .filter((a) => a.available || a.id === draft.defaultAgent)
      .map((a) => ({ value: a.id, label: a.label }));
    const general = [
      section(
        t('settings.sections.general'),
        field(t('settings.language'), select(data.languages.map((l) => ({ value: l, label: l === 'auto' ? t('settings.languageAuto') : LANGUAGE_NAMES[l] || l })), draft.language, (v) => { draft.language = v; }), { error: errors.language }),
        field(t('settings.defaultAgent'), select(agentOptions, draft.defaultAgent, (v) => { draft.defaultAgent = v; }), { error: errors.defaultAgent }),
        field(t('settings.defaultMode'), select(['read', 'edit'].map((m) => ({ value: m, label: opts.modeLabel(m) })), draft.defaultMode, (v) => { draft.defaultMode = v; }), { hint: t('settings.defaultsHint'), error: errors.defaultMode }),
        (() => {
          const box = el('div', 'set-inline');
          const n = el('input', 'set-number');
          n.type = 'number';
          n.min = '5';
          n.max = '3600';
          n.step = '1';
          n.value = String(draft.timeoutSec);
          n.dataset.focusKey = 'timeout';
          n.addEventListener('input', () => {
            draft.timeoutSec = n.value === '' ? NaN : Number(n.value);
            armedClose = false;
          });
          box.append(n, el('span', 'set-unit', t('settings.seconds')));
          return field(t('settings.timeout'), box, { error: errors.timeoutSec });
        })()
      ),
      section(
        t('settings.sections.window'),
        field(t('settings.alwaysOnTop'), toggle(draft.alwaysOnTop, (v) => { draft.alwaysOnTop = v; }), { error: errors.alwaysOnTop }),
        field(t('settings.tray'), toggle(draft.tray, (v) => { draft.tray = v; }), { error: errors.tray })
      ),
      section(
        t('settings.sections.notifications'),
        field(t('settings.notify'), select(['hidden', 'unfocused', 'never'].map((v) => ({ value: v, label: t(`settings.notifyOptions.${v}`) })), draft.notify, (v) => { draft.notify = v; }), { error: errors.notify }),
        field(t('settings.notifyPreview'), toggle(draft.notifyPreview, (v) => { draft.notifyPreview = v; })),
        field(t('settings.notifySound'), toggle(draft.notifySound, (v) => { draft.notifySound = v; }))
      ),
      section(t('settings.sections.history'), field(t('settings.savePrompts'), toggle(draft.savePrompts, (v) => { draft.savePrompts = v; }))),
      el('p', 'set-note', t('settings.fileOnly')),
    ];
    const shortcuts = [
      section(t('settings.sections.globalShortcut'), globalShortcutRow('shortcut'), globalShortcutRow('selectionShortcut'), selectionBotRow()),
      section(t('settings.sections.keys'), ...data.actions.map(keyRow)),
      section(
        t('settings.fixed.title'),
        ...(() => {
          const n = (k) => (data.keyNames || {})[k] || k;
          return [
            [n('Enter'), 'send'],
            [`Tab  /  ${n('Shift')}+Tab`, 'agentMode'],
            [n('Escape'), 'cancel'],
            [`${n('ArrowUp')} ${n('ArrowDown')}`, 'recall'],
            ['Ctrl+1…9', 'tabNumbers'],
            [n('Delete'), 'lists'],
          ];
        })().map(([keysText, what]) => {
          const box = el('div', 'set-keys');
          box.append(el('kbd', 'set-fixed', keysText));
          return field(t(`settings.fixed.${what}`), box);
        })
      ),
    ];

    // The pages, chosen with the tabs at the top.
    const tabs = el('div', 'set-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const p of ['general', 'keys', 'cli', 'bots']) {
      const b = el('button', 'set-tab', t(`settings.tabs.${p}`));
      b.type = 'button';
      b.dataset.page = p;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(page === p));
      if (p === 'bots' ? Object.keys(botErrors).length : Object.keys(errors).some((k) => k !== '_' && PAGE_OF_ERROR(k) === p)) b.classList.add('has-error');
      b.addEventListener('click', () => {
        if (page === p) return;
        page = p;
        capture = null;
        render();
      });
      tabs.append(b);
    }
    const body = el('div', 'set-body');
    body.setAttribute('role', 'tabpanel');
    body.append(...(page === 'bots' ? botsPage() : page === 'keys' ? shortcuts : page === 'cli' ? cliPage() : general));

    const bar = el('div', 'set-actions');
    const resetAll = el('button', 'set-btn outline', t('settings.resetAll'));
    resetAll.type = 'button';
    resetAll.addEventListener('click', () => {
      draft = clone(data.defaults);
      errors = {};
      armedClose = false;
      render();
      setMessage(t('settings.resetDone'));
    });
    const msg = el('span', 'set-message', message.text);
    msg.dataset.kind = message.kind;
    msg.setAttribute('role', 'status');
    const cancel = el('button', 'set-btn', t('settings.cancel'));
    cancel.type = 'button';
    cancel.addEventListener('click', () => close(true));
    const save = el('button', 'set-btn primary', t('settings.save'));
    save.type = 'button';
    save.disabled = !!data.configError;
    save.addEventListener('click', saveNow);
    // "Reset all" is about the configuration: not on the Bots page, nor on the
    // CLI page (it never lifts the folders of a CLI).
    resetAll.hidden = page === 'bots' || page === 'cli';
    bar.append(resetAll, msg, cancel, save);

    root.replaceChildren(tabs, body, bar);
    if (data.configError) setMessage(data.configError, 'err');
    if (focusKey) {
      const f = root.querySelector(`[data-focus-key="${focusKey}"]`);
      if (f) f.focus();
    }
    const rec = root.querySelector('.recording');
    if (rec) rec.scrollIntoView({ block: 'nearest' });
  }

  async function saveNow() {
    if (capture) return;
    const patch = changed();
    const bots = botPatches();
    if (!Object.keys(patch).length && !bots.length) {
      close(true);
      return;
    }
    // The bots first: a refused value shows on their page, nothing else is written.
    let state = null;
    for (const [id, p] of bots) {
      const r = await opts.api.saveBot(id, p);
      if (!r || r.errors) {
        botErrors[id] = (r && r.errors) || {};
        botSel = id;
        page = 'bots';
        render();
        setMessage(botErrors[id]._ || t('settings.hasErrors'), 'err');
        const first = root.querySelector('.set-error');
        if (first) first.scrollIntoView({ block: 'nearest' });
        return;
      }
      botData = { ...botData, bots: r.bots };
      delete botDrafts[id];
      delete botErrors[id];
      state = r.state;
    }
    if (!Object.keys(patch).length) {
      armedClose = false;
      opts.onSaved(state);
      render();
      setMessage(t('settings.bots.saved'), 'ok');
      return;
    }
    const res = await opts.api.saveSettings(patch);
    if (!res || res.errors) {
      errors = (res && res.errors) || {};
      // Show the page holding the first error, if it is not the current one.
      const pages = Object.keys(errors).filter((k) => k !== '_').map(PAGE_OF_ERROR);
      if (pages.length && !pages.includes(page)) page = pages[0];
      render();
      setMessage(errors._ || t('settings.hasErrors'), 'err');
      const first = root.querySelector('.set-error');
      if (first) first.scrollIntoView({ block: 'nearest' });
      return;
    }
    data = res.settings;
    draft = clone(data.values);
    errors = {};
    armedClose = false;
    opts.onSaved(res.state); // new language, shortcuts… applied to the whole window
    render();
    setMessage(t('settings.saved'), 'ok');
  }

  function close(discard) {
    capture = null;
    armedClose = false;
    if (discard && data) draft = clone(data.values);
    errors = {};
    botDrafts = {};
    botErrors = {};
    if ((creating && creating.busy) || (compacting && compacting.busy) || (drawing && drawing.busy)) opts.api.cancelBotDraft();
    compacting = null;
    drawing = null;
    creating = null;
    removeArmed = null;
    message = { text: '', kind: '' };
    opts.onClose();
  }

  // ---------- public ----------

  function init(rootEl, o) {
    root = rootEl;
    opts = o;
    window.addEventListener('keydown', onCaptureKey, true);
  }

  async function open(openWith = {}) {
    [data, botData] = await Promise.all([opts.api.getSettings(), opts.api.listBots()]);
    draft = clone(data.values);
    errors = {};
    botDrafts = {};
    botErrors = {};
    creating = null;
    compacting = null;
    drawing = null;
    removeArmed = null;
    if (!botList().some((b) => b.id === botSel)) botSel = botList()[0] ? botList()[0].id : null;
    capture = null;
    armedClose = false;
    message = { text: '', kind: '' };
    page = 'general';
    if (openWith && typeof openWith.proposal === 'string') await loadProposal(openWith.proposal);
    if (openWith && botList().some((b) => b.id === openWith.bot)) {
      page = 'bots';
      botSel = openWith.bot;
    }
    render();
    const first = root.querySelector('.set-body select, .set-body input, .set-body button');
    if (first) first.focus();
  }

  // A sheet of the bot maker: a new bot to create, or the changes of an
  // existing one, put in the form. Nothing is saved before "Create" or "Save".
  async function loadProposal(text) {
    const r = await opts.api.botProposal(text);
    page = 'bots';
    if (r.error) {
      message = { text: r.error, kind: 'err' };
      return;
    }
    const p = r.draft;
    // Asking for more than reading, or for commands: said plainly.
    const risky = p.maxMode !== 'read' || p.allow.length;
    const warn = risky ? ' ' + t('settings.bots.proposalRights', { mode: opts.modeLabel(p.maxMode), commands: p.allow.join(', ') || '—' }) : '';
    const target = r.target ? botList().find((b) => b.id === r.target) : null;
    if (target) {
      botSel = target.id;
      const d = draftOf(target);
      Object.assign(d, { label: p.label, description: p.description, soul: p.soul, maxMode: p.maxMode, allow: p.allow.join(', '), memoryOn: p.memoryOn, starters: (p.starters || []).join('\n'), autoCopy: p.autoCopy === true });
      if (RANK.indexOf(d.mode) > RANK.indexOf(p.maxMode)) d.mode = p.maxMode;
      message = { text: t('settings.bots.proposalChange', { bot: target.label }) + warn, kind: risky ? 'warn' : '' };
    } else {
      creating = { label: p.label, describe: '', busy: false, proposal: { ...p, allow: p.allow.join(', '), starters: (p.starters || []).join('\n') } };
      message = { text: t('settings.bots.proposalNew') + warn, kind: risky ? 'warn' : '' };
    }
  }

  /** Esc: closes, unless there are unsaved changes (first Esc warns, the second discards). */
  function requestClose() {
    if (capture) return false;
    if (isDirty() && !armedClose) {
      armedClose = true;
      setMessage(t('settings.unsaved'), 'warn');
      return false;
    }
    close(true);
    return true;
  }

  window.AskaSettings = { init, open, requestClose, isDirty, schedulesBox, botSchedules: (b) => botFields(b).schedules, isCapturing: () => !!capture };
})();
