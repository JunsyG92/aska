'use strict';
const { app, BrowserWindow, globalShortcut, ipcMain, dialog, screen, clipboard, Notification, session, shell, Tray, Menu, nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const { paths, loadConfig } = require('./config');
const { MODES, MODE_ORDER, resolveAgents, pathAllowed, isModel, buildInvocation, canPickModel, chooseModel, grantable } = require('./agents');
const { ConversationStore, MAX_ANSWER } = require('./conversations');
const { discoverModels } = require('./models');
const src = require('./sources');
const { shouldNotify, notificationContent, createNotifier } = require('./notify');
const { Tabs } = require('./tabs');
const { ownOf, drawPrompt, parseDrawing, svgUrl, keepDrawing, WISH_MAX, exportBot, parseBotFile, writeImported, BOT_FILE_MAX, MAKER_ID, botSheets, isRemote, addMemoryEntry, compactPrompt, parseCompact, replaceMemory, undoMemory, topicsIn, topicDocs, exportMemory, loadBots, saveBot, createBot, deleteBot, draftPrompt, parseDraft, DESCRIPTION_MAX, seedBots, systemText, fingerprint, invocationFor, importAvatar, clearAvatar } = require('./bots');
const sec = require('./security');
const { runAgent } = require('./runner');
const { resolveLaunch, buildCommand, extendedPath, commandLineExcess } = require('./launch');
const { buildId, runningInstance } = require('./build');
const { createTray } = require('./tray');
const { readSelection, quoteSelection, MAX_CHARS: MAX_SELECTION } = require('./selection');
const { keyLabels, ACTIONS } = require('./keys');
const { settingsView, validateSettings, mergeConfig, normalizeAccelerator } = require('./settings');
const gnome = require('./gnome');
const { LANGUAGES } = require('../i18n');
const { wantsCliOutput, printCli } = require('../cli');
const { t, getLanguage, uiStrings } = require('../i18n');

const P = paths();
const BUILD = buildId();
const INDEX = path.join(__dirname, '..', 'renderer', 'index.html');
const INDEX_URL = pathToFileURL(INDEX).href;
const WIN_W = 748; // initial size; the window then fits the panel
const WIN_H = 110;

// GlobalShortcuts portal: global shortcut on Wayland when the desktop supports it.
app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');

let win = null;
let cfg = null;
let agents = {};
let bots = {}; // custom bots (~/.aska/bots), read at startup and on reload
let offBots = {}; // bots turned off ("enabled": false): only listed in the settings
let warnings = [];
let trust = null;
let cwd = null; // folder of the active tab (and of new tabs)
const MAX_RUNS = 4; // simultaneous requests at most, across all tabs
let tray = null; // system tray icon
let runSeq = 0;
let dialogOpen = false;
let shortcutOk = false;
let selectionShortcutOk = false;
let quitting = false;
let mini = false; // panel collapsed into a pill
let botsMode = false; // the window shows the Bots mode instead of the chat
let pinned = null; // pinned: stays visible when clicking elsewhere (null = per config)
let unread = 0; // answers that arrived while the chat was out of sight
let notifier = null;
let savedPos = null; // anchor chosen by the user: left edge and BOTTOM edge of the window
let wide = false; // large view: 70 % of the screen, centered, to read the answers
let compactBounds = null; // window bounds just before the large view, to go back to them
let pendingSize = null; // size asked while the window was hidden, applied when it shows
let dragging = false; // something is being dragged over the window (documents to attach)
let blurTimer = null;
// Click outside: the chat fades, then hides after this delay. It leaves time to drag a
// file from another window onto it: the click that starts the drag takes the focus away.
const BLUR_GRACE_MS = 1500;
const WIDE_RATIO = 0.7;
let saveTimer = null;
let store = null; // saved conversations
let loader = null; // text of the documents and links attached to conversations (see sources.js)
let tabs = null; // open tabs (see tabs.js); each one carries its conversation and its running request
let savedTabs = null; // saved tabs, reopened at startup
const picked = {}; // model chosen per agent: { claude: 'opus' } (missing = default)
const extraModels = {}; // models typed in by hand, per agent
// Full name the CLI reported for a model it was given ("opus" -> "claude-opus-5-5"),
// per agent; "" is its default model. Shown in the model picker.
const resolvedModels = {};
const discovered = {}; // models reported by each CLI: { cursor: { models, error } }

// PATH extended with the usual CLI locations (see launch.js).
const searchPath = () => extendedPath();

// Environment passed to an agent: filtered, with the extended PATH above.
function agentEnv(agent) {
  return sec.setEnvVar(sec.buildEnv(process.env, agent.env, cfg.envPassthrough), 'PATH', searchPath());
}

// The folders a CLI may work in, for a message: "~/perso, ~/tools", or none.
const allowedText = (agent) => (agent.allowedPaths && agent.allowedPaths.length ? agent.allowedPaths.map(tilde).join(', ') : t('errors.noFolder'));

// Why a CLI may not work in a folder (outside the folders the user allowed it),
// or null. Aska's own empty folder holds nothing: every CLI may work there.
function folderRefusal(agent, folder) {
  if (typeof folder === 'string' && folder) {
    try {
      if (fs.realpathSync(folder) === fsRealWorkspace()) return null;
    } catch { /* missing: refused below if the CLI has folders */ }
  }
  return pathAllowed(agent, folder).ok ? null : t('errors.pathNotAllowed', { agent: agent.label, path: tilde(String(folder || '')), allowed: allowedText(agent) });
}

// Why a CLI may not receive the local files among documents ([{ source }]), or null.
function documentsRefusal(agent, loaded) {
  for (const l of loaded) {
    const p = l && l.source && l.source.kind === 'file' ? l.source.path : null;
    if (p && !pathAllowed(agent, p).ok) return t('errors.docNotAllowed', { agent: agent.label, path: tilde(p), allowed: allowedText(agent) });
  }
  return null;
}

// Runs an agent command (Windows: without cmd.exe for npm launchers). Every run
// goes through here: the folder the work belongs to (opts.scope, a task's
// repository rather than its worktree; else cwd) must be allowed to the CLI.
function launchAgent(agent, argv, opts, onEvent) {
  const refused = folderRefusal(agent, opts.scope || opts.cwd);
  if (refused) return { cancel() {}, done: Promise.resolve({ ok: false, reason: 'spawn-error', error: refused, durationMs: 0, stderrTail: '' }) };
  let cmd;
  try {
    cmd = buildCommand(agent.launch, argv);
  } catch (e) {
    return { cancel() {}, done: Promise.resolve({ ok: false, reason: 'spawn-error', error: e.message, durationMs: 0, stderrTail: '' }) };
  }
  return runAgent({ ...opts, bin: cmd.command, argv: cmd.args, verbatim: cmd.verbatim, env: agentEnv(agent) }, onEvent);
}

// How far a command goes beyond the system's limit (the history fed back is cut
// down then: prompt passed as an argument by Copilot, Cursor), and whether some
// arguments can be passed at all (cmd.exe launcher: no argument with spaces).
function commandFit(agent) {
  const env = agentEnv(agent);
  return {
    excess: (i) => {
      let cmd;
      try {
        cmd = buildCommand(agent.launch, i.argv);
      } catch {
        return 0; // refused by cmd.exe: launchAgent reports it
      }
      return commandLineExcess(cmd.command, cmd.args, { verbatim: cmd.verbatim, env });
    },
    canPass: (args) => {
      try {
        buildCommand(agent.launch, args);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// System languages, most preferred first (decides the language when "language" is "auto").
function systemLangs() {
  try {
    const langs = app.getPreferredSystemLanguages();
    if (langs.length) return langs;
  } catch { /* older Electron or not ready */ }
  return [app.getLocale()];
}

function loadEverything() {
  const c = loadConfig(P.config, { systemLangs: systemLangs() });
  cfg = c.config;
  const a = resolveAgents(cfg.agents);
  agents = a.agents;
  warnings = [...c.warnings, ...a.warnings];
  for (const agent of Object.values(agents)) {
    const r = sec.resolveBinary(agent.bin, { override: agent.binOverride, envPath: searchPath(), avoid: agent.avoidPath });
    agent.binPath = r.path || null;
    agent.binError = r.error || null;
    if (agent.binPath) {
      const l = resolveLaunch(agent.binPath, { envPath: searchPath() });
      if (l.error) {
        agent.binPath = null;
        agent.binError = l.error;
      } else agent.launch = l;
    }
  }
  // After the agents: a bot's agent must exist.
  // First launch: the example bots, in the interface's language, for the
  // default agent (else the first one installed). Never again afterwards.
  const usable = Object.values(agents).filter((x) => x.binPath);
  const seedAgent = (agents[cfg.defaultAgent] && agents[cfg.defaultAgent].binPath ? agents[cfg.defaultAgent] : usable[0] || agents.claude || {}).id;
  if (seedAgent) seedBots(P.bots, { lang: getLanguage(), agent: seedAgent });
  const b = loadBots(P.bots, { agents, allowAutoMode: cfg.allowAutoMode });
  bots = b.bots;
  offBots = b.off;
  warnings.push(...b.warnings);
  trust = new sec.TrustStore(P.trust);
  sec.ensurePrivateDir(P.workspace);
  if (!cwd) {
    const st = sec.readOwnedJson(P.state);
    const saved = st.data && typeof st.data.cwd === 'string' ? st.data.cwd : null;
    const d = st.data || {};
    for (const [k, v] of Object.entries(d.models && typeof d.models === 'object' ? d.models : {})) {
      if (Object.hasOwn(agents, k) && isModel(v)) picked[k] = v;
    }
    for (const [k, v] of Object.entries(d.extraModels && typeof d.extraModels === 'object' ? d.extraModels : {})) {
      if (Object.hasOwn(agents, k) && Array.isArray(v)) extraModels[k] = v.filter(isModel).slice(0, 12);
    }
    for (const [k, v] of Object.entries(d.resolvedModels && typeof d.resolvedModels === 'object' ? d.resolvedModels : {})) {
      if (!Object.hasOwn(agents, k) || !v || typeof v !== 'object') continue;
      const ok = Object.entries(v).filter(([from, to]) => (from === '' || isModel(from)) && isModel(to)).slice(0, 30);
      if (ok.length) resolvedModels[k] = Object.fromEntries(ok);
    }
    if (typeof d.pinned === 'boolean') pinned = d.pinned;
    savedTabs = { ids: d.tabs, active: d.activeTab };
    const pos = st.data && st.data.pos;
    if (pos && Number.isInteger(pos.x) && Number.isInteger(pos.bottom)) savedPos = { x: pos.x, bottom: pos.bottom };
    cwd = saved && !sec.checkWorkdir(saved, 'read').error ? saved : P.workspace;
  }
  if (pinned === null) pinned = !cfg.hideOnBlur;
  notifier = createNotifier({
    Notification,
    sound: cfg.notifySound,
    logFile: process.env.ASKA_NOTIFY_LOG || null,
    onClick: (cid) => {
      openConversationById(cid);
      showWindow();
    },
  });
  store = new ConversationStore(P.conversations, { persist: cfg.savePrompts });
  // PDFs are read through pdftotext when it is installed (same checks as an agent's binary).
  const pdftotext = sec.resolveBinary(['pdftotext'], { envPath: searchPath() }).path || null;
  if (!loader) loader = new src.SourceLoader({ pdftotext });
  else loader.pdftotext = pdftotext;
  if (!tabs) {
    tabs = new Tabs(store);
    tabs.restore(cfg.savePrompts && savedTabs ? savedTabs.ids : [], savedTabs && savedTabs.active, cwd);
    syncCwd();
  } else tabs.store = store; // --reload
}

// The working folder follows the active tab (a folder that is gone falls back to the scratch space).
function syncCwd() {
  const c = tabs.active().conv.cwd;
  cwd = typeof c === 'string' && !sec.checkWorkdir(c, 'read').error ? c : P.workspace;
}

// Tab bar on the interface side.
function publicTabs() {
  return tabs.list.map((t) => {
    const last = t.conv.turns[t.conv.turns.length - 1];
    return {
      id: t.id,
      title: t.conv.title || (last ? last.prompt.slice(0, 60) : ''),
      color: last && agents[last.agent] ? agents[last.agent].color : null,
      // Bot of the last turn, if it still exists: the tab shows it.
      bot: last && typeof last.bot === 'string' && Object.hasOwn(bots, last.bot) ? { id: last.bot, label: bots[last.bot].label, color: bots[last.bot].color, avatar: bots[last.bot].avatar, image: bots[last.bot].image } : null,
      running: !!t.run,
      unread: t.unread,
      active: t.id === tabs.activeId,
    };
  });
}

function pushTabs() {
  if (win && !win.isDestroyed()) win.webContents.send('aska:tabs', publicTabs());
  refreshTray();
}

function fsRealWorkspace() {
  try {
    return require('fs').realpathSync(P.workspace);
  } catch {
    return P.workspace;
  }
}

function saveState() {
  try {
    const open = tabs && cfg.savePrompts ? tabs.serialize() : {};
    sec.writePrivate(P.state, JSON.stringify({ cwd, pos: savedPos, models: picked, extraModels, resolvedModels, pinned, ...open }));
  } catch { /* state is a convenience, not a necessity */ }
}

// Folders are resolved (realpath): the home folder may be reached through a link
// (macOS /var -> /private/var, Fedora Silverblue /home -> /var/home), so both forms count.
// "~/projects" (as the window shows folders) back to an absolute path.
const homePath = (p) => (p === '~' || p.startsWith('~/') || p.startsWith('~' + path.sep) ? path.join(os.homedir(), p.slice(1)) : p);
const tilde = (p) => {
  if (p === P.workspace || p === fsRealWorkspace()) return t('app.scratch');
  const home = os.homedir();
  let real = home;
  try {
    real = require('fs').realpathSync(home);
  } catch { /* missing home: as is */ }
  for (const h of new Set([home, real])) {
    if (p === h) return '~';
    if (p.startsWith(h + path.sep)) return '~' + p.slice(h.length);
  }
  return p;
};

// Model used for an agent: choice in the UI, else config, else the CLI's default.
function modelFor(a) {
  return picked[a.id] || a.model || null;
}

// The CLI was given `asked` (null: its default) and reports `used`: remembered when they differ.
function noteResolved(agentId, asked, used) {
  const from = asked || '';
  if (!isModel(used) || used === asked) return;
  const r = resolvedModels[agentId] || (resolvedModels[agentId] = Object.create(null));
  if (r[from] === used) return;
  if (!Object.hasOwn(r, from) && Object.keys(r).length >= 30) return;
  r[from] = used;
  saveState();
}

function publicTurn(t) {
  const a = agents[t.agent];
  return {
    agentId: t.agent,
    label: t.label || t.agent,
    color: a ? a.color : '#888888',
    bot: typeof t.bot === 'string' ? t.bot : null,
    botLabel: typeof t.botLabel === 'string' ? t.botLabel : null,
    model: t.model || null,
    mode: t.mode,
    prompt: t.prompt,
    answer: t.answer,
    status: t.status,
    notice: t.notice || null,
    durationMs: t.durationMs || 0,
    sources: Number.isInteger(t.sources) ? t.sources : 0,
    topics: Array.isArray(t.topics) ? t.topics.filter((x) => typeof x === 'string') : [],
    attached: Array.isArray(t.attached) ? t.attached : [],
    // A scheduled answer: the facts it proposes to remember, and those already kept.
    ts: t.ts,
    facts: Array.isArray(t.facts) ? t.facts.filter((x) => typeof x === 'string') : [],
    remembered: Array.isArray(t.remembered) ? t.remembered.filter(Number.isInteger) : [],
  };
}

// Documents and links of a conversation, for the UI (readable paths).
function publicSources(conv) {
  return (conv.sources || []).map((s) => ({ key: src.keyOf(s), kind: s.kind, label: sourceLabel(s), sent: s.sent === true }));
}

const sourceLabel = (s) => (s.kind === 'url' ? s.url : tilde(s.path));

/**
 * Documents added since the last message: they go with this one. They leave the
 * field and show in the thread under the message; they stay in the conversation.
 */
function attachFresh(conv, turn, loaded) {
  const fresh = (conv.sources || []).filter((s) => !s.sent);
  if (!fresh.length) return;
  const failed = new Set(loaded.filter((l) => l.error).map((l) => src.keyOf(l.source)));
  turn.attached = fresh.map((s) => ({ kind: s.kind, label: sourceLabel(s), ...(failed.has(src.keyOf(s)) ? { error: true } : {}) }));
  for (const s of fresh) s.sent = true;
}

// Conversation list for the UI: agent colors and readable folder.
function publicList() {
  return store.list().map((c) => ({
    id: c.id,
    title: c.title,
    updatedAt: c.updatedAt,
    turns: c.turns,
    preview: c.preview,
    cwd: c.cwd ? tilde(c.cwd) : null,
    toSee: c.toSee,
    failed: c.failed,
    agents: c.agents.map((label, i) => ({ label, color: agents[c.agentIds[i]] ? agents[c.agentIds[i]].color : '#888888' })),
  }));
}

function publicState() {
  const list = Object.values(agents).map((a) => ({
    id: a.id,
    label: a.label,
    color: a.color,
    available: !!a.binPath,
    error: a.binError,
    install: a.install || null,
    modes: MODE_ORDER.filter((m) => a.modes[m] && (m !== 'auto' || cfg.allowAutoMode)),
    canPickModel: canPickModel(a),
    models: [...new Set([...(a.models || []), ...(extraModels[a.id] || [])])],
    // An agent that needs a model (Ollama): show the one that will really be used.
    model: modelFor(a) || defaultModel(a),
  }));
  return {
    lang: getLanguage(),
    strings: uiStrings(),
    // Shortcuts inside the window: parsed combos by action, and their labels for {key:…} in the strings.
    keys: cfg.keybindings,
    keyLabels: keyLabels(cfg.keybindings),
    agents: list,
    modes: Object.fromEntries(MODE_ORDER.map((m) => [m, { label: MODES[m].label, hint: MODES[m].hint }])),
    defaultAgent: cfg.defaultAgent,
    defaultMode: cfg.defaultMode,
    allowAutoMode: cfg.allowAutoMode,
    commands: Object.values(cfg.commands || {}),
    // Public fields only: the personality stays in the main process.
    bots: Object.values(bots).map((b) => ({ id: b.id, label: b.label, description: b.description, color: b.color, agent: b.agent, fallbackFor: b.fallbackFor, hasCommands: b.allow.length > 0, model: b.model, mode: b.mode, maxMode: b.maxMode, avatar: b.avatar, image: b.image, cwd: b.cwd, starters: b.starters, autoCopy: b.autoCopy })),
    cwd: tilde(cwd),
    cwdIsScratch: cwd === P.workspace,
    shortcut: shortcutOk ? cfg.shortcut : null,
    warnings,
    history: cfg.savePrompts ? sec.readRecentPrompts(P.audit) : [],
    running: !!tabs.active().run,
    // Running request of the active tab: the interface reattaches to it to follow the answer.
    run: tabs.active().run ? { id: tabs.active().run.id } : null,
    conversation: { id: tabs.active().conv.id, title: tabs.active().conv.title, turns: tabs.active().conv.turns.map(publicTurn), sources: publicSources(tabs.active().conv) },
    tabs: publicTabs(),
    historyEnabled: cfg.savePrompts,
    pinned,
    unread,
    inbox: inboxCount(),
    botsRunning: botsRunning(),
  };
}

/** Agent that needs a model (Ollama) with none chosen: the first one installed. */
function defaultModel(agent) {
  const known = agent.requiresModel && discovered[agent.id] && discovered[agent.id].models[0];
  return known ? known.id : null;
}

/**
 * The model of a request: the bot's (on its own agent; null: the CLI's default,
 * unless the agent needs one), else the one picked for the agent, else its
 * default one. The same everywhere: tabs, subtasks, orchestrator, drafts.
 */
function modelOf(agent, bot = null) {
  return chooseModel(agent, { bot, picked: modelFor(agent), fallback: () => defaultModel(agent) });
}

function createWindow() {
  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: cfg.alwaysOnTop,
    hasShadow: false,
    title: 'Aska',
    icon: path.join(__dirname, '..', '..', 'assets', 'aska.svg'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      // Answers keep arriving while the chat is hidden: a throttled hidden window could
      // stall right after a resize (seen on X11), and the reply would never show.
      backgroundThrottling: false,
      devTools: !app.isPackaged && process.env.ASKA_DEVTOOLS === '1',
    },
  });
  win.setMenu(null);
  if (cfg.alwaysOnTop) win.setAlwaysOnTop(true, 'floating');
  // macOS: also visible on top of a full-screen application.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // The position chosen by moving the window is kept.
  win.on('moved', () => {
    // The large view is centered, and an animation passes through other places: the anchor stays the compact one.
    if ((wide && !mini) || anim) return;
    const b = win.getBounds();
    savedPos = { x: b.x, bottom: b.y + b.height };
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveState, 400);
  });

  // The UI only loads its local file: no navigation, no window, no webview.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-redirect', (e) => e.preventDefault());
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Click outside: the chat hides, unless it is pinned or collapsed into a pill
  // (whose whole point is to stay visible while you work).
  win.on('blur', () => {
    if (pinned || mini || botsMode || dialogOpen || dragging || win.webContents.isDevToolsOpened() || !win.isVisible()) return;
    clearTimeout(blurTimer);
    win.webContents.send('aska:fading', true);
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (win && !win.isDestroyed() && !dragging) hideWindow();
    }, BLUR_GRACE_MS);
  });
  win.on('focus', cancelBlurHide);
  win.on('show', refreshTray);
  win.on('hide', refreshTray);
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      hideWindow();
    }
  });
  win.loadFile(INDEX);
}

function setBoundsNow(b) {
  win.setResizable(true);
  win.setBounds(b);
  win.setResizable(false);
}

/** Large view: 70 % of the screen the window is on, centered. */
function wideBounds() {
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  const size = (total, min) => Math.round(Math.min(total - 16, Math.max(min, total * WIDE_RATIO)));
  const width = size(wa.width, 748);
  const height = size(wa.height, 420);
  return { x: Math.round(wa.x + (wa.width - width) / 2), y: Math.round(wa.y + (wa.height - height) / 2), width, height };
}

// The window is only moved or resized while it is shown: on X11, resizing a window
// that is being hidden can end the X connection (and Aska with it).
const canMove = () => !!win && win.isVisible() && !hideTimer;

// ----- window animation between the normal size and the large view -----
// The window itself moves and grows frame by frame (the panel fills it meanwhile),
// so the edges, the shadow and the content stay in place: no jump.
const ANIM_MS = 260;
let anim = null; // { timer, resolve }

const sameBounds = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
// Fast at first, gentle at the end: the window "settles" in place.
const easeOut = (t) => 1 - Math.pow(1 - t, 4);

function stopAnim() {
  if (!anim) return;
  clearInterval(anim.timer);
  if (win && !win.isDestroyed()) win.setResizable(false);
  const done = anim.resolve;
  anim = null;
  done();
}

/** Animates the window to `to`; resolves at the end (or when interrupted). */
function animateBounds(to, ms = ANIM_MS) {
  stopAnim();
  const from = win.getBounds();
  if (sameBounds(from, to) || ms <= 0) {
    if (!sameBounds(from, to)) setBoundsNow(to);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const start = Date.now();
    win.setResizable(true);
    const step = () => {
      if (!canMove()) return stopAnim(); // hidden meanwhile: the next show places it
      const k = easeOut(Math.min(1, (Date.now() - start) / ms));
      const at = (a, b) => Math.round(a + (b - a) * k);
      win.setBounds({ x: at(from.x, to.x), y: at(from.y, to.y), width: at(from.width, to.width), height: at(from.height, to.height) });
      if (k >= 1) stopAnim();
    };
    anim = { timer: setInterval(step, 1000 / 60), resolve };
    step();
  });
}

/**
 * Applies the large view (or leaves it) to the shown window. `compact` is the
 * size the panel will have at the normal size (measured by the interface), so
 * that the window lands right on it.
 */
function applyLayout({ compact = null, animate = false } = {}) {
  if (!canMove() || mini) {
    stopAnim();
    return Promise.resolve();
  }
  const ms = animate ? ANIM_MS : 0;
  if (wide) {
    if (!compactBounds) compactBounds = win.getBounds();
    return animateBounds(wideBounds(), ms);
  }
  if (!compactBounds) return Promise.resolve();
  // Back where it was, bottom edge fixed: the input does not move from where it was.
  const back = compactBounds;
  compactBounds = null;
  const wa = screen.getDisplayMatching(back).workArea;
  const width = compact ? Math.round(Math.min(Math.max(compact.w, 120), wa.width - 16)) : back.width;
  const height = compact ? Math.round(Math.min(Math.max(compact.h, 40), wa.height - 16)) : back.height;
  const bottom = back.y + back.height;
  const target = { x: Math.min(Math.max(back.x, wa.x), wa.x + wa.width - width), y: Math.max(wa.y, bottom - height), width, height };
  return animateBounds(target, ms);
}

function cancelBlurHide() {
  clearTimeout(blurTimer);
  blurTimer = null;
  if (win && !win.isDestroyed()) win.webContents.send('aska:fading', false);
}

function showWindow() {
  if (!win) return;
  cancelBlurHide();
  if (!win.isVisible() && wide && !mini) {
    if (!compactBounds) compactBounds = win.getBounds();
    setBoundsNow(wideBounds());
  } else if (!win.isVisible()) {
    if (compactBounds) {
      // The large view was left while hidden.
      setBoundsNow(compactBounds);
      compactBounds = null;
    }
    if (pendingSize) {
      win.setResizable(true);
      win.setSize(pendingSize.w, pendingSize.h);
      win.setResizable(false);
      pendingSize = null;
    }
    const [w, h] = win.getSize();
    let pos = null;
    if (savedPos) {
      // The saved position is reused only if it is still on a screen.
      const top = savedPos.bottom - h;
      const wa = screen.getDisplayMatching({ x: savedPos.x, y: top, width: w, height: h }).workArea;
      const inside = savedPos.x + 80 > wa.x && savedPos.x < wa.x + wa.width - 80 && top >= wa.y && savedPos.bottom <= wa.y + wa.height + 40;
      if (inside) pos = { x: savedPos.x, y: top };
    }
    if (!pos) {
      // Default: centered, input at about two thirds of the screen; the thread grows upward.
      const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      pos = { x: Math.round(wa.x + (wa.width - w) / 2), y: Math.round(wa.y + wa.height * 0.68) - h };
    }
    win.setPosition(pos.x, pos.y);
  }
  win.show();
  win.focus();
  if (!mini) setUnread(0);
  win.webContents.send('aska:shown', publicState());
}

let hideTimer = null;
function hideWindow() {
  cancelBlurHide();
  stopAnim();
  if (!win || !win.isVisible() || hideTimer) return;
  win.webContents.send('aska:will-hide');
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (win && !win.isDestroyed()) win.hide();
  }, 150);
}

function setUnread(n) {
  unread = n;
  if (win && !win.isDestroyed()) win.webContents.send('aska:unread', unread);
}

// Reopens a saved conversation in a tab (and its working folder, which session
// resume depends on).
function openConversationById(cid) {
  if (typeof cid !== 'string' || !cid) return { error: t('errors.conversationNotFound') };
  const r = tabs.open(cid);
  if (r.error) return r;
  markSeen(r.tab.conv);
  syncCwd();
  saveState();
  pushTabs();
  return { ok: true };
}

function toggleWindow() {
  if (win && win.isVisible() && win.isFocused() && !mini) hideWindow();
  else showWindow();
}

// ---------- what the bots do now (Bots mode, and the count on its button) ----------

/** The bots at work: in the tabs, in the tasks, and at their set times. */
function botsRunning() {
  const list = [];
  for (const tab of tabs ? tabs.running() : []) {
    const last = tab.conv.turns[tab.conv.turns.length - 1];
    if (tab.run.botId && last) list.push({ kind: 'tab', id: tab.id, bot: tab.run.botId, label: tab.run.label, text: last.prompt.slice(0, 200), since: last.ts });
  }
  for (const task of taskEngine ? taskEngine.list() : []) {
    for (const s of task.subtasks) {
      if (s.status === 'running') list.push({ kind: 'task', id: task.id, n: s.n, bot: s.botDir ? null : s.botId, label: s.botLabel || s.botId, text: task.goal.slice(0, 200), since: s.startedAt });
    }
  }
  for (const [id, r] of scheduler ? scheduler.running : []) list.push({ kind: 'schedule', id, bot: r.botId, label: r.label, text: r.prompt.slice(0, 200), since: new Date(r.at).toISOString() });
  return list;
}

// Sent once for changes that come together.
let botsDue = false;
function pushBots() {
  if (botsDue) return;
  botsDue = true;
  setImmediate(() => {
    botsDue = false;
    if (win && !win.isDestroyed()) win.webContents.send('aska:bots', botsRunning());
  });
}

// ---------- system tray icon ----------

function refreshTray() {
  pushBots();
  if (!tray) return;
  const labels = [...(tabs ? tabs.running().map((tab) => tab.run.label) : []), ...(scheduler ? [...scheduler.running.values()].map((r) => r.label) : [])];
  tray.update({ running: labels.length, agentLabels: labels, visible: !!win && win.isVisible(), toSee: inboxCount() });
}

function setupTray() {
  if (!cfg.tray) {
    if (tray) tray.destroy();
    tray = null;
    return;
  }
  if (tray) return refreshTray();
  try {
    tray = createTray({ Tray, Menu, nativeImage }, {
      // The menu takes focus away from the window: rely on its visibility only.
      toggle: () => (win && win.isVisible() ? hideWindow() : showWindow()),
      new: () => {
        if (!win) return;
        showWindow();
        // Same path as Ctrl+N in the UI: a new tab.
        win.webContents.send('aska:new-conversation');
      },
      // Cancels every running request, across all tabs.
      cancel: () => {
        for (const tab of tabs ? tabs.running() : []) tab.run.handle.cancel();
        if (scheduler) scheduler.cancelAll();
        if (taskEngine) taskEngine.stopAll();
      },
      inbox: () => {
        if (!win) return;
        showWindow();
        win.webContents.send('aska:open-inbox');
      },
      tasks: () => {
        if (!win) return;
        showWindow();
        win.webContents.send('aska:open-tasks');
      },
      settings: () => {
        if (!win) return;
        showWindow();
        win.webContents.send('aska:open-settings');
      },
      quit: () => {
        quitting = true;
        app.quit();
      },
    });
  } catch (e) {
    tray = null;
    warnings.push(t('tray.unavailable', { error: e.message }));
    return;
  }
  refreshTray();
}

function registerShortcut() {
  globalShortcut.unregisterAll();
  const register = (accel, fn) => {
    try {
      return globalShortcut.register(accel, fn);
    } catch {
      return false;
    }
  };
  shortcutOk = !!cfg.shortcut && register(cfg.shortcut, toggleWindow);
  if (cfg.shortcut && !shortcutOk) warnings.push(t('app.shortcutUnavailable', { shortcut: cfg.shortcut }));
  selectionShortcutOk = !!cfg.selectionShortcut && register(cfg.selectionShortcut, askAboutSelection);
  if (cfg.selectionShortcut && !selectionShortcutOk) {
    warnings.push(t('app.selectionShortcutUnavailable', { shortcut: cfg.selectionShortcut }));
  }
  // A bot's own shortcut (bot.json "shortcut"): Aska opens on that bot. One
  // taken by Aska or by another bot is left out, and said.
  // Registered again after a change: the warnings of the previous time go away.
  if (botShortcutWarnings.size) warnings = warnings.filter((w) => !botShortcutWarnings.has(w));
  botShortcutWarnings.clear();
  const taken = new Set([cfg.shortcut, cfg.selectionShortcut].filter(Boolean));
  for (const b of Object.values(bots)) {
    if (!b.shortcut) continue;
    if (taken.has(b.shortcut) || !register(b.shortcut, () => openBot(b.id))) {
      const w = t('app.botShortcutUnavailable', { shortcut: b.shortcut, bot: b.label, id: b.id });
      botShortcutWarnings.add(w);
      warnings.push(w);
      continue;
    }
    taken.add(b.shortcut);
  }
  botShortcuts = shortcutKey();
}

// The bots' shortcuts as registered: registered again only when they change.
let botShortcuts = '';
const botShortcutWarnings = new Set();
const shortcutKey = () => Object.values(bots).filter((b) => b.shortcut).map((b) => `${b.id}=${b.shortcut}`).sort().join(',');

// A bot's shortcut, or "aska --bot=<id>": the window shows up with a tab on
// that bot (the current one when empty, else a new one). Nothing is sent.
function openBot(id) {
  if (!win || win.isDestroyed() || !Object.hasOwn(bots, id)) return;
  showWindow();
  win.webContents.send('aska:open-bot', { bot: id });
}

// "Ask about the selection": the window shows up with the selected text quoted
// in the field (see selection.js). Nothing is sent.
async function askAboutSelection() {
  if (!win) return;
  const sel = await readSelection(clipboard);
  if (!win || win.isDestroyed()) return;
  showWindow();
  win.webContents.send('aska:selection', {
    quote: sel.text ? quoteSelection(sel.text) : null,
    // The bot chosen for the selection (settings): the tab switches to it, as with "@".
    bot: cfg.selectionBot && Object.hasOwn(bots, cfg.selectionBot) ? cfg.selectionBot : null,
    source: sel.source,
    truncated: sel.truncated,
    max: MAX_SELECTION,
  });
}

// ---------- settings panel (see settings.js) ----------

// GNOME: the global shortcut is a GNOME custom shortcut, set through gsettings
// (absolute path, no shell): the system one first (see gnome.js). null when not in a GNOME session.
function gnomeRunner() {
  if (!gnome.isGnomeSession()) return null;
  const bin = gnome.systemGsettings() || sec.resolveBinary(['gsettings'], { envPath: searchPath() }).path;
  if (!bin) return null;
  const r = { path: bin };
  const { execFile } = require('child_process');
  return (args) => new Promise((resolve, reject) => {
    execFile(r.path, args, { timeout: 5000 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)));
  });
}

async function settingsGet() {
  const view = settingsView(cfg);
  const run = gnomeRunner();
  let gnomeInfo = { active: false };
  if (run) {
    try {
      const g = await gnome.readShortcut(run);
      const s = await gnome.readShortcut(run, gnome.ENTRIES.selection);
      gnomeInfo = { active: true };
      view.values.shortcut = g.binding;
      view.values.selectionShortcut = s.binding;
    } catch (e) {
      gnomeInfo = { active: false, error: e.message }; // gsettings unusable: Aska's own shortcut
    }
  }
  const r = sec.readOwnedJson(P.config);
  const names = Object.fromEntries(['Ctrl', 'Alt', 'Shift', 'Meta', 'Super', 'Space', 'Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'Delete', 'Tab', 'PageUp', 'PageDown', 'Home', 'End', 'Insert'].map((k) => [k, t(`keys.names.${k}`)]));
  return {
    ...view,
    actions: ACTIONS,
    languages: ['auto', ...LANGUAGES],
    agents: Object.values(agents).map((a) => ({ id: a.id, label: a.label, available: !!a.binPath })),
    gnome: gnomeInfo,
    keyNames: names,
    configError: r.error || null,
  };
}

async function settingsSave(patch) {
  const v = validateSettings(patch, { agentIds: Object.keys(agents), botIds: [...Object.keys(bots), ...Object.keys(offBots)] });
  if (Object.keys(v.errors).length) return { errors: v.errors };
  // The file is re-read as is, so that what the panel does not manage (agents…) is kept.
  const r = sec.readOwnedJson(P.config);
  if (r.error) return { errors: { _: r.error } };
  const values = { ...v.values };
  const run = gnomeRunner();
  // GNOME handles the global shortcuts: Aska does not register them too.
  for (const [k, entry] of [['shortcut', gnome.ENTRIES.toggle], ['selectionShortcut', gnome.ENTRIES.selection]]) {
    if (!run || !Object.hasOwn(values, k)) continue;
    try {
      await gnome.writeShortcut(run, values[k], gnome.toggleCommand({ appPath: app.getAppPath(), flag: entry.flag }), entry);
    } catch (e) {
      return { errors: { [k]: t('settings.errors.gnome', { error: e.message }) } };
    }
    values[k] = false;
  }
  try {
    const merged = mergeConfig(r.missing ? {} : r.data, values);
    sec.writePrivate(P.config, JSON.stringify(merged, null, 2) + '\n');
  } catch (e) {
    return { errors: { _: t('settings.errors.write', { error: e.message }) } };
  }
  // Applied at once, as with "aska --reload".
  loadEverything();
  registerShortcut();
  setupTray();
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(!!cfg.alwaysOnTop, 'floating');
  return { ok: true, state: publicState(), settings: await settingsGet() };
}

// ---------- IPC (each call checks its sender and its arguments) ----------

function fromOurUi(event) {
  return !!win && event.sender === win.webContents && event.senderFrame && event.senderFrame.url === INDEX_URL;
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, arg) => {
    if (!fromOurUi(event)) throw new Error('sender rejected');
    return fn(arg);
  });
}

function send(payload) {
  if (win && !win.isDestroyed()) win.webContents.send('aska:run-event', payload);
}

// A conversation with documents: their text is loaded first (files read, pages
// fetched, both cached), then the request starts as usual.
async function run(req) {
  const tab = req && typeof req === 'object' && typeof req.tabId === 'string' ? tabs.get(req.tabId) : null;
  if (!tab || !(tab.conv.sources || []).length) return startRun(req);
  if (tab.run || tab.loading) return { error: t('errors.tabBusy') };
  tab.loading = true;
  let loaded;
  try {
    loaded = await loader.load(tab.conv.sources);
  } finally {
    tab.loading = false;
  }
  return startRun(req, loaded);
}

function startRun(req, loaded = []) {
  if (!req || typeof req !== 'object') return { error: t('errors.invalidRequest') };
  const tab = typeof req.tabId === 'string' ? tabs.get(req.tabId) : null;
  if (!tab) return { error: t('errors.tabNotFound') };
  if (tab.run) return { error: t('errors.tabBusy') };
  // The limit counts the subtasks of the tasks too (when the task module is loaded).
  if (tabs.running().length + (taskEngine ? taskEngine.active : 0) + (scheduler ? scheduler.active : 0) >= MAX_RUNS) return { error: t('errors.tooManyRuns', { max: MAX_RUNS }) };
  const conv = tab.conv;
  const { agentId, mode, prompt, trust: trustChoice } = req;
  const agent = typeof agentId === 'string' && Object.hasOwn(agents, agentId) ? agents[agentId] : null;
  if (!agent) return { error: t('errors.unknownAgent') };
  if (!agent.binPath) return { error: t('errors.agentUnavailable', { agent: agent.label, error: agent.binError }) };
  if (!MODE_ORDER.includes(mode)) return { error: t('errors.unknownMode') };
  if (mode === 'auto' && !cfg.allowAutoMode) {
    return { error: t('errors.autoDisabled') };
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100000) return { error: t('errors.invalidPrompt') };
  // Bot chosen in the window: its personality, and a mode ceiling checked here, not only in the UI.
  let bot = null;
  if (req.botId !== undefined && req.botId !== null) {
    bot = typeof req.botId === 'string' && Object.hasOwn(bots, req.botId) ? bots[req.botId] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    if (MODE_ORDER.indexOf(mode) > MODE_ORDER.indexOf(bot.maxMode)) {
      return { error: t('errors.botMaxMode', { bot: bot.label, mode: MODES[mode].label }) };
    }
  }

  const tabCwd = typeof conv.cwd === 'string' && !sec.checkWorkdir(conv.cwd, 'read').error ? conv.cwd : P.workspace;
  const dir = sec.checkWorkdir(tabCwd, mode, os.homedir(), [fsRealWorkspace()]);
  if (dir.error) return { error: dir.error };
  // The folders the user allowed this CLI: its folder, and the files it would be sent.
  const refused = folderRefusal(agent, dir.path) || documentsRefusal(agent, loaded);
  if (refused) return { error: refused };

  // Writing to a folder requires the user's explicit approval.
  // Some CLIs (Cursor) also require vouching for the folder's content, even
  // when reading: same approval, except in Aska's own empty folder.
  const contentTrust = !!agent.trustFlag && dir.path !== fsRealWorkspace();
  if ((mode !== 'read' || contentTrust) && !trust.isTrusted(dir.path)) {
    if (trustChoice === 'always') trust.add(dir.path);
    else if (trustChoice !== 'once') {
      return { needsTrust: true, cwd: tilde(dir.path), agent: agent.label, mode, reason: mode !== 'read' ? 'write' : 'content' };
    }
  }

  // Remote actions of the bot (push, PR, workflow…), in a writing mode and for
  // a CLI that applies allowed commands: with the "ask" policy, confirmed for
  // this request, always for this folder, or left out ("without").
  // Its commands never follow the bot to another agent ("/agent").
  const own = bot && bot.agent === agent.id ? bot.allow : [];
  let granted = own;
  const remoteCmds = mode !== 'read' ? grantable(agent, own).filter(isRemote) : [];
  if (remoteCmds.length && bot.remote !== 'auto' && !trust.isRemoteTrusted(dir.path, bot.id, remoteCmds)) {
    const choice = req.remote;
    if (choice === 'always') trust.addRemote(dir.path, bot.id, remoteCmds);
    else if (choice === 'without') granted = own.filter((c) => !isRemote(c));
    else if (choice !== 'once') return { needsRemote: true, bot: bot.label, cwd: tilde(dir.path), commands: remoteCmds };
  }
  const remoteGranted = granted.filter(isRemote);

  // Follow-up in a conversation: native resume if the CLI already has the whole
  // thread in its session (same agent, same folder), otherwise the context is fed back in.
  // A CLI session keeps the system prompt of its first request (Claude: system
  // prompt snapshot), so it is only resumed with the same bot and the same text.
  const persona = bot ? systemText(bot) : '';
  const sessionKey = bot ? `${agent.id}:${bot.id}:${fingerprint(persona)}` : agent.id;
  const sess = Object.hasOwn(conv.sessions, sessionKey) ? conv.sessions[sessionKey] : null;
  // Documents of the conversation: sent with the request, except when the resumed
  // session already has them as they are now.
  // The bot's detailed notes (memory/<topic>.md) whose topic the user named, in
  // this request or an earlier one to this bot: sent as documents.
  const topics = bot ? topicsIn(bot, [...conv.turns.filter((x) => x.bot === bot.id).map((x) => x.prompt), prompt]) : [];
  if (topics.length) loaded = [...loaded, ...topicDocs(topics)];
  // The bot maker: the bots named with "@id", to change them (their public fields).
  if (bot && bot.id === MAKER_ID) loaded = [...loaded, ...botSheets([...conv.turns.filter((x) => x.bot === bot.id).map((x) => x.prompt), prompt], bots)];
  const docs = src.buildSourcesBlock(loaded, src.budgetFor(agent));
  const docsHash = src.blockHash(docs);
  // A session that was given documents since removed is not resumed: it would still use them.
  const canResume = agent.resumeFlag && sess && sess.cwd === dir.path && sess.upTo === conv.turns.length && !(sess.sources && !docs);
  const resume = canResume ? sess.id : null;
  const sendDocs = docs && !(resume && sess.sources === docsHash);
  // The documents of the conversation; the bot's notes are counted apart (turn.topics).
  const used = docs ? loaded.filter((l) => !l.error && l.source.kind !== 'memory') : [];
  // Model: the request's ("/" command, null: the CLI's default), else the bot's
  // (on its own agent), else the one picked for the agent, else its default one.
  let model = modelOf(agent, bot);
  if (req.model !== undefined && canPickModel(agent)) {
    if (req.model !== null && !isModel(req.model)) return { error: t('errors.invalidModel') };
    model = req.model;
  }

  const { excess, canPass } = commandFit(agent);
  let inv;
  try {
    // The documents, unless the resumed session has them, before the bot block and the history.
    const withDocs = sendDocs ? (body) => src.withSources(docs, body, { hasHistory: body !== prompt }) : null;
    inv = invocationFor({ agent, mode, prompt, turns: conv.turns, bot, model, resume, excess, canPass, allow: granted, withDocs });
  } catch (e) {
    return { error: e.message };
  }

  const thread = conv;
  const turn = { agent: agent.id, label: agent.label, model, mode, prompt, answer: '', status: 'running', ts: new Date().toISOString() };
  if (bot) Object.assign(turn, { bot: bot.id, botLabel: bot.label });
  if (used.length) turn.sources = used.length;
  if (topics.length) turn.topics = topics.map((x) => x.name);
  const who = bot ? bot.label : agent.label;
  attachFresh(conv, turn, loaded);
  thread.turns.push(turn);
  thread.cwd = dir.path;
  let sessionId = null;
  let streamError = null;
  let denied = null;

  const id = ++runSeq;
  const startedAt = new Date().toISOString();
  const handleRun = launchAgent(
    agent,
    inv.argv,
    {
      cwd: dir.path,
      stdin: inv.stdin,
      output: agent.output,
      timeoutMs: cfg.timeoutSec * 1000,
      maxBytes: cfg.maxOutputKb * 1024,
    },
    (ev) => {
      if (ev.type === 'text' && turn.answer.length < MAX_ANSWER) turn.answer += ev.text;
      else if (ev.type === 'session') sessionId = ev.id;
      else if (ev.type === 'meta' && ev.model) {
        turn.model = ev.model;
        noteResolved(agent.id, model, ev.model);
      }
      else if (ev.type === 'error') streamError = ev.text;
      else if (ev.type === 'denied') denied = ev;
      if (ev.type !== 'session') send({ id, tabId: tab.id, ...ev });
    }
  );
  tab.run = { id, handle: handleRun, label: who, botId: bot ? bot.id : null };
  pushTabs();

  handleRun.done.then((res) => {
    tab.run = null;
    refreshTray(); // and the count of the bots at work
    if (taskEngine) taskEngine.pump(); // a place for a waiting subtask
    const ok = res.ok && !streamError;
    turn.status = ok ? 'ok' : res.reason === 'cancel' ? 'cancel' : 'error';
    turn.durationMs = res.durationMs;
    if (!ok && res.reason !== 'cancel') {
      turn.notice = {
        kind: 'error',
        text: [
          {
            timeout: t('errors.timeout', { sec: cfg.timeoutSec }),
            overflow: t('errors.overflow'),
            'spawn-error': t('errors.spawnError', { error: res.error }),
          }[res.reason] || streamError || t('errors.exitCode', { code: res.code }),
          (res.stderrTail || '').slice(-1500),
        ].filter(Boolean).join('\n\n'),
      };
    } else if (ok && denied) {
      turn.notice = {
        kind: 'warn',
        denied: true, // the window offers to run the request again in a wider mode
        text: t('notices.denied', { count: denied.count, mode: MODES[mode].label, tools: denied.tools.join(', ') }),
      };
    }
    // The CLI session only "covers" the thread if this turn succeeded.
    if (ok && sessionId && agent.resumeFlag) thread.sessions[sessionKey] = { id: sessionId, cwd: dir.path, upTo: thread.turns.length, sources: docsHash };
    else if (!ok) delete thread.sessions[sessionKey];
    store.save(thread);
    sec.appendAudit(P.audit, {
      ts: startedAt,
      agent: agent.id,
      bot: bot ? bot.id : undefined,
      // Remote actions the bot could run without asking for this request (policy or confirmation).
      remote: remoteGranted.length ? remoteGranted : undefined,
      mode,
      cwd: dir.path,
      bin: agent.binPath,
      argv: inv.logArgv,
      conversation: thread.id,
      model: turn.model,
      prompt: cfg.savePrompts ? prompt : undefined,
      // What was sent along with the request (documents of the conversation).
      sources: used.length ? (cfg.savePrompts ? used.map((l) => (l.source.kind === 'url' ? l.source.url : l.source.path)) : used.length) : undefined,
      topics: topics.length ? topics.map((x) => x.name) : undefined,
      result: res.reason,
      code: res.code ?? null,
      durationMs: res.durationMs,
    });
    // Answer arrived out of view (another tab, or hidden window): the tab flags it.
    const onScreen = !!win && win.isVisible() && !hideTimer && !blurTimer && !mini && !botsMode && tabs.activeId === tab.id;
    if (turn.status !== 'cancel' && !onScreen && tabs.get(tab.id)) tab.unread = true;
    saveState();
    // A bot whose answers are meant to be pasted at once (translator…): copied when it ends well.
    const copied = !!(bot && bot.autoCopy && turn.status === 'ok' && turn.answer.trim());
    if (copied) clipboard.writeText(turn.answer.trim());
    send({
      id,
      tabId: tab.id,
      type: 'end',
      copied,
      turn: publicTurn(turn),
      title: thread.title,
      tabs: publicTabs(),
    });
    // A window that is hiding (exit animation) counts as hidden.
    const seen = { visible: !!win && win.isVisible() && !hideTimer && !blurTimer && !botsMode, focused: !!win && win.isFocused(), mini, status: turn.status };
    if (shouldNotify(cfg.notify, seen)) {
      const content = notificationContent({
        agentLabel: who,
        status: turn.status,
        answer: turn.answer,
        notice: turn.notice,
        title: thread.title,
        preview: cfg.notifyPreview,
      });
      notifier({ conversationId: thread.id, ...content });
    }
    if (turn.status !== 'cancel' && (!seen.visible || mini)) setUnread(unread + 1);
  });
  return { ok: true, id };
}

// An agent's model list: those reported by its CLI (queried once, then on
// demand), plus the built-in list, the config and models typed in by hand.
async function listModels(req) {
  const a = req && typeof req.agentId === 'string' && Object.hasOwn(agents, req.agentId) ? agents[req.agentId] : null;
  if (!a || !canPickModel(a)) return { models: [], current: null, error: null };
  if (a.binPath && (!discovered[a.id] || req.refresh === true)) {
    const cwdForList = fsRealWorkspace();
    discovered[a.id] = await discoverModels(a.id, (args, { stdin = '', timeoutMs = 12000 } = {}) => {
      let text = '';
      let err = '';
      const h = launchAgent(
        a,
        args,
        { cwd: cwdForList, stdin, output: 'text', timeoutMs, maxBytes: 512 * 1024 },
        (ev) => {
          if (ev.type === 'text') text += ev.text;
          else if (ev.type === 'stderr') err += ev.text;
        }
      );
      return h.done.then((r) => ({ ok: r.ok, text, err: err || r.stderrTail || '' }));
    }, process.env, { cwd: cwdForList });
  }
  const found = discovered[a.id] || { models: [], error: null };
  const byId = new Map();
  for (const id of a.models || []) byId.set(id, { id, label: null });
  for (const m of found.models) byId.set(m.id, { ...byId.get(m.id), ...m });
  for (const id of extraModels[a.id] || []) if (!byId.has(id)) byId.set(id, { id, label: null });
  const current = modelFor(a);
  if (current && !byId.has(current)) byId.set(current, { id: current, label: null });
  // An alias without a label shows the full name the CLI reported for it.
  const resolved = resolvedModels[a.id] || {};
  for (const m of byId.values()) if (!m.label && Object.hasOwn(resolved, m.id)) m.label = resolved[m.id];
  return {
    models: [...byId.values()],
    current,
    defaultModel: Object.hasOwn(resolved, '') ? resolved[''] : null,
    error: found.error,
    fromCli: found.models.length > 0,
  };
}

function registerIpc() {
  handle('aska:models', listModels);
  // Link clicked in an answer: opened in the browser, never in Aska,
  // and only over http(s) (no file:, javascript:, etc.).
  handle('aska:open-url', (url) => {
    if (typeof url !== 'string' || url.length > 2000) return false;
    let u;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    shell.openExternal(u.href);
    return true;
  });
  handle('aska:state', () => publicState());
  handle('aska:run', run);
  handle('aska:cancel', (tabId) => {
    const tab = typeof tabId === 'string' ? tabs.get(tabId) : tabs.active();
    if (tab && tab.run) tab.run.handle.cancel();
    return true;
  });
  handle('aska:hide', () => hideWindow());
  // Bots mode: the chat is not in view (its answers are flagged and notified), the window stays.
  handle('aska:bots-mode', (v) => {
    const left = botsMode && v !== true;
    botsMode = v === true;
    if (botsMode) return cancelBlurHide();
    if (!left || !win || !win.isVisible()) return;
    setUnread(0);
    tabs.active().unread = false;
    pushTabs();
  });
  handle('aska:set-pinned', (v) => {
    pinned = v === true;
    saveState();
    return pinned;
  });
  // ----- tabs -----
  const tabChanged = (extra = {}) => {
    syncCwd();
    saveState();
    return { ...publicState(), ...extra };
  };
  // New tab, in the folder of the active tab.
  handle('aska:tab-new', () => {
    const r = tabs.create(cwd);
    return tabChanged(r.error ? { error: r.error } : {});
  });
  handle('aska:tab-activate', (id) => {
    if (typeof id === 'string') tabs.activate(id);
    return tabChanged();
  });
  handle('aska:tab-cycle', (dir) => {
    tabs.cycle(dir === -1 ? -1 : 1);
    return tabChanged();
  });
  // Closing a working tab asks for confirmation: its request will be cancelled.
  handle('aska:tab-close', (req) => {
    // No id: the active tab. A malformed id is refused, never replaced.
    const id = !req || req.id === undefined ? tabs.activeId : typeof req.id === 'string' ? req.id : null;
    const r = tabs.close(id, { force: !!(req && req.force === true), cwd });
    flushBehind(); // a place for an answer that waited for one
    return tabChanged(r.needsConfirm ? { needsConfirm: id } : r.error ? { error: r.error } : {});
  });
  // "Remember for @bot": a fact proposed by a scheduled answer, written only on this click, once.
  handle('aska:turn-remember', (req) => {
    const id = req && typeof req.id === 'string' ? req.id : '';
    const tab = tabs.get(id);
    const conv = tab ? tab.conv : store.load(id);
    const turn = conv && conv.scheduled ? conv.turns.find((x) => x.ts === req.ts) : null;
    const fact = turn && Array.isArray(turn.facts) && Number.isInteger(req.i) ? turn.facts[req.i] : null;
    if (typeof fact !== 'string') return { error: t('errors.conversationNotFound') };
    const bot = typeof turn.bot === 'string' && Object.hasOwn(bots, turn.bot) ? bots[turn.bot] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    if (!bot.memoryOn) return { error: t('bots.memory.disabled', { bot: bot.label }) };
    turn.remembered = Array.isArray(turn.remembered) ? turn.remembered : [];
    if (turn.remembered.includes(req.i)) return { error: t('tasks.rememberedAlready') };
    const r = addMemoryEntry(bot.dir, fact);
    if (r.error) return { error: r.error };
    turn.remembered.push(req.i);
    store.keep(conv);
    reloadBots();
    return { bot: bot.label };
  });
  handle('aska:conv-new', () => {
    const r = tabs.create(cwd);
    return tabChanged(r.error ? { error: r.error } : {});
  });
  handle('aska:conv-list', () => publicList());
  handle('aska:conv-open', (cid) => {
    const r = openConversationById(cid);
    return { ...publicState(), ...(r.error ? { error: r.error } : {}) };
  });
  handle('aska:conv-delete', (cid) => {
    if (typeof cid !== 'string') return publicList();
    // A conversation open in a working tab is not deleted.
    if (tabs.forget(cid, cwd).error) return publicList();
    store.delete(cid);
    pushInbox();
    syncCwd();
    saveState();
    return publicList();
  });
  // ----- documents and links of the active tab's conversation -----
  const setSources = (conv, list) => {
    conv.sources = list;
    store.save(conv); // only once the conversation has a first message
  };
  const addToActive = (raws) => {
    const conv = tabs.active().conv;
    // A relative path starts from the tab's folder (from home in the scratch space).
    const r = src.addSources(conv.sources || [], raws, { base: cwd === P.workspace ? os.homedir() : cwd });
    if (r.added) setSources(conv, r.sources);
    // Loaded right away: the first request does not wait, and the list shows what was read.
    if (r.added) loader.load(conv.sources).catch(() => {});
    return { ...publicState(), added: r.added, errors: r.errors };
  };
  handle('aska:sources-add', (raws) => {
    if (!Array.isArray(raws) || !raws.length || raws.some((x) => typeof x !== 'string')) return { ...publicState(), added: 0, errors: [t('sources.invalidPath')] };
    return addToActive(raws);
  });
  handle('aska:sources-pick', async () => {
    dialogOpen = true;
    try {
      const r = await dialog.showOpenDialog(win, {
        title: t('sources.pickTitle'),
        defaultPath: cwd === P.workspace ? os.homedir() : cwd,
        properties: ['openFile', 'multiSelections'],
      });
      if (!r.canceled && r.filePaths.length) return addToActive(r.filePaths);
    } finally {
      dialogOpen = false;
      if (win) win.focus();
    }
    return { ...publicState(), added: 0, errors: [] };
  });
  handle('aska:sources-remove', (key) => {
    const conv = tabs.active().conv;
    const list = conv.sources || [];
    if (key != null && typeof key !== 'string') return publicState();
    // No key: every source of the conversation.
    const gone = key == null ? list : list.filter((s) => src.keyOf(s) === key);
    for (const s of gone) loader.forget(s);
    if (gone.length) setSources(conv, list.filter((s) => !gone.includes(s)));
    return publicState();
  });
  // What each source gave: its size once read, or why it could not be.
  handle('aska:sources-list', async (req) => {
    const conv = tabs.active().conv;
    const loaded = await loader.load(conv.sources || [], { refresh: !!(req && req.refresh === true) });
    return loaded.map((l) => ({
      key: src.keyOf(l.source),
      kind: l.source.kind,
      label: l.source.kind === 'url' ? l.source.url : tilde(l.source.path),
      title: l.title || null,
      chars: l.text ? l.text.length : 0,
      error: l.error || null,
      note: l.unreadable || l.stale || null,
    }));
  });
  handle('aska:settings-get', () => settingsGet());
  handle('aska:settings-save', (values) => settingsSave(values));
  handle('aska:set-model', (req) => {
    const a = req && typeof req.agentId === 'string' && Object.hasOwn(agents, req.agentId) ? agents[req.agentId] : null;
    if (!a || !canPickModel(a)) return publicState();
    if (req.model === null) delete picked[a.id];
    else if (isModel(req.model)) {
      picked[a.id] = req.model;
      if (!(a.models || []).includes(req.model)) {
        extraModels[a.id] = [req.model, ...(extraModels[a.id] || []).filter((m) => m !== req.model)].slice(0, 12);
      }
    }
    saveState();
    return publicState();
  });
  handle('aska:set-mini', (v) => {
    mini = v === true;
    if (!mini && win && win.isVisible()) setUnread(0);
    if (!mini) applyLayout();
  });
  // Resolves once the window has its new size: the interface then changes its layout.
  handle('aska:set-wide', async (req) => {
    if (!req || typeof req !== 'object' || typeof req.wide !== 'boolean') return false;
    const c = req.compact;
    const compact = c && Number.isFinite(c.w) && Number.isFinite(c.h) ? { w: c.w, h: c.h } : null;
    if (req.wide !== wide) {
      wide = req.wide;
      await applyLayout({ compact, animate: req.animate === true });
    }
    return true;
  });
  // Files or a link dragged over the window: it must not hide in the meantime.
  handle('aska:drag', (state) => {
    if (state === 'over') {
      dragging = true;
      cancelBlurHide();
    } else if (state === 'drop' || state === 'leave') {
      dragging = false;
      if (!win || !win.isVisible()) return;
      if (state === 'drop') {
        // Dropped: back to the window, to write the request (after this call returns).
        if (!win.isFocused()) setImmediate(() => win && !win.isDestroyed() && win.focus());
      } else if (!win.isFocused() && !pinned && !mini && !botsMode) hideWindow();
    }
  });
  // The window fits the panel: no transparent area blocks clicks around it.
  handle('aska:resize', (size) => {
    if (!size || !Number.isFinite(size.w) || !Number.isFinite(size.h)) return;
    // In the large view the window has a fixed size: the panel fills it. During an
    // animation the window leads, and the panel follows it.
    if ((wide && !mini) || anim) return;
    const b = win.getBounds();
    const wa = screen.getDisplayMatching(b).workArea;
    const w = Math.round(Math.min(Math.max(size.w, 120), wa.width - 16));
    const h = Math.round(Math.min(Math.max(size.h, 40), wa.height - 16));
    if (!canMove()) {
      pendingSize = { w, h };
      return;
    }
    if (b.width === w && b.height === h) return;
    // The bottom edge stays put: the input area does not move when the thread grows.
    const y = Math.max(wa.y, b.y + b.height - h);
    const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - w);
    setBoundsNow({ x, y, width: w, height: h });
  });
  handle('aska:copy', (text) => {
    if (typeof text === 'string' && text.length < 5_000_000) clipboard.writeText(text);
    return true;
  });
  handle('aska:reset-dir', () => {
    if (tabs.active().run) return publicState();
    cwd = P.workspace;
    tabs.active().conv.cwd = cwd;
    saveState();
    return publicState();
  });
  // "/cd <folder>" typed in the field: "~" is the home folder, a relative path
  // starts from the tab's folder (from home in the scratch space). Same checks as the picker.
  handle('aska:set-dir', (raw) => {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || raw.includes('\0')) return { ...publicState(), error: t('errors.invalidFolder') };
    if (tabs.active().run) return { ...publicState(), error: t('errors.tabBusy') };
    let p = homePath(raw.trim());
    if (!path.isAbsolute(p)) p = path.resolve(cwd === P.workspace ? os.homedir() : cwd, p);
    const d = sec.checkWorkdir(p, 'read');
    if (d.error) return { ...publicState(), error: d.error };
    cwd = d.path;
    tabs.active().conv.cwd = cwd;
    saveState();
    return publicState();
  });
  handle('aska:pick-dir', async () => {
    dialogOpen = true;
    try {
      const r = await dialog.showOpenDialog(win, {
        title: t('app.pickDirTitle'),
        defaultPath: cwd === P.workspace ? os.homedir() : cwd,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (!r.canceled && r.filePaths[0]) {
        const d = sec.checkWorkdir(r.filePaths[0], 'read');
        if (!d.error && !tabs.active().run) {
          cwd = d.path;
          tabs.active().conv.cwd = cwd; // the folder belongs to the tab
          saveState();
        }
      }
    } finally {
      dialogOpen = false;
      if (win) win.focus();
    }
    return publicState();
  });

  // A bot's picture, chosen by hand (the settings' Bots tab): copied into its
  // folder, resized or cleaned (see importAvatar), then the bots are read again.
  handle('aska:bot-avatar-pick', async (id) => {
    const bot = typeof id === 'string' && Object.hasOwn(bots, id) ? bots[id] : null;
    if (!bot) return { ...publicState(), error: t('errors.unknownBot') };
    let error = null;
    dialogOpen = true;
    try {
      const r = await dialog.showOpenDialog(win, {
        title: t('app.pickAvatarTitle', { bot: bot.label }),
        defaultPath: os.homedir(),
        properties: ['openFile'],
        filters: [{ name: t('app.avatarFilter'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'] }],
      });
      if (!r.canceled && r.filePaths[0]) error = importAvatar(bot.dir, r.filePaths[0], { nativeImage }).error || null;
    } finally {
      dialogOpen = false;
      if (win) win.focus();
    }
    reloadBots();
    return error ? { ...publicState(), error } : publicState();
  });
  handle('aska:bots-list', () => ({ bots: botsList(), folder: tilde(P.bots) }));
  // Saves what the settings changed (see saveBot: the fields kept in the files stay).
  handle('aska:bot-save', (req) => {
    const id = req && typeof req.id === 'string' ? req.id : null;
    // A bot turned off can be turned on again from here.
    const bot = id && Object.hasOwn(bots, id) ? bots[id] : id && Object.hasOwn(offBots, id) ? offBots[id] : null;
    if (!bot) return { errors: { _: t('errors.unknownBot') } };
    if (req.values && req.values.enabled === false && botBusy(id)) return { errors: { enabled: t('bots.busy', { bot: bot.label }) } };
    if (req.values && req.values.enabled === false && botInTask(id)) return { errors: { enabled: t('bots.inTask', { bot: bot.label }) } };
    // Its CLI: not while it runs, nor while a task (approved on that CLI) uses it.
    if (req.values && 'agent' in req.values && req.values.agent !== bot.agent) {
      if (botBusy(id)) return { errors: { agent: t('bots.busy', { bot: bot.label }) } };
      if (botInTask(id)) return { errors: { agent: t('bots.inTask', { bot: bot.label }) } };
    }
    // Its shortcut: not one of Aska's, nor another bot's.
    if (req.values && typeof req.values.shortcut === 'string' && req.values.shortcut) {
      const accel = normalizeAccelerator(req.values.shortcut);
      const other = Object.values(bots).find((b) => b.id !== id && b.shortcut === accel);
      if (accel && (accel === cfg.shortcut || accel === cfg.selectionShortcut)) return { errors: { shortcut: t('settings.errors.botShortcutAska') } };
      if (other) return { errors: { shortcut: t('settings.errors.botShortcutTaken', { bot: other.label }) } };
    }
    // The folder of a schedule, as the window shows it ("~/projects").
    if (req.values && Array.isArray(req.values.schedules)) {
      req.values.schedules = req.values.schedules.map((s) => (s && typeof s.cwd === 'string' ? { ...s, cwd: s.cwd.trim() ? homePath(s.cwd.trim()) : undefined } : s));
    }
    const r = saveBot(bot.dir, req.values, { agents, allowAutoMode: cfg.allowAutoMode });
    if (r.errors) return r;
    reloadBots();
    return { bots: botsList(), state: publicState() };
  });
  // "Run now": tries a schedule, read-only as at its time; its times do not change.
  handle('aska:schedule-run', (req) => {
    const bot = req && typeof req.botId === 'string' && Object.hasOwn(bots, req.botId) ? bots[req.botId] : null;
    const schedule = bot ? bot.schedules.find((s) => s.id === req.id) : null;
    if (!schedule) return { error: t('errors.unknownBot') };
    const r = makeScheduler().runNow(bot, schedule);
    if (r.error) return { error: r.error === 'busy' ? t('schedules.running') : t('errors.tooManyRuns', { max: MAX_RUNS }) };
    refreshTray();
    return { ok: true };
  });
  // Stops one scheduled request ("bot/id") that is running.
  handle('aska:schedule-cancel', (key) => {
    const r = typeof key === 'string' && scheduler ? scheduler.running.get(key) : null;
    if (r) r.handle.cancel();
    return { ok: !!r };
  });
  // The dashboard of the Bots mode, read when it opens and when something changed.
  handle('aska:bots-overview', () => {
    const { upcoming, results } = require('./overview');
    let list = [];
    try {
      list = tasksModule().list();
    } catch { /* no git: no tasks */ }
    const labelOf = (id) => (Object.hasOwn(bots, id) ? bots[id].label : id);
    return {
      running: botsRunning(),
      upcoming: upcoming(scheduledItems(), (bot, s) => (scheduler ? scheduler.next(bot.id, s) : null)),
      results: results(store.list(), list, labelOf),
    };
  });
  handle('aska:schedule-list', () => Object.values(bots).flatMap((b) => publicSchedules(b).map((s) => ({ ...s, bot: b.id, label: b.label }))));
  // "/schedule @bot weekdays 09:00 text": first what it would do, then written on confirm.
  handle('aska:schedule-add', (req) => {
    const c = require('./schedules').parseCommand(req && typeof req.text === 'string' ? req.text.slice(0, 5000) : '');
    if (!c) return { error: t('schedules.usage') };
    const id = c.botId || (req && typeof req.botId === 'string' ? req.botId : null);
    if (!id) return { error: t('schedules.noBot') };
    if (!Object.hasOwn(bots, id)) return { error: t('errors.unknownBot') };
    const bot = bots[id];
    if (req.confirm !== true) return { confirm: true, bot: id, label: bot.label, when: c.when, prompt: c.prompt };
    const list = [...bot.schedules.map((s) => ({ id: s.id, when: s.when, prompt: s.prompt, cwd: s.cwd || undefined, enabled: s.enabled })), { when: c.when, prompt: c.prompt, enabled: true }];
    const r = saveBot(bot.dir, { schedules: list }, { agents, allowAutoMode: cfg.allowAutoMode });
    if (r.errors) return { error: Object.values(r.errors)[0] };
    reloadBots();
    const made = Object.hasOwn(bots, id) ? publicSchedules(bots[id]).pop() : null;
    return { added: true, bot: id, when: c.when, next: made ? made.next : null };
  });
  // /remember: a dated entry at the end of the bot's MEMORY.md, written by Aska
  // (never by the agent). The next request gets it; its session starts again
  // with the history, since the bot's text changed.
  handle('aska:bot-remember', (req) => {
    const id = req && typeof req.botId === 'string' ? req.botId : null;
    if (!id || !Object.hasOwn(bots, id)) return { error: t(id && Object.hasOwn(offBots, id) ? 'bots.memory.off' : 'bots.memory.noBot') };
    if (!bots[id].memoryOn) return { error: t('bots.memory.disabled', { bot: bots[id].label }) };
    const r = addMemoryEntry(bots[id].dir, req.text);
    if (r.error) return { error: r.error };
    reloadBots();
    return { entry: r.entry, bot: bots[id] ? bots[id].label : id, state: publicState() };
  });
  // New bot: for the default agent (else the first one installed), read-only.
  // With a proposal (drafted below, then reviewed by the user): its fields too,
  // checked by saveBot; if one is refused, the new folder is removed.
  handle('aska:bot-create', async (req) => {
    const { label, ...fields } = typeof req === 'string' ? { label: req } : req && typeof req === 'object' ? req : {};
    // From a .askabot file read just before (see aska:bot-import): its agent when installed.
    const imported = pendingImport && fields.importToken === pendingImport.token ? pendingImport.bot : null;
    const own = imported && imported.agent && Object.hasOwn(agents, imported.agent) && agents[imported.agent].binPath ? agents[imported.agent] : null;
    const agent = own || draftAgent();
    if (!agent) return { errors: { _: t('errors.unknownAgent') } };
    const taken = [...Object.values(bots), ...Object.values(offBots)].map((b) => b.label);
    const r = createBot(P.bots, { label, agent: agent.id, taken });
    if (r.errors) return r;
    const values = {};
    for (const k of ['description', 'soul', 'maxMode', 'allow', 'memoryOn', 'starters', 'autoCopy']) if (fields[k] !== undefined) values[k] = fields[k];
    if (fields.emblem !== undefined) values.avatar = { emblem: fields.emblem };
    if (imported) {
      values.avatar = { ...imported.avatar, ...(fields.emblem !== undefined ? { emblem: fields.emblem } : {}) };
      if (imported.color) values.color = imported.color;
      if (imported.model && own) values.model = imported.model; // a model belongs to its agent
      if (imported.memoryText) values.memory = imported.memoryText;
    }
    if (Object.keys(values).length) {
      const s = saveBot(path.join(P.bots, r.id), values, { agents, allowAutoMode: cfg.allowAutoMode });
      if (s.errors) {
        await deleteBot(P.bots, r.id);
        return s;
      }
    }
    if (imported) {
      try {
        writeImported(path.join(P.bots, r.id), { ...imported, memoryText: null }); // MEMORY.md: saved above
      } catch (e) {
        await deleteBot(P.bots, r.id);
        return { errors: { _: e.message } };
      }
      pendingImport = null;
    }
    reloadBots();
    return { id: r.id, bots: botsList(), state: publicState() };
  });
  // Export: the bot as one .askabot file, its memory only when asked.
  handle('aska:bot-export', async (req) => {
    const bot = req && typeof req.id === 'string' && Object.hasOwn(bots, req.id) ? bots[req.id] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    const r = await dialog.showSaveDialog(win, {
      title: t('settings.bots.exportTitle'),
      defaultPath: path.join(app.getPath('documents'), `${bot.id}.askabot`),
      filters: [{ name: 'Aska bot', extensions: ['askabot'] }],
    });
    if (r.canceled || !r.filePath) return { canceled: true };
    try {
      sec.writePrivate(r.filePath, exportBot(bot, { withMemory: req.withMemory === true }));
    } catch (e) {
      return { error: e.message };
    }
    return { file: tilde(r.filePath) };
  });
  // Import: a .askabot file chosen by the user, read and checked; nothing is
  // written here. The settings show it as a new bot to review, read-only;
  // "Create" saves it (with the token of this reading).
  let pendingImport = null; // { token, bot }
  handle('aska:bot-import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: t('settings.bots.importTitle'),
      properties: ['openFile'],
      filters: [{ name: 'Aska bot', extensions: ['askabot', 'json'] }],
    });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    // Checked and read through the same descriptor: the file cannot change in between.
    let buf;
    let fd;
    try {
      fd = fs.openSync(r.filePaths[0], 'r');
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return { error: t('bots.import.invalid') };
      if (st.size > BOT_FILE_MAX) return { error: t('bots.import.tooBig', { max: BOT_FILE_MAX / 1024 / 1024 }) };
      buf = Buffer.alloc(st.size);
      const n = fs.readSync(fd, buf, 0, st.size, 0);
      buf = buf.subarray(0, n);
    } catch (e) {
      return { error: e.message };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const p = parseBotFile(buf);
    if (p.error) return { error: p.error };
    const b = p.bot;
    pendingImport = { token: require('crypto').randomBytes(8).toString('hex'), bot: b };
    const agent = b.agent && Object.hasOwn(agents, b.agent) && agents[b.agent].binPath ? agents[b.agent] : draftAgent();
    return {
      token: pendingImport.token,
      draft: { label: b.label, description: b.description, soul: b.soul, emblem: b.avatar.emblem || 'auto', maxMode: 'read', allow: b.allow, starters: b.starters, autoCopy: b.autoCopy, memoryOn: b.memoryOn },
      asked: p.asked,
      agent: agent ? agent.label : '',
      memory: { chars: b.memoryText ? b.memoryText.length : 0, notes: b.notes.length },
      image: b.image ? (b.image.type === 'png' ? 'data:image/png;base64,' + b.image.data.toString('base64') : 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(b.image.data)) : null,
    };
  });
  // A bot drafted from a description: the default agent, read-only, in Aska's
  // own empty folder, is asked for a proposal. Nothing is written: the settings
  // show it to be reviewed, then "Create" saves it.
  let draftRun = null;
  handle('aska:bot-draft', async (description) => {
    if (typeof description !== 'string' || !description.trim() || description.length > DESCRIPTION_MAX || description.includes('\0')) {
      return { error: t('bots.draft.invalid', { max: DESCRIPTION_MAX }) };
    }
    if (draftRun) return { error: t('bots.draft.busy') };
    const agent = draftAgent();
    if (!agent || !agent.binPath) return { error: t('errors.unknownAgent') };
    let inv;
    try {
      inv = buildInvocation(agent, 'read', draftPrompt(description.trim(), getLanguage()), { model: modelOf(agent), trusted: true });
    } catch (e) {
      return { error: e.message };
    }
    let answer = '';
    draftRun = launchAgent(
      agent,
      inv.argv,
      { cwd: fsRealWorkspace(), stdin: inv.stdin, output: agent.output, timeoutMs: Math.min(cfg.timeoutSec, 300) * 1000, maxBytes: 512 * 1024 },
      (ev) => {
        if (ev.type === 'text') answer += ev.text;
      }
    );
    const res = await draftRun.done;
    draftRun = null;
    if (res.reason === 'cancel') return { cancelled: true };
    if (!res.ok && !answer.trim()) return { error: t('bots.draft.failed', { agent: agent.label, error: res.error || (res.stderrTail || '').slice(-300) || res.reason }) };
    const d = parseDraft(answer);
    return d.error ? { error: d.error } : { draft: d.draft, agent: agent.label };
  });
  // A sheet written by the bot maker in a conversation: checked as a draft, then
  // shown in the settings to be reviewed. Nothing is written here.
  handle('aska:bot-proposal', (text) => {
    if (typeof text !== 'string' || text.length > 40000) return { error: t('bots.draft.unreadable') };
    const d = parseDraft(text);
    if (d.error) return d;
    const target = d.draft.id && Object.hasOwn(bots, d.draft.id) ? d.draft.id : null;
    return { draft: d.draft, target };
  });
  handle('aska:bot-draft-cancel', () => {
    if (draftRun) draftRun.cancel();
  });
  // "Compact": the bot's agent, read-only in Aska's empty folder, proposes a
  // shorter memory. Nothing is written: the user replaces it (or not). One
  // proposal at a time, shared with the drafts (cancelled the same way).
  handle('aska:bot-compact', async (botId) => {
    const bot = typeof botId === 'string' && Object.hasOwn(bots, botId) ? bots[botId] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    const before = bot.memoryAll || '';
    if (!before.trim()) return { error: t('bots.memory.nothingToCompact') };
    if (draftRun) return { error: t('bots.draft.busy') };
    const agent = agents[bot.agent];
    if (!agent || !agent.binPath) return { error: t('errors.unknownAgent') };
    let inv;
    try {
      inv = buildInvocation(agent, 'read', compactPrompt(before, getLanguage(), bot.topics.map((tp) => tp.name)), { model: modelOf(agent, bot), trusted: true });
    } catch (e) {
      return { error: e.message };
    }
    let answer = '';
    const startedAt = new Date().toISOString();
    draftRun = launchAgent(
      agent,
      inv.argv,
      { cwd: fsRealWorkspace(), stdin: inv.stdin, output: agent.output, timeoutMs: Math.min(cfg.timeoutSec, 300) * 1000, maxBytes: 512 * 1024 },
      (ev) => {
        if (ev.type === 'text') answer += ev.text;
      }
    );
    const res = await draftRun.done;
    draftRun = null;
    sec.appendAudit(P.audit, { ts: startedAt, compact: true, agent: agent.id, bot: bot.id, mode: 'read', argv: inv.logArgv, result: res.reason, durationMs: res.durationMs });
    if (res.reason === 'cancel') return { cancelled: true };
    if (!res.ok && !answer.trim()) return { error: t('bots.draft.failed', { agent: agent.label, error: res.error || (res.stderrTail || '').slice(-300) || res.reason }) };
    const c = parseCompact(answer, before);
    return c.error ? { error: c.error } : { memory: c.memory, notes: c.notes, before: before.length, after: c.memory.length, agent: agent.label };
  });
  // A robot drawn by the bot's agent, read-only in Aska's empty folder, without
  // its personality. Kept here, cleaned, until the user takes it: nothing is
  // written before. One at a time, shared with the drafts (cancelled the same way).
  let drawn = null; // { botId, svg }
  handle('aska:bot-avatar-draw', async (req) => {
    const bot = req && typeof req.botId === 'string' && Object.hasOwn(bots, req.botId) ? bots[req.botId] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    const wish = typeof req.wish === 'string' ? req.wish.slice(0, WISH_MAX) : '';
    if (draftRun) return { error: t('bots.draft.busy') };
    const agent = agents[bot.agent];
    if (!agent || !agent.binPath) return { error: t('errors.unknownAgent') };
    let inv;
    try {
      inv = buildInvocation(agent, 'read', drawPrompt({ label: bot.label, description: bot.description, color: bot.color, wish }), { model: modelOf(agent, bot), trusted: true });
    } catch (e) {
      return { error: e.message };
    }
    drawn = null;
    let answer = '';
    const startedAt = new Date().toISOString();
    draftRun = launchAgent(
      agent,
      inv.argv,
      { cwd: fsRealWorkspace(), stdin: inv.stdin, output: agent.output, timeoutMs: Math.min(cfg.timeoutSec, 300) * 1000, maxBytes: 512 * 1024 },
      (ev) => {
        if (ev.type === 'text') answer += ev.text;
      }
    );
    const res = await draftRun.done;
    draftRun = null;
    sec.appendAudit(P.audit, { ts: startedAt, drawing: true, agent: agent.id, bot: bot.id, mode: 'read', argv: inv.logArgv, result: res.reason, durationMs: res.durationMs });
    if (res.reason === 'cancel') return { cancelled: true };
    if (!res.ok && !answer.trim()) return { error: t('bots.draft.failed', { agent: agent.label, error: res.error || (res.stderrTail || '').slice(-300) || res.reason }) };
    const d = parseDrawing(answer);
    if (d.error) return { error: d.error };
    drawn = { botId: bot.id, svg: d.svg };
    return { image: svgUrl(d.svg), agent: agent.label };
  });
  handle('aska:bot-avatar-keep', (botId) => {
    const bot = typeof botId === 'string' && Object.hasOwn(bots, botId) ? bots[botId] : null;
    if (!bot || !drawn || drawn.botId !== botId) return { error: t('bots.drawing.gone') };
    const r = keepDrawing(bot.dir, drawn.svg);
    if (r.error) return { error: r.error };
    drawn = null;
    reloadBots();
    return { bots: botsList(), state: publicState() };
  });
  // Replace the memory with the reviewed proposal (the previous one kept for one undo), or undo.
  const memoryChange = (botId, fn) => {
    const bot = typeof botId === 'string' && Object.hasOwn(bots, botId) ? bots[botId] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    const r = fn(bot.dir);
    if (r.error) return { error: r.error };
    reloadBots();
    return { bots: botsList(), state: publicState() };
  };
  handle('aska:bot-memory-replace', (req) => memoryChange(req && req.botId, (dir) => (typeof req.memory === 'string' ? replaceMemory(dir, req.memory, req.notes) : { error: t('bots.memory.invalid') })));
  handle('aska:bot-memory-undo', (botId) => memoryChange(botId, undoMemory));
  // Deleted for good is too much for a slip: the folder goes to the trash when the system has one.
  handle('aska:bot-delete', async (id) => {
    const bot = typeof id === 'string' && Object.hasOwn(bots, id) ? bots[id] : typeof id === 'string' && Object.hasOwn(offBots, id) ? offBots[id] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    if (botBusy(id)) return { error: t('bots.busy', { bot: bot.label }) };
    if (botInTask(id)) return { error: t('bots.inTask', { bot: bot.label }) };
    // ASKA_NO_TRASH: the tests never fill the trash of the machine that runs them.
    const r = await deleteBot(P.bots, id, { trash: process.env.ASKA_NO_TRASH ? null : (p) => shell.trashItem(p) });
    reloadBots();
    return r.error ? { error: r.error, bots: botsList(), state: publicState() } : { bots: botsList(), state: publicState() };
  });
  handle('aska:bot-open-folder', (id) => {
    const bot = typeof id === 'string' && Object.hasOwn(bots, id) ? bots[id] : typeof id === 'string' && Object.hasOwn(offBots, id) ? offBots[id] : null;
    if (bot) shell.openPath(bot.dir);
  });
  // memory/: the folder of the detailed notes, created when first opened.
  handle('aska:bot-memory-folder', (id) => {
    const bot = typeof id === 'string' && Object.hasOwn(bots, id) ? bots[id] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    const folder = path.join(bot.dir, 'memory');
    try {
      sec.ensurePrivateDir(folder);
    } catch (e) {
      return { error: e.message };
    }
    shell.openPath(folder);
    return {};
  });
  // The whole memory (MEMORY.md and memory/), as one Markdown file the user picks.
  handle('aska:bot-memory-export', async (id) => {
    const bot = typeof id === 'string' && Object.hasOwn(bots, id) ? bots[id] : null;
    if (!bot) return { error: t('errors.unknownBot') };
    const r = await dialog.showSaveDialog(win, {
      title: t('settings.bots.memoryExportTitle'),
      defaultPath: path.join(app.getPath('documents'), `${bot.id}-memory.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (r.canceled || !r.filePath) return { canceled: true };
    try {
      sec.writePrivate(r.filePath, exportMemory(bot));
    } catch (e) {
      return { error: e.message };
    }
    return { file: tilde(r.filePath) };
  });
  handle('aska:bot-avatar-clear', (id) => {
    const bot = typeof id === 'string' && Object.hasOwn(bots, id) ? bots[id] : null;
    if (!bot) return { ...publicState(), error: t('errors.unknownBot') };
    clearAvatar(bot.dir);
    reloadBots();
    return publicState();
  });
}

// The settings' Bots tab: every editable field, the personality included (it
// only leaves the main process here, when the settings ask for it).
function botsList() {
  return Object.values(bots).map((loaded) => {
    const b = ownOf(loaded);
    const a = agents[b.agent] || agents[loaded.agent];
    return {
      id: b.id,
      label: b.label,
      description: b.description,
      color: b.ownColor ? b.color : '',
      model: typeof b.model === 'string' ? b.model : '',
      mode: b.mode,
      maxMode: b.maxMode,
      agent: b.agent,
      agentLabel: a ? a.label : b.agent,
      runsOn: agents[loaded.agent] ? agents[loaded.agent].label : loaded.agent, // its fallback agent, when its own is missing
      fallbackFor: b.fallbackFor,
      models: a ? [...new Set([...(a.models || []), ...(extraModels[a.id] || [])])] : [],
      modes: MODE_ORDER.filter((m) => a && a.modes[m] && m !== 'auto'),
      // Ceilings the settings offer: auto only when the config allows it.
      maxModes: MODE_ORDER.filter((m) => a && a.modes[m] && (m !== 'auto' || cfg.allowAutoMode)),
      allow: b.allow,
      remote: b.remote,
      allowSupported: !!(a && a.allowFlag),
      // Allowed commands its agent cannot be granted (Copilot: longer than a subcommand).
      allowIgnored: a ? b.allow.filter((c) => !grantable(a, [c]).length) : [],
      avatar: b.avatar,
      image: b.image,
      soul: b.soul,
      memory: b.memoryAll || '',
      memoryOn: b.memoryOn,
      starters: b.starters,
      schedules: publicSchedules(b),
      autoCopy: b.autoCopy,
      memoryPrev: fs.existsSync(path.join(b.dir, 'MEMORY.md.prev')), // one undo of "Compact"
      topics: (b.topics || []).map((tp) => ({ name: tp.name, title: tp.title, length: tp.text.length })),
      cwd: b.cwd ? tilde(b.cwd) : null,
      enabled: true,
    };
  }).concat(Object.values(offBots).map((o) => ({ id: o.id, label: o.label, description: o.description, enabled: false })));
}

// The CLI a task works with when no bot says otherwise: the orchestrator bot's,
// else the tab's (sent by the window), never the default agent of the settings
// (a work task must not go to a personal CLI). A task saved before it kept its
// CLI (no agentId) falls back on the default agent, as it did then.
function contextAgent(botId, agentId) {
  const b = typeof botId === 'string' && Object.hasOwn(bots, botId) ? bots[botId] : null;
  if (b) return agents[b.agent] && agents[b.agent].binPath ? agents[b.agent] : null;
  if (agentId === undefined || agentId === null) return draftAgent();
  const a = typeof agentId === 'string' && Object.hasOwn(agents, agentId) ? agents[agentId] : null;
  return a && a.binPath ? a : null;
}

// Agent of a new bot, and of the drafts: the default agent, else the first one installed.
function draftAgent() {
  const usable = Object.values(agents).filter((a) => a.binPath);
  return agents[cfg.defaultAgent] && agents[cfg.defaultAgent].binPath ? agents[cfg.defaultAgent] : usable[0] || agents.claude || null;
}

// A bot answering in a tab: it can be neither deleted nor turned off.
const botBusy = (id) => tabs.list.some((x) => x.run && x.run.botId === id) || (!!scheduler && scheduler.busy(id));
// A bot a task still needs: one of its subtasks running, queued or waiting to start.
const botInTask = (id) =>
  !!taskEngine && taskEngine.list().some((task) => task.subtasks.some((s) => !s.botDir && s.botId === id && ['pending', 'queued', 'running'].includes(s.status)));

// ---------- scheduled requests of the bots ----------

const scheduledItems = () => Object.values(bots).flatMap((bot) => bot.schedules.filter((s) => s.enabled).map((schedule) => ({ bot, schedule })));

// As the window shows them: with their next run, as text.
function publicSchedules(bot) {
  return bot.schedules.map((s) => {
    const next = s.enabled && scheduler ? scheduler.next(bot.id, s) : null;
    return {
      id: s.id, when: s.when, prompt: s.prompt, cwd: s.cwd ? tilde(s.cwd) : '', enabled: s.enabled,
      next: next ? new Date(next).toLocaleString(getLanguage(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null,
    };
  });
}

function makeScheduler() {
  if (!scheduler) {
    const { Scheduler } = require('./schedules');
    scheduler = new Scheduler({
      file: P.schedules,
      items: scheduledItems,
      run: runScheduled,
      room: () => MAX_RUNS - tabs.running().length - (taskEngine ? taskEngine.active : 0) - scheduler.active,
    });
  }
  return scheduler;
}

// Started, or stopped, as the bots have schedules or not (nothing is loaded without any).
function syncSchedules() {
  if (!scheduler && !scheduledItems().length) return;
  makeScheduler().arm();
}

// Scheduled answers not opened yet ("to see"): the history shows them first.
// Their ids are kept in a small file: counting them never reads the conversations.
let inboxIds = null;
function inbox() {
  if (!inboxIds) {
    const r = sec.readOwnedJson(P.inbox);
    inboxIds = new Set((Array.isArray(r.data) ? r.data : []).filter((id) => typeof id === 'string').slice(0, 200));
  }
  return inboxIds;
}
const inboxCount = () => (cfg.savePrompts ? inbox().size : 0);

// add, remove: ids. One whose conversation is gone (deleted, too old) leaves too.
function pushInbox({ add = null, remove = null } = {}) {
  const ids = inbox();
  const before = [...ids].join();
  if (add) ids.add(add);
  if (remove) ids.delete(remove);
  for (const id of ids) if (!store.exists(id)) ids.delete(id);
  if ([...ids].join() !== before) {
    try {
      sec.writePrivate(P.inbox, JSON.stringify([...ids]));
    } catch { /* a convenience */ }
  }
  if (win && !win.isDestroyed()) win.webContents.send('aska:inbox', inboxCount());
  refreshTray();
}

function markSeen(conv) {
  if (!conv.unread) return;
  delete conv.unread;
  store.keep(conv);
  pushInbox({ remove: conv.id });
}

// Conversations are not saved, and every tab is taken: the answer waits for a place.
const behind = [];
function flushBehind() {
  while (behind.length && tabs.addBehind(behind[0])) behind.shift();
}

// A request of a bot at a set time, nobody there to answer a question: always
// read-only, without any of its allowed commands, in a folder that needs no
// approval. It makes a conversation of its own, with the failure if it fails.
function runScheduled({ bot, schedule }) {
  const agent = agents[bot.agent];
  const startedAt = new Date().toISOString();
  const key = `${bot.id}/${schedule.id}`;
  const folder = schedule.cwd || bot.cwd || P.workspace;
  const conv = store.create(folder);
  conv.scheduled = { bot: bot.id, id: schedule.id };
  const turn = { agent: bot.agent, label: agent ? agent.label : bot.agent, model: null, mode: 'read', prompt: schedule.prompt, answer: '', status: 'running', ts: startedAt, bot: bot.id, botLabel: bot.label };
  conv.turns.push(turn);

  const { factsInstruction, takeFacts } = require('./schedules');
  const finish = (res, { inv = null, cwd = folder, error = null } = {}) => {
    const ok = !error && res.ok;
    // Facts proposed to remember: taken out of the answer, kept only on a click.
    if (bot.memoryOn) {
      const r = takeFacts(turn.answer);
      turn.answer = r.answer;
      if (r.facts.length) turn.facts = r.facts;
    }
    turn.status = ok ? 'ok' : res.reason === 'cancel' ? 'cancel' : 'error';
    turn.durationMs = res.durationMs || 0;
    if (turn.status === 'error') {
      const text = error || { timeout: t('errors.timeout', { sec: cfg.timeoutSec }), overflow: t('errors.overflow'), 'spawn-error': t('errors.spawnError', { error: res.error }) }[res.reason] || t('errors.exitCode', { code: res.code });
      turn.notice = { kind: 'error', text: [text, (res.stderrTail || '').slice(-1500)].filter(Boolean).join('\n\n') };
    }
    // Conversations are not saved: the answer goes to a tab, or it would be lost.
    if (cfg.savePrompts) {
      if (turn.status !== 'cancel') conv.unread = true;
      store.save(conv);
      store.pruneScheduled(key);
      pushInbox({ add: turn.status !== 'cancel' ? conv.id : null });
    } else {
      behind.push(conv);
      if (behind.length > 20) behind.shift();
      flushBehind();
    }
    const seen = { visible: !!win && win.isVisible() && !hideTimer && !blurTimer, focused: !!win && win.isFocused(), mini, status: turn.status };
    if (shouldNotify(cfg.notify, seen)) {
      const content = notificationContent({ agentLabel: bot.label, status: turn.status, answer: turn.answer, notice: turn.notice, title: conv.title || schedule.prompt.slice(0, 60), preview: cfg.notifyPreview });
      notifier({ conversationId: conv.id, ...content });
    }
    if (turn.status !== 'cancel' && (!seen.visible || mini)) setUnread(unread + 1);
    sec.appendAudit(P.audit, {
      ts: startedAt, schedule: key, agent: bot.agent, bot: bot.id, mode: 'read', cwd,
      bin: agent ? agent.binPath : undefined, argv: inv ? inv.logArgv : undefined, conversation: conv.id, model: turn.model,
      prompt: cfg.savePrompts ? schedule.prompt : undefined, result: res.reason, code: res.code ?? null, durationMs: res.durationMs || 0,
    });
    if (taskEngine) taskEngine.pump(); // a place for a waiting subtask
    setImmediate(pushTabs); // once it no longer counts as running
  };
  const refused = (error) => {
    finish({ ok: false, reason: 'refused' }, { error });
    return { cancel() {}, done: Promise.resolve() };
  };

  if (!agent || !agent.binPath) return refused(t('errors.agentUnavailable', { agent: bot.agent, error: agent ? agent.binError : '' }));
  const dir = sec.checkWorkdir(folder, 'read');
  if (dir.error) return refused(dir.error);
  const notAllowed = folderRefusal(agent, dir.path);
  if (notAllowed) return refused(notAllowed);
  // A CLI that must vouch for the folder's content (Cursor): only where it was already approved.
  if (agent.trustFlag && dir.path !== fsRealWorkspace() && !trust.isTrusted(dir.path)) return refused(t('schedules.notTrusted', { path: tilde(dir.path), agent: agent.label }));
  conv.cwd = dir.path;
  const { excess, canPass } = commandFit(agent);
  turn.model = modelOf(agent, bot);
  // The bot's detailed notes whose topic the request names, as in a tab.
  const topics = topicsIn(bot, [schedule.prompt]);
  if (topics.length) turn.topics = topics.map((x) => x.name);
  const notes = src.buildSourcesBlock(topicDocs(topics), src.budgetFor(agent));
  let inv;
  try {
    const prompt = bot.memoryOn ? [schedule.prompt, factsInstruction()].join('\n\n') : schedule.prompt;
    inv = invocationFor({ agent, mode: 'read', prompt, turns: [], bot, model: turn.model, excess, canPass, allow: [], withDocs: notes ? (body) => src.withSources(notes, body) : null });
  } catch (e) {
    return refused(e.message);
  }
  let streamError = null;
  const handle = launchAgent(
    agent,
    inv.argv,
    { cwd: dir.path, stdin: inv.stdin, output: agent.output, timeoutMs: cfg.timeoutSec * 1000, maxBytes: cfg.maxOutputKb * 1024 },
    (ev) => {
      if (ev.type === 'text' && turn.answer.length < MAX_ANSWER) turn.answer += ev.text;
      else if (ev.type === 'meta' && ev.model) turn.model = ev.model;
      else if (ev.type === 'error') streamError = ev.text;
    }
  );
  setImmediate(refreshTray);
  return { cancel: () => handle.cancel(), done: handle.done.then((res) => finish(res, { inv, cwd: dir.path, error: streamError })) };
}

// ---------- tasks (several bots at once, each in its worktree) ----------
// Loaded on first use only: Aska starts and runs as before for whoever never opens them.

let taskEngine = null;
let scheduler = null; // requests of the bots at a set time, once a bot has some
let onTaskDone = null; // set with the tasks' IPC (a next wave)
const waving = new Set(); // tasks whose next wave is being written

function tasksModule() {
  if (taskEngine) return taskEngine;
  const git = sec.resolveBinary(['git'], { envPath: searchPath() });
  if (git.error) throw new Error(t('tasks.noGit', { error: git.error }));
  const { TaskEngine } = require('./tasks/engine');
  const { TaskStore } = require('./tasks/store');
  taskEngine = new TaskEngine({
    store: new TaskStore(P.tasks),
    gitBin: git.path,
    worktreesDir: P.worktrees,
    launch: launchSubtask,
    busy: () => tabs.running().length + (scheduler ? scheduler.active : 0),
    max: MAX_RUNS,
    onUpdate: (task) => {
      if (win && !win.isDestroyed()) win.webContents.send('aska:task', publicTask(task));
      pushBots();
    },
    onDone: (task) => {
      if (onTaskDone) onTaskDone(task);
    },
  });
  taskEngine.gitBin = git.path;
  return taskEngine;
}

// A subtask's agent, run like a tab's request: its bot (personality, model,
// allowed commands: granted when the task was approved), in its worktree.
// The bot of a subtask: one of ~/.aska/bots, or its temporary bot (read again from its folder).
function subtaskBot(s) {
  if (s.botDir) return require('./tasks/bots').loadTempBot(s.botDir, s.n, { agents, allowAutoMode: cfg.allowAutoMode });
  return Object.hasOwn(bots, s.botId) ? bots[s.botId] : null;
}

function launchSubtask(task, s) {
  const bot = subtaskBot(s);
  if (!bot) return { error: t('errors.unknownBot') };
  const agent = agents[bot.agent];
  if (!agent || !agent.binPath) return { error: t('errors.agentUnavailable', { agent: bot.agent, error: agent ? agent.binError : '' }) };
  // The worktree is Aska's own folder (as the scratch space): writing there needs no other approval.
  const dir = sec.checkWorkdir(s.worktree, s.mode, os.homedir(), [fs.realpathSync(s.worktree)]);
  if (dir.error) return { error: dir.error };
  // The folders allowed to the CLI: the repository the worktree was made from.
  const refused = folderRefusal(agent, s.repo);
  if (refused) return { error: refused };
  // Its agent went missing since the approval: the fallback gets neither commands nor the autonomous mode.
  const allow = bot.fallbackFor ? [] : s.allow;
  const mode = bot.fallbackFor && s.mode === 'auto' ? 'edit' : s.mode;
  const { excess, canPass } = commandFit(agent);
  const model = modelOf(agent, bot);
  // Its instruction, then how to report (read when it ends, see tasks/report.js).
  const prompt = [s.prompt, require('./tasks/report').reportInstruction(getLanguage())].join('\n\n');
  // The bot's detailed notes whose topic the subtask's instruction names.
  const notes = src.buildSourcesBlock(topicDocs(topicsIn(bot, [s.prompt])), src.budgetFor(agent));
  const withDocs = notes ? (body) => src.withSources(notes, body) : null;
  const inv = invocationFor({ agent, mode, prompt, turns: [], bot, model, excess, canPass, allow, withDocs });
  let answer = '';
  const startedAt = new Date().toISOString();
  // The journal of the subtask, shown live in the Tasks view (saved when it ends).
  let shown = null;
  const show = () => {
    shown = null;
    if (s.status === 'running' && win && !win.isDestroyed()) win.webContents.send('aska:task', publicTask(task));
  };
  const handle = launchAgent(
    agent,
    inv.argv,
    { cwd: dir.path, scope: s.repo, stdin: inv.stdin, output: agent.output, timeoutMs: cfg.timeoutSec * 1000, maxBytes: cfg.maxOutputKb * 1024 },
    (ev) => {
      if (ev.type !== 'text' || answer.length >= MAX_ANSWER) return;
      answer += ev.text;
      s.answer = answer;
      if (!shown) shown = setTimeout(show, 300);
    }
  );
  return {
    cancel: () => handle.cancel(),
    done: handle.done.then((res) => {
      clearTimeout(shown);
      sec.appendAudit(P.audit, {
        ts: startedAt,
        task: task.id,
        subtask: s.n,
        agent: agent.id,
        bot: bot.id,
        mode,
        cwd: dir.path,
        bin: agent.binPath,
        argv: inv.logArgv,
        remote: allow.filter(isRemote).length ? allow.filter(isRemote) : undefined,
        prompt: cfg.savePrompts ? s.prompt : undefined,
        result: res.reason,
        code: res.code ?? null,
        durationMs: res.durationMs,
      });
      return { ...res, answer };
    }),
  };
}

// What the window sees of a task (the bots by their public fields).
function publicTask(task) {
  const { taskSummary, prText } = require('./tasks/report');
  const next = require('./tasks/waves').nextWave(task);
  return {
    ...task,
    overview: taskSummary(task),
    // A next wave: being written, or whether one may be asked for (and why not).
    asking: waving.has(task.id),
    nextWave: next.error ? { error: next.error } : { n: next.n },
    subtasks: task.subtasks.map((s) => {
      const b = subtaskBot(s);
      const { botDir, ...rest } = s;
      if (typeof rest.answer === 'string' && rest.answer.length > 8000) rest.answer = rest.answer.slice(-8000);
      // What the "Push and open the pull request" confirmation shows.
      if (s.branch && !s.pr) rest.prTitle = prText(task, s).title;
      return { ...rest, temporary: !!botDir, repo: tilde(s.repo), worktree: s.worktree ? tilde(s.worktree) : null, bot: b ? { id: b.id, label: b.label, color: b.color, avatar: b.avatar, image: b.image } : { id: s.botId, label: s.botLabel || s.botId } };
    }),
    root: tilde(task.root),
  };
}

function setupTaskIpc() {
  const engineOr = (fn) => {
    try {
      return fn(tasksModule());
    } catch (e) {
      return { error: e.message };
    }
  };
  // The tasks, and the folder offered for a new one (the active tab's, unless it is the scratch space).
  handle('aska:tasks-list', () => engineOr((e) => ({ tasks: e.list().map(publicTask), root: cwd === P.workspace ? '' : tilde(cwd) })));
  // The folder of a new task, chosen in the system dialog (the tab's folder does not change).
  handle('aska:task-pick-root', async (from) => {
    dialogOpen = true;
    try {
      const start = typeof from === 'string' ? homePath(from.trim()) : '';
      const r = await dialog.showOpenDialog(win, {
        title: t('app.pickDirTitle'),
        defaultPath: start && path.isAbsolute(start) ? start : os.homedir(),
        properties: ['openDirectory'],
      });
      if (r.canceled || !r.filePaths[0]) return { cancelled: true };
      const d = sec.checkWorkdir(r.filePaths[0], 'read');
      return d.error ? { error: d.error } : { path: d.path, label: tilde(d.path) };
    } finally {
      dialogOpen = false;
      if (win) win.focus();
    }
  });
  handle('aska:task-create', (input) =>
    engineOr((e) => {
      const { checkTask } = require('./tasks/check');
      const ctxAgent = contextAgent(input && input.orchestrator, input && input.agent);
      if (!ctxAgent) return { error: t('errors.unknownAgent') };
      const c = checkTask(input, { bots, agents, allowAutoMode: cfg.allowAutoMode, gitBin: e.gitBin, defaultAgent: ctxAgent.id });
      if (c.error) return c;
      const task = e.store.create(c);
      task.agent = ctxAgent.id; // the CLI of its next waves
      // Who planned it (asked again for a next wave), and whether a wave within its rights starts by itself.
      task.orchestrator = typeof input.orchestrator === 'string' && Object.hasOwn(bots, input.orchestrator) ? input.orchestrator : null;
      task.auto = input.auto === true;
      task.wave = 1;
      for (const s of task.subtasks) s.wave = 1;
      // Temporary bots: written into the task's folder once it has its id.
      writeTempBots(e, task);
      return { task: publicTask(e.add(task)) };
    })
  );
  handle('aska:task-start', (req) => engineOr((e) => e.start(req && req.id, req && Array.isArray(req.numbers) ? req.numbers : null)));
  handle('aska:task-cancel', (req) => engineOr((e) => e.cancel(req && req.id, req && Number.isInteger(req.n) ? req.n : null)));
  handle('aska:task-cleanup', (id) => engineOr((e) => e.cleanup(id)));
  // The orchestrator: a bot (or the default agent), read-only in the task's
  // folder, one run at a time (a plan, or a next wave). Nothing is created:
  // its subtasks come back with their rights, for the review.
  let planRun = null;

  async function askOrchestrator({ goal, rootPath, repos, botId, agentId, wave = null, continuable = null, max }) {
    if (planRun) return { error: t('tasks.planBusy') };
    const orchestrator = typeof botId === 'string' && Object.hasOwn(bots, botId) ? bots[botId] : null;
    const agent = contextAgent(botId, agentId);
    if (!agent || !agent.binPath) return { error: t('errors.unknownAgent') };
    const { planPrompt, parsePlan } = require('./tasks/plan');
    const publicBots = Object.values(bots).map((b) => ({ id: b.id, label: b.label, description: b.description, agent: b.agent, maxMode: b.maxMode, allow: b.allow }));
    const prompt = planPrompt({ goal, repos: repos.map((r) => path.relative(rootPath, r).split(path.sep).join('/') || '.'), bots: publicBots, lang: getLanguage(), allowAutoMode: cfg.allowAutoMode, wave });
    const { excess, canPass } = commandFit(agent);
    let inv;
    try {
      // Read-only, without the orchestrator's allowed commands: a plan changes nothing.
      inv = invocationFor({ agent, mode: 'read', prompt, turns: [], bot: orchestrator, model: modelOf(agent, orchestrator), excess, canPass, allow: [] });
    } catch (err) {
      return { error: err.message };
    }
    let answer = '';
    const startedAt = new Date().toISOString();
    planRun = launchAgent(
      agent,
      inv.argv,
      { cwd: rootPath, stdin: inv.stdin, output: agent.output, timeoutMs: cfg.timeoutSec * 1000, maxBytes: cfg.maxOutputKb * 1024 },
      (ev) => {
        if (ev.type === 'text' && answer.length < MAX_ANSWER) answer += ev.text;
      }
    );
    const res = await planRun.done;
    planRun = null;
    sec.appendAudit(P.audit, { ts: startedAt, plan: true, wave: wave ? wave.n : undefined, agent: agent.id, bot: orchestrator ? orchestrator.id : undefined, mode: 'read', cwd: rootPath, argv: inv.logArgv, prompt: cfg.savePrompts ? goal : undefined, result: res.reason, durationMs: res.durationMs });
    if (res.reason === 'cancel') return { cancelled: true };
    if (!res.ok && !answer.trim()) return { error: t('bots.draft.failed', { agent: agent.label, error: res.error || (res.stderrTail || '').slice(-300) || res.reason }) };
    const p = parsePlan(answer, { root: rootPath, repos, bots, continuable, ...(max ? { max } : {}) });
    if (p.error) return { error: p.error };
    // Each subtask with its rights, as the review shows them (and lets lower):
    // one whose bot cannot run is left out, and said.
    const { rightsOf } = require('./tasks/check');
    const ctx = { bots, agents, allowAutoMode: cfg.allowAutoMode, defaultAgent: agent.id };
    const notes = [...p.plan.notes];
    const subtasks = [];
    for (const [i, s] of p.plan.subtasks.entries()) {
      const r = rightsOf(s, i + 1, ctx);
      if (r.error) notes.push(r.error);
      else subtasks.push({ ...s, repoLabel: path.relative(rootPath, s.repo).split(path.sep).join('/') || '.', rights: r.rights });
    }
    if (p.plan.subtasks.length && !subtasks.length) return { error: notes.join('\n') || t('tasks.planEmpty') };
    return { plan: { summary: p.plan.summary, notes, subtasks }, agent: agent.label };
  }

  // Temporary bots of the subtasks from number "from": written into the task's folder.
  function writeTempBots(e, task, from = 1) {
    const { writeTempBot } = require('./tasks/bots');
    for (const s of task.subtasks) {
      if (s.n < from || !s.temp) continue;
      s.botDir = path.join(e.store.botsDir(task.id), String(s.n));
      s.botLabel = s.temp.label;
      writeTempBot(s.botDir, s.temp);
      delete s.temp;
    }
    e.store.save(task);
  }

  // A task ended by itself: its next wave, if the user chose to continue automatically.
  onTaskDone = (task) => {
    if (task.auto) proposeWave(taskEngine, task, { auto: true }).catch(() => {});
  };

  handle('aska:task-plan', async (req) => {
    let e;
    try {
      e = tasksModule();
    } catch (err) {
      return { error: err.message };
    }
    const v = req && typeof req === 'object' ? req : {};
    const goal = typeof v.goal === 'string' ? v.goal.trim() : '';
    if (!goal || goal.length > 2000 || goal.includes('\0')) return { error: t('tasks.badGoal', { max: 2000 }) };
    const rawRoot = typeof v.root === 'string' ? homePath(v.root.trim()) : '';
    if (!rawRoot || !path.isAbsolute(rawRoot)) return { error: t('tasks.badRoot') };
    const root = sec.checkWorkdir(rawRoot, 'read');
    if (root.error) return { error: root.error };
    if (planRun) return { error: t('tasks.planBusy') };
    const { findRepos, realPath } = require('./tasks/worktree');
    const rootPath = realPath(root.path);
    const repos = findRepos(e.gitBin, rootPath);
    if (!repos.length) return { error: t('tasks.noRepos', { root: tilde(rootPath) }) };
    const r = await askOrchestrator({ goal, rootPath, repos, botId: v.botId, agentId: v.agent });
    if (r.error || r.cancelled) return r;
    if (!r.plan.subtasks.length) return { error: r.plan.notes.join('\n') || t('tasks.planEmpty') };
    return { plan: { goal, root: rootPath, rootLabel: tilde(rootPath), ...r.plan }, agent: r.agent };
  });

  // A next wave, from the reports of the finished subtasks. Within the rights
  // already approved and with "Continue automatically", it starts by itself;
  // otherwise it waits on the board for the user's review.
  async function proposeWave(e, task, { auto = false } = {}) {
    const { nextWave, continuable, newRights } = require('./tasks/waves');
    const next = nextWave(task);
    if (next.error) return { error: next.error };
    if (planRun) return { error: t('tasks.planBusy') };
    const { findRepos } = require('./tasks/worktree');
    const { orchestratorReport } = require('./tasks/report');
    const repos = findRepos(e.gitBin, task.root);
    const results = orchestratorReport(task, (s) => path.relative(task.root, s.repo).split(path.sep).join('/') || '.');
    waving.add(task.id);
    e.onUpdate(task);
    let r;
    try {
      r = await askOrchestrator({ goal: task.goal, rootPath: task.root, repos, botId: task.orchestrator, agentId: task.agent, wave: { n: next.n, max: require('./tasks/waves').MAX_WAVES, room: next.room, results }, continuable: continuable(task), max: next.room });
    } finally {
      waving.delete(task.id);
    }
    if (r.error || r.cancelled) {
      e.onUpdate(task);
      return r;
    }
    // Nothing more to do: said on the board.
    if (!r.plan.subtasks.length) {
      task.waveNote = r.plan.summary || t('tasks.wave.nothing');
      e.changed(task);
      return { done: true, task: publicTask(task) };
    }
    const subtasks = r.plan.subtasks.map((s) => {
      const mode = s.rights.modes.includes(s.mode) ? s.mode : s.rights.modes[Math.min(1, s.rights.modes.length - 1)];
      return { ...s, mode, newRights: newRights(task, { repo: s.repo, mode, allow: s.rights.commands ? s.rights.allow : [] }) };
    });
    const proposal = { n: next.n, summary: r.plan.summary, notes: r.plan.notes, agent: r.agent, subtasks };
    delete task.waveNote;
    if (auto && task.auto && subtasks.every((s) => !s.newRights.length)) {
      const a = approveWave(e, task, subtasks.map((s) => ({ repo: s.repo, prompt: s.prompt, mode: s.mode, continues: s.continues, ...(s.botId ? { botId: s.botId } : { bot: s.bot }) })));
      if (!a.error) return { task: publicTask(task), started: true };
      task.proposal = { ...proposal, notes: [...proposal.notes, a.error] };
    } else task.proposal = proposal;
    e.changed(task);
    return { task: publicTask(task) };
  }

  // The subtasks of a wave, as approved: checked like a new task's, then started.
  function approveWave(e, task, list) {
    const { nextWave, continuable } = require('./tasks/waves');
    const next = nextWave(task);
    if (next.error) return next;
    if (!Array.isArray(list) || !list.length || list.length > next.room) return { error: t('tasks.badCount', { max: next.room }) };
    const { checkTask } = require('./tasks/check');
    const ctxAgent = contextAgent(task.orchestrator, task.agent);
    if (!ctxAgent) return { error: t('errors.unknownAgent') };
    const c = checkTask({ goal: task.goal, root: task.root, subtasks: list }, { bots, agents, allowAutoMode: cfg.allowAutoMode, gitBin: e.gitBin, defaultAgent: ctxAgent.id });
    if (c.error) return c;
    const cont = continuable(task);
    const subtasks = c.subtasks.map((s, i) => {
      const from = Number.isInteger(list[i].continues) ? cont.get(list[i].continues) : null;
      return from && from.repo === s.repo ? { ...s, continues: from.n } : s;
    });
    const first = task.subtasks.length + 1;
    const r = e.addWave(task.id, subtasks);
    if (r.error) return r;
    writeTempBots(e, task, first);
    return e.start(task.id);
  }

  handle('aska:task-wave', (id) => {
    let e;
    try {
      e = tasksModule();
    } catch (err) {
      return { error: err.message };
    }
    const task = typeof id === 'string' ? e.get(id) : null;
    if (!task) return { error: t('tasks.unknown') };
    return proposeWave(e, task);
  });
  handle('aska:task-wave-approve', (req) =>
    engineOr((e) => {
      const task = req && typeof req.id === 'string' ? e.get(req.id) : null;
      if (!task || !task.proposal) return { error: t('tasks.unknown') };
      const r = approveWave(e, task, req.subtasks);
      return r.error ? r : { task: publicTask(task) };
    })
  );
  handle('aska:task-wave-dismiss', (id) =>
    engineOr((e) => {
      const task = typeof id === 'string' ? e.get(id) : null;
      if (!task) return { error: t('tasks.unknown') };
      delete task.proposal;
      e.changed(task);
      return { task: publicTask(task) };
    })
  );
  handle('aska:task-plan-cancel', () => {
    if (planRun) planRun.cancel();
  });
  // "Push and open the pull request" (confirmed in the window): Aska runs git
  // push and gh pr create itself, without a shell; never forced, never merged.
  const prRunning = new Set();
  handle('aska:task-pr', async (req) => {
    let e;
    try {
      e = tasksModule();
    } catch (err) {
      return { error: err.message };
    }
    const task = req && typeof req.id === 'string' ? e.get(req.id) : null;
    const s = task && Number.isInteger(req.n) ? task.subtasks.find((x) => x.n === req.n) : null;
    if (!s || !s.worktree || !s.branch) return { error: t('tasks.unknown') };
    if (s.pr) return { error: t('tasks.pr.already', { url: s.pr.url }) };
    if (!['done', 'check'].includes(s.status) || e.running.has(`${task.id}/${s.n}`)) return { error: t('tasks.pr.notFinished') };
    const key = `${task.id}/${s.n}`;
    if (prRunning.has(key)) return { error: t('tasks.pr.busy') };
    const { summary } = require('./tasks/worktree');
    s.summary = summary(e.gitBin, { dir: s.worktree, base: s.base });
    if (!s.summary.commits.length) return { error: t('tasks.pr.noCommits', { branch: s.branch }) };
    const { prText } = require('./tasks/report');
    const { title, body } = prText(task, s);
    const found = sec.resolveBinary(['gh'], { envPath: searchPath() });
    const gh = found.error ? null : resolveLaunch(found.path, { envPath: searchPath() });
    prRunning.add(key);
    const startedAt = new Date().toISOString();
    let r;
    try {
      // The user's own environment (their git and gh credentials), never prompting.
      const env = sec.setEnvVar({ ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }, 'PATH', searchPath());
      r = await require('./tasks/pr').pushAndOpenPr({
        gitBin: e.gitBin,
        gh: gh && !gh.error ? gh : null,
        ghError: found.error || (gh && gh.error),
        dir: s.worktree,
        branch: s.branch,
        baseRef: s.baseRef,
        title,
        body,
        env,
      });
    } finally {
      prRunning.delete(key);
    }
    for (const step of r.steps) {
      sec.appendAudit(P.audit, { ts: startedAt, task: task.id, subtask: s.n, action: 'push-pr', cwd: s.worktree, bin: step.bin, argv: step.argv, result: step.ok ? 'ok' : 'error' });
    }
    if (r.pushed) s.pushed = true;
    if (r.url) s.pr = { url: r.url, at: new Date().toISOString() };
    e.changed(task);
    return { task: publicTask(task), url: r.url, pushed: r.pushed, error: r.error };
  });
  // "Remember for @bot": a fact proposed in a subtask's report, written into the
  // bot's memory only on this click (a subtask never writes it). A temporary
  // bot must have been kept first; each fact is retained once.
  handle('aska:task-remember', (req) =>
    engineOr((e) => {
      const task = req && typeof req.id === 'string' ? e.get(req.id) : null;
      const s = task && Number.isInteger(req.n) ? task.subtasks.find((x) => x.n === req.n) : null;
      const fact = s && s.report && Array.isArray(s.report.remember) && Number.isInteger(req.i) ? s.report.remember[req.i] : null;
      if (!fact) return { error: t('tasks.unknown') };
      const target = s.botDir ? s.kept : s.botId;
      if (!target) return { error: t('tasks.rememberKeepFirst') };
      if (!Object.hasOwn(bots, target)) return { error: t('errors.unknownBot') };
      if (!bots[target].memoryOn) return { error: t('bots.memory.disabled', { bot: bots[target].label }) };
      s.remembered = Array.isArray(s.remembered) ? s.remembered : [];
      if (s.remembered.includes(req.i)) return { error: t('tasks.rememberedAlready') };
      const r = addMemoryEntry(bots[target].dir, fact);
      if (r.error) return r;
      s.remembered.push(req.i);
      e.changed(task);
      reloadBots();
      return { task: publicTask(task), bot: bots[target] ? bots[target].label : target, state: publicState() };
    })
  );
  // Keeps a temporary bot: copied into ~/.aska/bots, offered with "@" from now on.
  handle('aska:task-keep-bot', (req) =>
    engineOr((e) => {
      const task = req && typeof req.id === 'string' ? e.get(req.id) : null;
      const s = task && Number.isInteger(req.n) ? task.subtasks.find((x) => x.n === req.n) : null;
      if (!s || !s.botDir) return { error: t('tasks.unknown') };
      if (s.kept) return { error: t('tasks.alreadyKept', { bot: s.kept }) };
      const taken = [...Object.values(bots), ...Object.values(offBots)].map((b) => b.label);
      const r = require('./tasks/bots').keepTempBot(s.botDir, { botsDir: P.bots, taken, agents, allowAutoMode: cfg.allowAutoMode });
      if (r.errors) return { error: Object.values(r.errors)[0] };
      s.kept = r.id;
      e.changed(task);
      reloadBots();
      return { botId: r.id, task: publicTask(task), state: publicState() };
    })
  );
}

// Bots read again after a change made from the window (their warnings were shown at startup).
function reloadBots() {
  const r = loadBots(P.bots, { agents, allowAutoMode: cfg.allowAutoMode });
  bots = r.bots;
  offBots = r.off;
  pushTabs();
  // A bot's shortcut added, changed or removed (settings, files): registered again.
  if (app.isReady() && shortcutKey() !== botShortcuts) registerShortcut();
  syncSchedules();
}

// ---------- lifecycle ----------

const argv = process.argv.slice(1);

// "aska --help" / "--version": answer in the terminal, without opening a window.
if (wantsCliOutput(argv)) {
  printCli(argv);
  app.exit(0);
}
const wants = (flag) => argv.includes(flag);

const APP_FLAGS = ['--toggle', '--selection', '--hidden', '--reload', '--restart', '--replaced', '--quit', '--no-autostart'];
// "aska --bot=trad": opens Aska on that bot (a desktop shortcut, on Wayland).
const botArg = (list) => {
  const a = list.find((x) => typeof x === 'string' && x.startsWith('--bot='));
  const id = a ? a.slice(6) : '';
  return /^[a-z][a-z0-9_-]{0,31}$/.test(id) ? id : null;
};

// Replaces the running instance: a helper instance sends it "--quit"
// (understood even by old versions), then we relaunch in its place.
// "--replaced" prevents any loop if the old instance refuses to close.
function replaceRunningInstance() {
  const { spawn } = require('child_process');
  const root = app.getAppPath();
  const chromiumFlags = argv.filter((a) => a.startsWith('--') && !APP_FLAGS.includes(a) && !a.startsWith('--bot='));
  spawn(process.execPath, [...chromiumFlags, root, '--quit'], { detached: true, stdio: 'ignore', env: process.env }).unref();
  setTimeout(() => {
    const userArgs = argv.filter((a) => APP_FLAGS.includes(a) && a !== '--restart');
    app.relaunch({ args: [...chromiumFlags, root, ...userArgs, '--replaced'] });
    app.exit(0);
  }, 2500);
}

// Windows: notifications only show if a Start menu shortcut carries the app's
// identity (AppUserModelID). Only Electron's shortcut API can write it, so
// scripts/install.ps1 calls "--install-shortcuts".
const APP_ID = 'aska';
if (process.platform === 'win32' && wants('--install-shortcuts')) {
  // Never hang: whatever happens, the process ends.
  const done = (code, out) => {
    (code ? process.stderr : process.stdout).write(out + '\n');
    app.exit(code);
  };
  setTimeout(() => done(2, 'Timed out while creating the shortcuts.'), 30000).unref();
  app.whenReady().then(() => {
    const fs = require('fs');
    loadConfig(P.config, { systemLangs: systemLangs() }); // language of the shortcut description
    const programs = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    const root = path.join(__dirname, '..', '..');
    const link = (file, args) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // "create" creates the shortcut or overwrites it ("replace" fails if it does not exist).
      const ok = shell.writeShortcutLink(file, 'create', {
        target: process.execPath,
        args: `"${root}" ${args}`,
        cwd: root,
        description: t('app.shortcutDescription'),
        icon: process.execPath,
        iconIndex: 0,
        appUserModelId: APP_ID,
      });
      if (!ok) throw new Error(`cannot write ${file}`);
      const back = shell.readShortcutLink(file);
      if (back.appUserModelId !== APP_ID) throw new Error(`identity missing from shortcut ${file}`);
      return { file, appUserModelId: back.appUserModelId, target: back.target };
    };
    const startup = path.join(programs, 'Startup', 'Aska.lnk');
    const made = [link(path.join(programs, 'Aska.lnk'), '--toggle')];
    if (wants('--no-autostart')) fs.rmSync(startup, { force: true });
    else made.push(link(startup, '--hidden'));
    done(0, JSON.stringify(made));
  }).catch((e) => done(1, `Cannot create the shortcuts: ${e.message}`));
} else if (!app.requestSingleInstanceLock()) {
  // An instance is already running: it receives our arguments ("second-instance") and toggles.
  // But if it runs other code than ours (Aska updated without being relaunched),
  // its features are stale: we replace it instead of reopening it.
  const running = runningInstance(sec.readOwnedJson, P.run);
  const stale = !running || running.build !== BUILD;
  if ((stale || wants('--restart')) && !wants('--quit') && !wants('--replaced')) replaceRunningInstance();
  else app.quit();
} else {
  app.on('second-instance', (_e, secondArgv) => {
    if (secondArgv.includes('--quit')) {
      quitting = true;
      app.quit();
    } else if (secondArgv.includes('--selection')) {
      askAboutSelection();
    } else if (botArg(secondArgv)) {
      openBot(botArg(secondArgv));
    } else if (secondArgv.includes('--reload')) {
      loadEverything();
      registerShortcut();
      setupTray();
      syncSchedules();
    } else {
      toggleWindow();
    }
  });

  // Windows: app identity, required for notifications.
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

  app.whenReady().then(() => {
    if (wants('--quit')) return app.quit();
    // macOS: Aska is a background tool, with no Dock icon or menu.
    if (process.platform === 'darwin') app.setActivationPolicy('accessory');
    // Active instance: this file identifies it (aska --help, replacement).
    try {
      sec.writePrivate(P.run, JSON.stringify({ pid: process.pid, build: BUILD, version: app.getVersion(), startedAt: new Date().toISOString() }));
    } catch { /* convenience only */ }
    // No web permission (camera, geolocation, web notifications…) is granted.
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    // No spell checker: Chromium would download its dictionaries from Google's
    // servers. Aska makes no network request of its own besides the documents.
    try {
      session.defaultSession.setSpellCheckerEnabled(false);
      session.defaultSession.setSpellCheckerDictionaryDownloadURL('https://127.0.0.1/');
    } catch { /* not available on this system: nothing to download either */ }

    loadEverything();
    registerIpc();
    setupTaskIpc();
    // Agents that need a model (Ollama): list preloaded, to have a default one.
    for (const a of Object.values(agents)) if (a.requiresModel && a.binPath) listModels({ agentId: a.id }).catch(() => {});
    registerShortcut();
    createWindow();
    setupTray();
    syncSchedules();
    win.webContents.once('did-finish-load', () => {
      if (wants('--selection')) askAboutSelection();
      else if (botArg(argv)) openBot(botArg(argv));
      else if (!wants('--hidden')) showWindow();
    });
  });

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  app.on('before-quit', () => {
    quitting = true;
    for (const t of tabs ? tabs.running() : []) t.run.handle.cancel();
    if (scheduler) scheduler.stop();
    if (taskEngine) taskEngine.stopAll();
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (tray) tray.destroy();
    // Only remove the file if it is still ours (a new instance may have rewritten it).
    try {
      const r = sec.readOwnedJson(P.run);
      if (r.data && r.data.pid === process.pid) require('fs').rmSync(P.run, { force: true });
    } catch { /* already removed */ }
  });
  app.on('window-all-closed', () => {}); // the app stays resident
}
