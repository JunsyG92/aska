'use strict';
const { app, BrowserWindow, globalShortcut, ipcMain, dialog, screen, clipboard, Notification, session, shell, Tray, Menu, nativeImage } = require('electron');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const { paths, loadConfig } = require('./config');
const { MODES, MODE_ORDER, resolveAgents, buildInvocation, fitInvocation, isModel, canPickModel } = require('./agents');
const { ConversationStore, buildContextPrompt, HISTORY_CHARS, MAX_ANSWER } = require('./conversations');
const { discoverModels } = require('./models');
const src = require('./sources');
const { shouldNotify, notificationContent, createNotifier } = require('./notify');
const { Tabs } = require('./tabs');
const sec = require('./security');
const { runAgent } = require('./runner');
const { resolveLaunch, buildCommand, extendedPath, commandLineExcess } = require('./launch');
const { buildId, runningInstance } = require('./build');
const { createTray } = require('./tray');
const { readSelection, quoteSelection, MAX_CHARS: MAX_SELECTION } = require('./selection');
const { keyLabels, ACTIONS } = require('./keys');
const { settingsView, validateSettings, mergeConfig } = require('./settings');
const gnome = require('./gnome');
const mcp = require('./mcp');
const approve = require('./mcp-approve');
const mcpStore = require('./mcp-store');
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
// MCP servers found on the machine (Aska Link apps and the CLIs' own), see mcp.js.
let mcpFound = { servers: [], errors: [], cliNames: {} };
let mcpOwn = { servers: {}, hidden: [] }; // Aska's own servers and the hidden ones (mcp-store.js)
const mcpOwnFile = () => path.join(P.configDir, 'mcp.json');
const mcpTools = new Map(); // server id -> its tool list, once read
const MCP_PROXY = path.join(__dirname, 'mcp-proxy.js');
const mcpRunsDir = () => path.join(P.stateDir, 'mcp-runs');

// PATH extended with the usual CLI locations (see launch.js).
const searchPath = () => extendedPath();

// Environment passed to an agent: filtered, with the extended PATH above.
function agentEnv(agent) {
  return sec.setEnvVar(sec.buildEnv(process.env, agent.env, cfg.envPassthrough), 'PATH', searchPath());
}

// Runs an agent command (Windows: without cmd.exe for npm launchers).
function launchAgent(agent, argv, opts, onEvent) {
  let cmd;
  try {
    cmd = buildCommand(agent.launch, argv);
  } catch (e) {
    return { cancel() {}, done: Promise.resolve({ ok: false, reason: 'spawn-error', error: e.message, durationMs: 0, stderrTail: '' }) };
  }
  return runAgent({ ...opts, bin: cmd.command, argv: cmd.args, verbatim: cmd.verbatim, env: agentEnv(agent) }, onEvent);
}

// ---------- MCP servers given to the agents on demand (see mcp.js) ----------

function refreshMcp() {
  try {
    mcpOwn = mcpStore.load(mcpOwnFile());
    mcpFound = mcp.discover({ env: process.env, own: mcpOwn.error ? null : mcpOwn });
    if (mcpOwn.error) mcpFound.errors.unshift(mcpOwn.error);
  } catch (e) {
    mcpFound = { servers: [], errors: [e.message], cliNames: {} };
  }
  mcpTools.clear();
}

// A server the agents can be given: hidden ones are left out.
const mcpServer = (id) => mcpFound.servers.find((s) => s.id === id && !s.hidden) || null;
const mcpAny = (id) => (typeof id === 'string' ? mcpFound.servers.find((s) => s.id === id) || null : null);

/** How to start a server's real command: { command, args, verbatim, env, cwd } or { error }. */
function serverLaunch(server) {
  if (server.transport !== 'stdio') {
    // A remote server: its headers, with the values taken from the environment.
    const h = require('./mcp-http').resolveHeaders(server, process.env);
    if (h.missing.length) return { error: t('mcp.missingVar', { name: server.name, vars: h.missing.join(', ') }) };
    return { url: server.url, headers: h.headers, transport: server.transport };
  }
  const r = path.isAbsolute(server.command)
    ? sec.resolveBinary([], { override: server.command })
    : sec.resolveBinary([server.command], { envPath: searchPath() });
  if (r.error) return { error: t('mcp.notFound', { name: server.name, command: server.command, error: r.error }) };
  const l = resolveLaunch(r.path, { envPath: searchPath() });
  if (l.error) return { error: t('mcp.notFound', { name: server.name, command: server.command, error: l.error }) };
  let cmd;
  try {
    cmd = buildCommand(l, server.args);
  } catch (e) {
    return { error: t('mcp.notFound', { name: server.name, command: server.command, error: e.message }) };
  }
  return { command: cmd.command, args: cmd.args, verbatim: cmd.verbatim, env: server.env, cwd: server.cwd };
}

// Active servers of a conversation that still exist (a CLI config may have changed).
const activeMcp = (conv) => mcp.sanitizeActive(conv.mcp).filter((id) => mcpServer(id));

/**
 * Servers of a request: those of the conversation, plus the ones named with "@" in
 * the message (they stay on for the rest of the conversation). Each runs behind
 * the proxy, which only shows the reading tools. Writes the files the CLI needs
 * (private, removed after the request).
 * Returns { args, used, unsupported, cleanup } or { error }.
 */
// ---------- approval of MCP tools that write ----------

const pendingApprovals = new Map(); // rid -> { tab, approval, decide }

function publicApprovals(tab) {
  return tab && tab.run && Array.isArray(tab.run.approvals) ? tab.run.approvals : [];
}

/**
 * A proxy asks whether a tool that writes may be called: the window shows the
 * request in the running turn; nothing goes through without a click on "Allow".
 * Declined after APPROVAL_TIMEOUT_MS, or when the request ends.
 */
function requestApproval(tab, req) {
  return new Promise((resolve) => {
    const run = tab.run;
    if (!run || !tabs.get(tab.id)) return resolve(false);
    const rid = require('crypto').randomBytes(8).toString('hex');
    const approval = {
      rid,
      server: String(req.server).slice(0, 64),
      tool: String(req.tool).slice(0, 120),
      description: req.description || '',
      args: approve.argSummary(req.arguments),
    };
    run.approvals = [...publicApprovals(tab), approval];
    const timer = setTimeout(() => decide(false, 'timeout'), approve.APPROVAL_TIMEOUT_MS);
    function decide(approved, how) {
      if (!pendingApprovals.has(rid)) return;
      clearTimeout(timer);
      pendingApprovals.delete(rid);
      run.approvals = publicApprovals(tab).filter((a) => a.rid !== rid);
      sec.appendAudit(P.audit, {
        ts: new Date().toISOString(),
        mcpApproval: { server: approval.server, tool: approval.tool, approved, how },
        conversation: tab.conv.id,
      });
      send({ id: run.id, tabId: tab.id, type: 'mcp-approved', rid, approved, how });
      pushTabs();
      resolve(approved);
    }
    pendingApprovals.set(rid, { tab, approval, decide });
    send({ id: run.id, tabId: tab.id, type: 'mcp-approve', approval });
    pushTabs();
    // Out of sight: the agent is waiting for the user.
    const inSight = !!win && win.isVisible() && !hideTimer && !blurTimer && !mini && tabs.activeId === tab.id;
    if (!inSight && notifier && cfg.notify !== 'never') {
      notifier({ conversationId: tab.conv.id, title: t('approve.notifyTitle', { server: approval.server }), body: t('approve.notifyBody', { tool: approval.tool }) });
    }
  });
}

function settleApprovals(tab) {
  for (const p of [...pendingApprovals.values()]) if (p.tab === tab) p.decide(false, 'ended');
}

// ask({ server, tool, description, arguments }) -> Promise<boolean>: the user's
// approval for a tool that writes (see mcp-approve.js).
function prepareMcp(agent, conv, prompt, ask) {
  const mentioned = mcp.findMentions(prompt, mcpFound.servers.filter((s) => !s.hidden));
  conv.mcp = mcp.sanitizeActive([...activeMcp(conv), ...mentioned]);
  const active = conv.mcp.map(mcpServer).filter(Boolean);
  const none = { args: [], used: [], unsupported: [], cleanup() {} };
  if (!mcp.supports(agent.id)) return { ...none, unsupported: active.map((s) => s.name) };
  if (!active.length && !cfg.mcpOnDemand) return none;
  const dir = path.join(mcpRunsDir(), `${process.pid}-${runSeq + 1}-${require('crypto').randomBytes(4).toString('hex')}`);
  let approvals = null; // private socket the proxies ask through, before a tool that writes
  let sock = null;
  const cleanup = () => {
    if (approvals) approvals.close();
    if (sock) sock.cleanup();
    try {
      require('fs').rmSync(dir, { recursive: true, force: true });
    } catch { /* already gone */ }
  };
  try {
    sec.ensurePrivateDir(mcpRunsDir());
    sec.ensurePrivateDir(dir);
    const entries = [];
    const tokens = {}; // token -> server name: the server asking is known from its token
    if (active.length && ask && cfg.mcpWrites !== 'off') sock = approve.socketPath(dir);
    for (const s of active) {
      const l = serverLaunch(s);
      if (l.error) {
        cleanup();
        return { error: l.error };
      }
      const spec = path.join(dir, `${s.id}.json`);
      let approveSpec;
      if (sock) {
        const token = approve.newToken();
        tokens[token] = s.name;
        approveSpec = { socket: sock.path, token };
      }
      // The server's environment or headers (keys, often) stay in this private file, out of any command line.
      sec.writePrivate(spec, JSON.stringify({ name: s.name, ...l, approve: approveSpec }));
      entries.push({ id: s.id, command: process.execPath, args: [MCP_PROXY, spec], env: { ELECTRON_RUN_AS_NODE: '1' } });
    }
    const r = mcp.cliArgs(agent.id, entries, {
      cliNames: mcpFound.cliNames,
      onDemand: cfg.mcpOnDemand,
      files: { claude: path.join(dir, 'claude-mcp.json'), copilot: path.join(dir, 'copilot-mcp.json') },
    });
    for (const [file, text] of Object.entries(r.files)) sec.writePrivate(file, text);
    if (sock) approvals = approve.createApprovalServer({ socket: sock.path, servers: tokens, ask, onError: (e) => console.error('MCP approvals:', e.message) });
    return { args: r.args, used: active.map((s) => s.id), unsupported: [], cleanup };
  } catch (e) {
    cleanup();
    return { error: t('mcp.prepareFailed', { error: e.message }) };
  }
}

// Files left by requests of an Aska that stopped mid-run.
function cleanMcpRuns() {
  try {
    require('fs').rmSync(mcpRunsDir(), { recursive: true, force: true });
  } catch { /* nothing to clean */ }
}

function publicMcp(conv) {
  return {
    servers: mcpFound.servers.map(mcp.publicServer),
    active: activeMcp(conv),
    onDemand: cfg.mcpOnDemand,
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
  trust = new sec.TrustStore(P.trust);
  refreshMcp();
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
      running: !!t.run,
      waiting: publicApprovals(t).length > 0, // a tool waits for the user's approval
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
    model: t.model || null,
    mode: t.mode,
    prompt: t.prompt,
    answer: t.answer,
    status: t.status,
    notice: t.notice || null,
    durationMs: t.durationMs || 0,
    sources: Number.isInteger(t.sources) ? t.sources : 0,
    attached: Array.isArray(t.attached) ? t.attached : [],
    mcp: Array.isArray(t.mcp) ? t.mcp : [],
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
    mcp: mcp.supports(a.id),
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
    cwd: tilde(cwd),
    cwdIsScratch: cwd === P.workspace,
    shortcut: shortcutOk ? cfg.shortcut : null,
    warnings,
    history: cfg.savePrompts ? sec.readRecentPrompts(P.audit) : [],
    running: !!tabs.active().run,
    // Running request of the active tab: the interface reattaches to it to follow the answer.
    run: tabs.active().run ? { id: tabs.active().run.id, approvals: publicApprovals(tabs.active()) } : null,
    conversation: { id: tabs.active().conv.id, title: tabs.active().conv.title, turns: tabs.active().conv.turns.map(publicTurn), sources: publicSources(tabs.active().conv) },
    tabs: publicTabs(),
    historyEnabled: cfg.savePrompts,
    pinned,
    unread,
    mcp: publicMcp(tabs.active().conv),
  };
}

/** Agent that needs a model (Ollama) with none chosen: the first one installed. */
function defaultModel(agent) {
  const known = agent.requiresModel && discovered[agent.id] && discovered[agent.id].models[0];
  return known ? known.id : null;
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
    if (pinned || mini || dialogOpen || dragging || win.webContents.isDevToolsOpened() || !win.isVisible()) return;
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
  syncCwd();
  saveState();
  pushTabs();
  return { ok: true };
}

function toggleWindow() {
  if (win && win.isVisible() && win.isFocused() && !mini) hideWindow();
  else showWindow();
}

// ---------- system tray icon ----------

function refreshTray() {
  if (!tray) return;
  const runs = tabs ? tabs.running() : [];
  tray.update({ running: runs.length, agentLabels: runs.map((tab) => tab.run.label), visible: !!win && win.isVisible() });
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
  const v = validateSettings(patch, { agentIds: Object.keys(agents) });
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
  if (tabs.running().length >= MAX_RUNS) return { error: t('errors.tooManyRuns', { max: MAX_RUNS }) };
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

  const tabCwd = typeof conv.cwd === 'string' && !sec.checkWorkdir(conv.cwd, 'read').error ? conv.cwd : P.workspace;
  const dir = sec.checkWorkdir(tabCwd, mode, os.homedir(), [fsRealWorkspace()]);
  if (dir.error) return { error: dir.error };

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

  // Follow-up in a conversation: native resume if the CLI already has the whole
  // thread in its session (same agent, same folder), otherwise the context is fed back in.
  // Documents of the conversation: sent with the request, except when the resumed
  // session already has them as they are now.
  const docs = src.buildSourcesBlock(loaded, src.budgetFor(agent));
  const docsHash = src.blockHash(docs);
  const sess = conv.sessions[agent.id];
  // A session that was given documents since removed is not resumed: it would still use them.
  const canResume = agent.resumeFlag && sess && sess.cwd === dir.path && sess.upTo === conv.turns.length && !(sess.sources && !docs);
  const resume = canResume ? sess.id : null;
  const sendDocs = docs && !(resume && sess.sources === docsHash);
  const used = docs ? loaded.filter((l) => !l.error) : [];
  // The request as sent: the history unless the session is resumed, the documents unless it has them.
  const fullPrompt = (maxChars) => {
    const body = resume ? prompt : buildContextPrompt(conv.turns, prompt, maxChars);
    return sendDocs ? src.withSources(docs, body, { hasHistory: body !== prompt }) : body;
  };
  // A "/" command of the config may name a model for this request only (null: the CLI's default).
  let model = modelFor(agent) || defaultModel(agent);
  if (req.model !== undefined && canPickModel(agent)) {
    if (req.model !== null && !isModel(req.model)) return { error: t('errors.invalidModel') };
    model = req.model;
  }

  // The history fed back is cut down if the command would exceed the system's
  // limit (prompt passed as an argument: Copilot, Cursor).
  const env = agentEnv(agent);
  const excess = (i) => {
    let cmd;
    try {
      cmd = buildCommand(agent.launch, i.argv);
    } catch {
      return 0; // refused by cmd.exe: launchAgent reports it
    }
    return commandLineExcess(cmd.command, cmd.args, { verbatim: cmd.verbatim, env });
  };
  // MCP servers of the conversation (and the ones named with "@" in this message).
  const mcpRun = prepareMcp(agent, conv, prompt, (req) => requestApproval(tab, req));
  if (mcpRun.error) return { error: mcpRun.error };
  let inv;
  try {
    inv = fitInvocation(
      (maxChars) => buildInvocation(agent, mode, fullPrompt(maxChars), { model, resume, trusted: true, extra: mcpRun.args }),
      excess,
      HISTORY_CHARS
    );
  } catch (e) {
    mcpRun.cleanup();
    return { error: e.message };
  }

  const thread = conv;
  const turn = { agent: agent.id, label: agent.label, model, mode, prompt, answer: '', status: 'running', ts: new Date().toISOString() };
  if (used.length) turn.sources = used.length;
  if (mcpRun.used.length) turn.mcp = mcpRun.used;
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
  tab.run = { id, handle: handleRun, label: agent.label };
  pushTabs();

  handleRun.done.then((res) => {
    settleApprovals(tab); // anything still waiting is declined
    mcpRun.cleanup();
    tab.run = null;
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
    } else if (ok && mcpRun.unsupported.length) {
      turn.notice = { kind: 'warn', text: t('mcp.unsupported', { agent: agent.label, names: mcpRun.unsupported.join(', ') }) };
    }
    // The CLI session only "covers" the thread if this turn succeeded.
    if (ok && sessionId && agent.resumeFlag) thread.sessions[agent.id] = { id: sessionId, cwd: dir.path, upTo: thread.turns.length, sources: docsHash };
    else if (!ok) delete thread.sessions[agent.id];
    store.save(thread);
    sec.appendAudit(P.audit, {
      ts: startedAt,
      agent: agent.id,
      mode,
      cwd: dir.path,
      bin: agent.binPath,
      argv: inv.logArgv,
      conversation: thread.id,
      model: turn.model,
      mcp: mcpRun.used.length ? mcpRun.used : undefined,
      prompt: cfg.savePrompts ? prompt : undefined,
      // What was sent along with the request (documents of the conversation).
      sources: used.length ? (cfg.savePrompts ? used.map((l) => (l.source.kind === 'url' ? l.source.url : l.source.path)) : used.length) : undefined,
      result: res.reason,
      code: res.code ?? null,
      durationMs: res.durationMs,
    });
    // Answer arrived out of view (another tab, or hidden window): the tab flags it.
    const onScreen = !!win && win.isVisible() && !hideTimer && !blurTimer && !mini && tabs.activeId === tab.id;
    if (turn.status !== 'cancel' && !onScreen && tabs.get(tab.id)) tab.unread = true;
    saveState();
    send({
      id,
      tabId: tab.id,
      type: 'end',
      turn: publicTurn(turn),
      title: thread.title,
      tabs: publicTabs(),
    });
    // A window that is hiding (exit animation) counts as hidden.
    const seen = { visible: !!win && win.isVisible() && !hideTimer && !blurTimer, focused: !!win && win.isFocused(), mini, status: turn.status };
    if (shouldNotify(cfg.notify, seen)) {
      const content = notificationContent({
        agentLabel: agent.label,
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
  return { ok: true, id, mcp: publicMcp(conv), mcpUsed: mcpRun.used };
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
  handle('aska:mcp-approve', (req) => {
    if (!req || typeof req.rid !== 'string') return false;
    const p = pendingApprovals.get(req.rid);
    if (!p) return false;
    p.decide(req.approved === true, 'user');
    return true;
  });
  handle('aska:hide', () => hideWindow());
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
    return tabChanged(r.needsConfirm ? { needsConfirm: id } : r.error ? { error: r.error } : {});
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
    syncCwd();
    saveState();
    return publicList();
  });
  // ----- MCP servers of the active tab's conversation -----
  handle('aska:mcp-list', (req) => {
    if (req && req.refresh === true) refreshMcp();
    return { ...publicMcp(tabs.active().conv), errors: mcpFound.errors.slice(0, 5) };
  });
  handle('aska:mcp-set', (req) => {
    const conv = tabs.active().conv;
    const s = req && typeof req.id === 'string' ? mcpServer(req.id) : null;
    if (!s) return { ...publicState(), error: t('mcp.unknown', { name: String(req && req.id).slice(0, 60) }) };
    const rest = activeMcp(conv).filter((id) => id !== s.id);
    if (req.on === true && rest.length >= mcp.MAX_ACTIVE) return { ...publicState(), error: t('mcp.tooMany', { max: mcp.MAX_ACTIVE }) };
    conv.mcp = req.on === true ? [...rest, s.id] : rest;
    store.save(conv); // only once the conversation has a first message
    return publicState();
  });
  // Tools of a server, as the agent will see them: started once to ask it, then stopped.
  handle('aska:mcp-tools', async (id) => {
    const s = mcpAny(id);
    if (!s) return { error: t('mcp.unknown', { name: String(id).slice(0, 60) }) };
    if (mcpTools.has(s.id)) return mcpTools.get(s.id);
    const l = serverLaunch(s);
    if (l.error) return { error: l.error };
    const r = l.url
      ? await mcp.listTools(l)
      : await mcp.listTools({
        command: l.command,
        args: l.args,
        env: { ...sec.setEnvVar(sec.buildEnv(process.env, [], cfg.envPassthrough), 'PATH', searchPath()), ...l.env },
        cwd: l.cwd || fsRealWorkspace(),
        verbatim: l.verbatim,
      });
    const out = r.error ? { error: t('mcp.toolsFailed', { name: s.name, error: r.error }) } : { tools: mcp.publicTools(r.tools, { confirm: cfg.mcpWrites !== 'off' }) };
    if (!r.error) mcpTools.set(s.id, out);
    return out;
  });
  // ----- the MCP page: Aska's own servers, and the ones hidden from Aska -----
  const saveOwn = (data) => {
    mcpStore.save(mcpOwnFile(), data);
    refreshMcp();
  };
  // In every open conversation, a server renamed or gone.
  const renameActive = (from, to) => {
    for (const tab of tabs.list) {
      const conv = tab.conv;
      if (!Array.isArray(conv.mcp) || !conv.mcp.includes(from)) continue;
      conv.mcp = mcp.sanitizeActive(conv.mcp.map((x) => (x === from ? to : x)).filter(Boolean));
      store.save(conv);
    }
  };
  const mcpPage = (extra) => ({ ...publicState(), mcpErrors: mcpFound.errors.slice(0, 5), ...extra });
  handle('aska:mcp-detail', (id) => {
    const s = mcpAny(id);
    if (!s) return { error: t('mcp.unknown', { name: String(id).slice(0, 60) }) };
    const files = mcp.cliFiles({ env: process.env });
    const where = {
      aska: mcpOwnFile(),
      app: path.join(mcp.linkDir({ env: process.env }), `${(s.keys.find((k) => k.startsWith('app:')) || 'app:').slice(4)}.json`),
      ...files,
    };
    const ownName = s.cliName && s.cliName.aska;
    return {
      ...mcp.publicServer(s),
      command: s.command || '',
      args: s.args || [],
      cwd: s.cwd || '',
      envNames: Object.keys(s.env || {}),
      url: s.url || '',
      headerNames: [...Object.keys(s.headers || {}), ...Object.keys(s.envHeaders || {}), ...(s.bearerEnv ? ['Authorization'] : [])],
      files: s.from.map((f) => ({ from: f, file: where[f] || '' })),
      form: ownName !== undefined && mcpOwn.servers[ownName] ? mcpStore.toForm(ownName, mcpOwn.servers[ownName]) : null,
    };
  });
  const checkForm = (input) => {
    if (mcpOwn.error) return { errors: { _: mcpOwn.error } };
    // A name may not take the id of a server of a CLI or an app still shown.
    const taken = new Set(mcpFound.servers.filter((x) => !x.hidden && !x.from.includes('aska')).map((x) => x.id));
    return mcpStore.validate(input, mcpOwn, { taken });
  };
  handle('aska:mcp-save', (input) => {
    const v = checkForm(input);
    if (v.errors) return { errors: v.errors };
    const before = v.original !== null ? mcp.slug(v.original) : null;
    try {
      saveOwn(mcpStore.put(mcpOwn, v));
    } catch (e) {
      return { errors: { _: t('mcpForm.saveFailed', { error: e.message }) } };
    }
    const after = mcpFound.servers.find((x) => x.cliName && x.cliName.aska === v.name);
    if (before && after && before !== after.id) renameActive(before, after.id);
    return mcpPage({ ok: true, id: after ? after.id : mcp.slug(v.name) });
  });
  handle('aska:mcp-test', async (input) => {
    const v = checkForm(input);
    if (v.errors) return { errors: v.errors };
    const entry = mcp.normalizeEntry(v.name, v.raw, 'aska');
    const l = serverLaunch(entry);
    if (l.error) return { error: l.error };
    const r = l.url
      ? await mcp.listTools(l)
      : await mcp.listTools({
        command: l.command,
        args: l.args,
        env: { ...sec.setEnvVar(sec.buildEnv(process.env, [], cfg.envPassthrough), 'PATH', searchPath()), ...l.env },
        cwd: l.cwd || fsRealWorkspace(),
        verbatim: l.verbatim,
      });
    return r.error ? { error: t('mcp.toolsFailed', { name: entry.name, error: r.error }) } : { tools: mcp.publicTools(r.tools, { confirm: cfg.mcpWrites !== 'off' }) };
  });
  handle('aska:mcp-remove', (id) => {
    const s = mcpAny(id);
    const ownName = s && s.cliName && s.cliName.aska;
    if (!s || ownName === undefined) return mcpPage({ error: t('mcp.unknown', { name: String(id).slice(0, 60) }) });
    try {
      saveOwn(mcpStore.remove(mcpOwn, ownName));
    } catch (e) {
      return mcpPage({ error: t('mcpForm.saveFailed', { error: e.message }) });
    }
    if (!mcpServer(s.id)) renameActive(s.id, null);
    return mcpPage({ ok: true });
  });
  handle('aska:mcp-hide', (req) => {
    const s = mcpAny(req && req.id);
    if (!s) return mcpPage({ error: t('mcp.unknown', { name: String(req && req.id).slice(0, 60) }) });
    const keys = s.keys.filter((k) => !k.startsWith('aska:'));
    if (!keys.length) return mcpPage({ error: t('mcpForm.hideOwn') });
    try {
      saveOwn(mcpStore.setHidden(mcpOwn, keys, req.hidden === true));
    } catch (e) {
      return mcpPage({ error: t('mcpForm.saveFailed', { error: e.message }) });
    }
    if (req.hidden === true) renameActive(s.id, null);
    return mcpPage({ ok: true });
  });
  // A server of a CLI or an app, copied among Aska's to be changed (the original is hidden).
  handle('aska:mcp-copy', (id) => {
    const s = mcpAny(id);
    if (!s || s.from.includes('aska')) return mcpPage({ error: t('mcp.unknown', { name: String(id).slice(0, 60) }) });
    if (mcpOwn.error) return mcpPage({ error: mcpOwn.error });
    if (Object.keys(mcpOwn.servers).length >= mcpStore.MAX_OWN) return mcpPage({ error: t('mcpForm.tooMany', { max: mcpStore.MAX_OWN }) });
    let name = s.name;
    for (let n = 2; mcpStore.findName(mcpOwn, name) !== null; n++) name = `${s.name} ${n}`;
    try {
      let data = mcpStore.setHidden(mcpOwn, s.keys, true);
      data = mcpStore.put(data, { name, raw: mcpStore.copyEntry(s), original: null });
      saveOwn(data);
    } catch (e) {
      return mcpPage({ error: t('mcpForm.saveFailed', { error: e.message }) });
    }
    const after = mcpFound.servers.find((x) => x.cliName && x.cliName.aska === name);
    if (after && after.id !== s.id) renameActive(s.id, after.id);
    return mcpPage({ ok: true, id: after ? after.id : null });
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
      } else if (!win.isFocused() && !pinned && !mini) hideWindow();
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
    let p = raw.trim();
    if (p === '~' || p.startsWith('~/') || p.startsWith('~' + path.sep)) p = path.join(os.homedir(), p.slice(1));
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

// Replaces the running instance: a helper instance sends it "--quit"
// (understood even by old versions), then we relaunch in its place.
// "--replaced" prevents any loop if the old instance refuses to close.
function replaceRunningInstance() {
  const { spawn } = require('child_process');
  const root = app.getAppPath();
  const chromiumFlags = argv.filter((a) => a.startsWith('--') && !APP_FLAGS.includes(a));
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
    } else if (secondArgv.includes('--reload')) {
      loadEverything();
      registerShortcut();
      setupTray();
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

    cleanMcpRuns();
    loadEverything();
    registerIpc();
    // Agents that need a model (Ollama): list preloaded, to have a default one.
    for (const a of Object.values(agents)) if (a.requiresModel && a.binPath) listModels({ agentId: a.id }).catch(() => {});
    registerShortcut();
    createWindow();
    setupTray();
    win.webContents.once('did-finish-load', () => {
      if (wants('--selection')) askAboutSelection();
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
