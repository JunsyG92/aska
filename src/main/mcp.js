'use strict';
// MCP servers ("connectors") that a conversation can give its agent, loaded on
// demand: a conversation starts with none, and only the ones the user asks for
// (by "@name" in a message, "/mcp name", or the MCP menu) are passed to the CLI
// for that conversation. Independent of Electron.
//
// Where the servers come from:
// - Aska Link apps: each installed app drops a manifest (JSON) in a shared
//   folder (see linkDir), naming the command that starts its MCP server;
// - the servers already configured in the CLIs: Claude Code (~/.claude.json),
//   Codex (~/.codex/config.toml), Copilot (~/.copilot/mcp-config.json) and
//   Cursor (~/.cursor/mcp.json).
//
// Every server given to an agent runs behind Aska's proxy (mcp-proxy.js), which
// only shows the agent the tools that read: nothing can be written through a
// connector yet. A remote server (a URL) is reached by the proxy too (see
// mcp-http.js): the CLI sees a local server either way.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { readOwnedJson, readOwnedText } = require('./security');
const { isConfirmable } = require('./mcp-approve');

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_SERVERS = 100;
const MAX_ACTIVE = 20;

const isStr = (v) => typeof v === 'string' && !v.includes('\0');
const strArray = (v) => (Array.isArray(v) && v.every(isStr) ? v.slice(0, 200) : null);
function strMap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && isStr(x)) out[k] = x;
  return out;
}

/** Server name as an id usable everywhere (tool names "mcp__<id>__…", TOML keys): "My Notes" -> "my-notes". */
function headerMap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v)) if (/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(k) && isStr(x) && !/[\r\n]/.test(x)) out[k] = x;
  return out;
}

function slug(name) {
  const s = String(name).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 48);
  return ID_RE.test(s) ? s : null;
}

/** Folder of the Aska Link manifests (one JSON file per installed app). */
function linkDir({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const abs = (v, fallback) => (v && path.isAbsolute(v) ? v : fallback);
  if (platform === 'win32') return path.join(abs(env.LOCALAPPDATA, path.join(home, 'AppData', 'Local')), 'aska-link', 'apps');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'aska-link', 'apps');
  return path.join(abs(env.XDG_DATA_HOME, path.join(home, '.local', 'share')), 'aska-link', 'apps');
}

/**
 * One server entry of a CLI config ({ command, args, env } or { url, headers }),
 * normalized; null if unusable. The env values (often keys) never leave the
 * main process.
 */
function normalizeEntry(name, raw, from) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = slug(name);
  if (!id) return null;
  // keys: "<where>:<name as written there>", to hide a server (see discover).
  const base = { id, name: String(name).slice(0, 64), from: [from], description: isStr(raw.description) ? raw.description.trim().slice(0, 200) : '', keys: [`${from}:${name}`] };
  if (isStr(raw.command) && raw.command.trim()) {
    return { ...base, transport: 'stdio', command: raw.command.trim(), args: strArray(raw.args) || [], env: strMap(raw.env), cwd: isStr(raw.cwd) ? raw.cwd : null };
  }
  const url = raw.url || raw.serverUrl || raw.httpUrl;
  if (!isStr(url) || !/^https?:\/\//i.test(url)) return null;
  try {
    new URL(url);
  } catch {
    return null;
  }
  // "sse": the former HTTP+SSE transport; "http"/"streamable-http": the current one;
  // not given: tried with the current one, then the former.
  const type = isStr(raw.type) ? raw.type.toLowerCase() : '';
  const transport = type === 'sse' ? 'sse' : type === 'http' || type === 'streamable-http' || raw.httpUrl ? 'http' : 'auto';
  // Headers: "headers" (Claude Code, Copilot, Cursor), "http_headers", "env_http_headers"
  // and "bearer_token_env_var" (Codex). Their values (often keys) stay in the main process.
  const headers = { ...headerMap(raw.headers), ...headerMap(raw.http_headers) };
  const envHeaders = {};
  for (const [k, v] of Object.entries(headerMap(raw.env_http_headers))) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) envHeaders[k] = v;
  const bearerEnv = isStr(raw.bearer_token_env_var) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.bearer_token_env_var) ? raw.bearer_token_env_var : null;
  return { ...base, transport, url, headers, envHeaders, bearerEnv };
}

function fromMap(map, from) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map).map(([name, raw]) => normalizeEntry(name, raw, from)).filter(Boolean);
}

// ---------- TOML (the subset Codex uses for [mcp_servers.*]) ----------

/** Reads a TOML value at the start of `s`: string, number, boolean, array or inline table. Returns [value, rest]. */
function tomlValue(s) {
  s = s.trimStart();
  if (s.startsWith('"""') || s.startsWith("'''")) {
    const q = s.slice(0, 3);
    const end = s.indexOf(q, 3);
    if (end < 0) throw new Error('unterminated string');
    return [s.slice(3, end).replace(/^\n/, ''), s.slice(end + 3)];
  }
  if (s[0] === '"') {
    let i = 1;
    let out = '';
    for (; i < s.length && s[i] !== '"'; i++) {
      if (s[i] !== '\\') {
        out += s[i];
        continue;
      }
      const c = s[++i];
      const esc = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\' };
      if (c === 'u' || c === 'U') {
        const n = c === 'u' ? 4 : 8;
        out += String.fromCodePoint(parseInt(s.slice(i + 1, i + 1 + n), 16));
        i += n;
      } else if (Object.hasOwn(esc, c)) out += esc[c];
      else throw new Error('bad escape');
    }
    if (s[i] !== '"') throw new Error('unterminated string');
    return [out, s.slice(i + 1)];
  }
  if (s[0] === "'") {
    const end = s.indexOf("'", 1);
    if (end < 0) throw new Error('unterminated string');
    return [s.slice(1, end), s.slice(end + 1)];
  }
  if (s[0] === '[') {
    const arr = [];
    let rest = s.slice(1);
    for (;;) {
      rest = rest.replace(/^(\s|#[^\n]*)+/, '');
      if (rest[0] === ']') return [arr, rest.slice(1)];
      const [v, r] = tomlValue(rest);
      arr.push(v);
      rest = r.replace(/^(\s|#[^\n]*)+/, '');
      if (rest[0] === ',') rest = rest.slice(1);
      else if (rest[0] !== ']') throw new Error('bad array');
    }
  }
  if (s[0] === '{') {
    const obj = {};
    let rest = s.slice(1).trimStart();
    if (rest[0] === '}') return [obj, rest.slice(1)];
    for (;;) {
      const [key, r1] = tomlKey(rest);
      const r2 = r1.trimStart();
      if (r2[0] !== '=') throw new Error('bad inline table');
      const [v, r3] = tomlValue(r2.slice(1));
      setPath(obj, key, v);
      rest = r3.trimStart();
      if (rest[0] === ',') rest = rest.slice(1).trimStart();
      else if (rest[0] === '}') return [obj, rest.slice(1)];
      else throw new Error('bad inline table');
    }
  }
  const m = /^(true|false|[+-]?[0-9][0-9_.eE+-]*)/.exec(s);
  if (!m) throw new Error('bad value');
  const v = m[1] === 'true' ? true : m[1] === 'false' ? false : Number(m[1].replace(/_/g, ''));
  return [v, s.slice(m[1].length)];
}

/** Dotted key ("mcp_servers.x", 'a."b c"') at the start of `s`. Returns [parts, rest]. */
function tomlKey(s) {
  const parts = [];
  let rest = s.trimStart();
  for (;;) {
    let m;
    if (rest[0] === '"' || rest[0] === "'") {
      const [v, r] = tomlValue(rest);
      parts.push(v);
      rest = r;
    } else if ((m = /^[A-Za-z0-9_-]+/.exec(rest))) {
      parts.push(m[0]);
      rest = rest.slice(m[0].length);
    } else throw new Error('bad key');
    rest = rest.trimStart();
    if (rest[0] !== '.') return [parts, rest];
    rest = rest.slice(1).trimStart();
  }
}

function setPath(obj, parts, value) {
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (!o[p] || typeof o[p] !== 'object' || Array.isArray(o[p])) o[p] = {};
    o = o[p];
  }
  o[parts[parts.length - 1]] = value;
}

/** Parses a TOML document (no arrays of tables, no dates: not used for MCP servers). */
function parseToml(text) {
  const root = {};
  let table = root;
  let rest = String(text).replace(/\r\n?/g, '\n');
  while (rest.length) {
    rest = rest.replace(/^(\s|#[^\n]*)+/, '');
    if (!rest.length) break;
    if (rest.startsWith('[[')) {
      // Array of tables: skipped up to the next table header.
      const next = rest.search(/\n\s*\[/);
      rest = next < 0 ? '' : rest.slice(next + 1);
      table = {};
      continue;
    }
    if (rest[0] === '[') {
      const [key, r] = tomlKey(rest.slice(1));
      if (r[0] !== ']') throw new Error('bad table header');
      table = root;
      for (const p of key) {
        if (!table[p] || typeof table[p] !== 'object' || Array.isArray(table[p])) table[p] = {};
        table = table[p];
      }
      rest = r.slice(1);
      continue;
    }
    const [key, r1] = tomlKey(rest);
    const r2 = r1.trimStart();
    if (r2[0] !== '=') throw new Error('bad key/value');
    const [v, r3] = tomlValue(r2.slice(1));
    setPath(table, key, v);
    rest = r3.replace(/^[ \t]*(#[^\n]*)?/, '');
  }
  return root;
}

// ---------- discovery ----------

/** Config files read, per CLI. */
function cliFiles({ env = process.env, home = os.homedir() } = {}) {
  const abs = (v, fallback) => (v && path.isAbsolute(v) ? v : fallback);
  return {
    claude: path.join(abs(env.CLAUDE_CONFIG_DIR, home), '.claude.json'),
    codex: path.join(abs(env.CODEX_HOME, path.join(home, '.codex')), 'config.toml'),
    copilot: path.join(abs(env.COPILOT_HOME, path.join(home, '.copilot')), 'mcp-config.json'),
    cursor: path.join(home, '.cursor', 'mcp.json'),
  };
}

/** Reads and parses a TOML file (same ownership checks as the JSON files): { data } | { missing } | { error }. */
function readOwnedToml(file, readText) {
  const r = readText(file);
  if (r.text === undefined) return r;
  try {
    return { data: parseToml(r.text) };
  } catch (e) {
    return { error: `${file}: ${e.message}` };
  }
}

/**
 * All the servers found on the machine, apps first, then each CLI's.
 * A server configured in several CLIs (same name and same command) is listed once,
 * with every CLI in `from`; two different servers under one name get distinct ids.
 * Returns { servers, errors, cliNames: { codex: ['name', …], … } } (cliNames: the
 * names as written in each CLI's config, to turn them off for a request).
 */
function discover({ env = process.env, home = os.homedir(), platform = process.platform, readJson = readOwnedJson, readText = readOwnedText, listDir = (d) => fs.readdirSync(d), own = null } = {}) {
  const errors = [];
  const found = [];
  const cliNames = { claude: [], codex: [], copilot: [], cursor: [] };

  // Aska's own servers (added from its MCP page, see mcp-store.js), first.
  if (own && own.servers) for (const s of fromMap(own.servers, 'aska')) found.push({ ...s, kind: 'aska' });

  // Aska Link apps.
  const dir = linkDir({ env, home, platform });
  let names = [];
  try {
    names = listDir(dir).filter((n) => n.endsWith('.json')).sort().slice(0, MAX_SERVERS);
  } catch { /* no app installed */ }
  for (const n of names) {
    const r = readJson(path.join(dir, n));
    if (r.error) {
      errors.push(r.error);
      continue;
    }
    const m = r.data;
    if (!m || typeof m !== 'object') continue;
    const entry = normalizeEntry(isStr(m.id) ? m.id : n.slice(0, -5), m.mcp, 'app');
    if (!entry) {
      errors.push(`${path.join(dir, n)}: no "mcp" command`);
      continue;
    }
    if (isStr(m.name) && m.name.trim()) entry.name = m.name.trim().slice(0, 64);
    if (isStr(m.description)) entry.description = m.description.trim().slice(0, 200);
    entry.kind = 'app';
    found.push(entry);
  }

  const files = cliFiles({ env, home });
  const json = (from) => {
    const r = readJson(files[from]);
    if (r.error) errors.push(r.error);
    return r.data && typeof r.data === 'object' ? r.data : null;
  };
  const claude = json('claude');
  if (claude) {
    const list = fromMap(claude.mcpServers, 'claude');
    cliNames.claude = Object.keys(claude.mcpServers || {});
    found.push(...list);
  }
  const codexRaw = readOwnedToml(files.codex, readText);
  if (codexRaw.error) errors.push(codexRaw.error);
  if (codexRaw.data) {
    const map = codexRaw.data.mcp_servers;
    found.push(...fromMap(map, 'codex'));
    cliNames.codex = map && typeof map === 'object' ? Object.keys(map) : [];
  }
  for (const from of ['copilot', 'cursor']) {
    const d = json(from);
    if (!d) continue;
    found.push(...fromMap(d.mcpServers, from));
    cliNames[from] = d.mcpServers && typeof d.mcpServers === 'object' ? Object.keys(d.mcpServers) : [];
  }

  // Merge: same id and same command = one server known to several CLIs.
  const sig = (s) => JSON.stringify([s.transport, s.command || s.url, s.args || []]);
  const byId = new Map();
  for (const s of found) {
    s.kind = s.kind || 'cli';
    const same = byId.get(s.id);
    if (same && sig(same) === sig(s)) {
      for (const f of s.from) if (!same.from.includes(f)) same.from.push(f);
      same.keys.push(...s.keys);
      same.cliName = same.cliName || {};
      same.cliName[s.from[0]] = s.name;
      continue;
    }
    if (same) {
      const alt = slug(`${s.id}-${s.from[0]}`);
      if (!alt || byId.has(alt)) continue;
      s.id = alt;
    }
    s.cliName = { [s.from[0]]: s.name };
    byId.set(s.id, s);
    if (byId.size >= MAX_SERVERS) break;
  }
  // Hidden from Aska: every place it comes from was hidden on the MCP page.
  const hidden = new Set(own && Array.isArray(own.hidden) ? own.hidden : []);
  for (const s of byId.values()) s.hidden = s.keys.every((k) => hidden.has(k));
  return { servers: [...byId.values()], errors, cliNames };
}

/** What the UI may know about a server: no command line, no environment. */
function publicServer(s) {
  return {
    id: s.id,
    name: s.name,
    description: s.description || '',
    kind: s.kind,
    from: s.from,
    transport: s.transport,
    host: s.url ? new URL(s.url).host : null,
    usable: true,
    hidden: s.hidden === true,
    editable: s.from.includes('aska'),
  };
}

// ---------- "@name" in a message ----------

/** Ids of the known servers named with "@" in a message ("@hark", "@Notion,"), in order, once each. */
function findMentions(text, servers) {
  const ids = new Map(servers.map((s) => [s.id, s.id]));
  for (const s of servers) {
    const n = slug(s.name);
    if (n && !ids.has(n)) ids.set(n, s.id);
  }
  const out = [];
  for (const m of String(text).matchAll(/(?:^|[\s(["'])@([A-Za-z0-9][\w.-]*)/g)) {
    const key = slug(m[1].replace(/[.-]+$/, ''));
    const id = key && ids.get(key);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Active servers of a conversation, as saved: known ids only, at most MAX_ACTIVE. */
function sanitizeActive(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((x) => typeof x === 'string' && ID_RE.test(x)))].slice(0, MAX_ACTIVE);
}

// ---------- read-only tools ----------

const READ_WORDS = new Set([
  'get', 'list', 'search', 'find', 'read', 'fetch', 'query', 'describe', 'show', 'view', 'lookup', 'count',
  'check', 'status', 'inspect', 'resolve', 'explain', 'summarize', 'browse', 'retrieve', 'preview', 'whoami',
  'stats', 'info', 'diff', 'compare', 'estimate', 'validate', 'docs', 'recent', 'filter', 'aggregate',
]);
const WRITE_WORDS = new Set([
  'create', 'update', 'delete', 'remove', 'set', 'add', 'write', 'send', 'post', 'put', 'patch', 'move', 'rename',
  'archive', 'unarchive', 'publish', 'unpublish', 'deploy', 'run', 'exec', 'execute', 'start', 'stop', 'cancel',
  'kill', 'upload', 'import', 'merge', 'apply', 'push', 'install', 'uninstall', 'generate', 'edit', 'insert',
  'replace', 'reset', 'restore', 'assign', 'attach', 'detach', 'enable', 'disable', 'approve', 'reject', 'pause',
  'resume', 'buy', 'pay', 'purchase', 'transfer', 'invite', 'revoke', 'grant', 'drop', 'truncate', 'save',
  'commit', 'close', 'open', 'reply', 'comment', 'react', 'schedule', 'trigger', 'fire', 'rollback', 'promote',
  'download', 'export', 'clone', 'fork', 'duplicate', 'copy', 'sync', 'clear', 'purge', 'tag', 'untag', 'mark',
  'complete', 'submit', 'subscribe', 'unsubscribe', 'login', 'logout', 'connect', 'disconnect', 'register', 'track',
]);

/** Words of a tool name: "notion-search", "getPage", "clickup_get_task" -> ["notion", "search"], … */
const words = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Does a tool only read? Its annotations decide when it has them
 * (readOnlyHint: true; readOnlyHint: false or destructiveHint: true); otherwise
 * its name: a reading verb and no writing one. Returns { read, guessed }.
 */
function classifyTool(tool) {
  const a = tool && tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
  if (a.readOnlyHint === true && a.destructiveHint !== true) return { read: true, guessed: false };
  if (a.readOnlyHint === false || a.destructiveHint === true) return { read: false, guessed: false };
  const w = words(tool && tool.name);
  const read = w.some((x) => READ_WORDS.has(x)) && !w.some((x) => WRITE_WORDS.has(x));
  return { read, guessed: true };
}

// ---------- passing the servers to a CLI ----------

// How each CLI is given the servers of one request. Cursor reads only its own
// files (no per-request option), Ollama and custom agents have no tools.
const SUPPORT = { claude: true, codex: true, copilot: true };
const supports = (agentId) => SUPPORT[agentId] === true;

const tomlString = (s) => JSON.stringify(String(s)); // a JSON string is a valid TOML basic string
const bareKey = (k) => /^[A-Za-z0-9_-]+$/.test(k);

/**
 * Arguments (and config file contents) giving a CLI exactly the servers of a request.
 * entries: [{ id, command, args, env }]: the command that starts each server
 *   (Aska's proxy in front of the real one).
 * cliNames: names of the servers each CLI already knows (from discover()).
 * onDemand: the CLI's own servers are left out unless chosen.
 * files: { claude, copilot }: where the config files will be written.
 * Returns { args, files: { path: text } } or null if the CLI cannot be given servers.
 */
function cliArgs(agentId, entries, { cliNames = {}, onDemand = true, files = {} } = {}) {
  const chosen = new Set(entries.map((e) => e.id));
  if (agentId === 'claude') {
    if (!entries.length && !onDemand) return { args: [], files: {} };
    const mcpServers = Object.fromEntries(entries.map((e) => [e.id, { type: 'stdio', command: e.command, args: e.args, env: e.env }]));
    const args = ['--mcp-config', files.claude];
    if (onDemand) args.push('--strict-mcp-config');
    // Headless, a tool that is not allowed is refused: the proxy already keeps only the reading ones.
    if (entries.length) args.push('--allowedTools', entries.map((e) => `mcp__${e.id}`).join(','));
    return { args, files: { [files.claude]: JSON.stringify({ mcpServers }, null, 2) } };
  }
  if (agentId === 'codex') {
    const args = [];
    for (const e of entries) {
      const k = `mcp_servers.${e.id}`;
      const env = Object.entries(e.env).map(([n, v]) => `${n} = ${tomlString(v)}`).join(', ');
      args.push(
        '-c', `${k}.command=${tomlString(e.command)}`,
        '-c', `${k}.args=[${e.args.map(tomlString).join(', ')}]`,
        '-c', `${k}.env={ ${env} }`,
        '-c', `${k}.enabled=true`,
        // A tool that writes waits for the user's approval in Aska (up to 5 min): Codex's
        // default (60 s) would give up first.
        '-c', `${k}.tool_timeout_sec=330`
      );
    }
    if (onDemand) {
      for (const name of cliNames.codex || []) {
        if (!chosen.has(name) && bareKey(name)) args.push('-c', `mcp_servers.${name}.enabled=false`);
      }
    }
    return { args, files: {} };
  }
  if (agentId === 'copilot') {
    const args = [];
    const out = {};
    if (entries.length) {
      const mcpServers = Object.fromEntries(entries.map((e) => [e.id, { type: 'local', command: e.command, args: e.args, env: e.env, tools: ['*'] }]));
      out[files.copilot] = JSON.stringify({ mcpServers }, null, 2);
      args.push('--additional-mcp-config', `@${files.copilot}`);
      for (const e of entries) args.push('--allow-tool', e.id);
    }
    if (onDemand) {
      for (const name of cliNames.copilot || []) if (!chosen.has(name)) args.push('--disable-mcp-server', name);
    }
    return { args, files: out };
  }
  return null;
}

// ---------- talking to a server (tool list) ----------

/**
 * A channel to a local server (stdio): { send(msg), close() }, messages to onMessage,
 * end to onClose(reason).
 */
function stdioChannel(launch, { spawnFn, onMessage, onClose }) {
  const child = spawnFn(launch.command, launch.args, {
    cwd: launch.cwd || os.homedir(),
    env: launch.env,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: launch.verbatim === true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let errTail = '';
  const tail = () => (errTail ? ': ' + errTail.trim().slice(-300) : '');
  child.on('error', (e) => onClose(e.message));
  child.on('close', (code) => onClose(`exited (${code})${tail()}`));
  child.stdin.on('error', () => {});
  child.stderr.on('data', (d) => (errTail = (errTail + d).slice(-2000)));
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch { /* not JSON */ }
    }
  });
  return {
    send: (msg) => child.stdin.write(JSON.stringify(msg) + '\n'),
    close() {
      try { child.stdin.end(); } catch { /* closed */ }
      try { child.kill(); } catch { /* exited */ }
    },
    tail,
  };
}

/**
 * Minimal MCP client: initialize, then the list of tools (every page).
 * launch: { command, args, env, cwd, verbatim } for a local server, or
 * { url, headers, transport } for a remote one (see mcp-http.js).
 * Returns { tools, server } or { error }.
 */
function listTools(launch, { timeoutMs = 30000, spawnFn = spawn, fetchFn } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let seq = 0;
    const waiting = new Map();
    const tools = [];
    let server = null;
    let channel = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (channel) Promise.resolve(channel.close()).catch(() => {});
      resolve(res);
    };
    const timer = setTimeout(() => finish({ error: `timeout (${Math.round(timeoutMs / 1000)} s)${channel && channel.tail ? channel.tail() : ''}` }), timeoutMs);
    const onMessage = (msg) => {
      if (msg && msg.id !== undefined && waiting.has(msg.id) && (msg.result !== undefined || msg.error !== undefined)) {
        const res = waiting.get(msg.id);
        waiting.delete(msg.id);
        res(msg);
      }
    };
    const onClose = (reason) => finish({ error: String(reason || 'closed') });
    try {
      channel = launch.url
        ? require('./mcp-http').connect({ url: launch.url, headers: launch.headers, transport: launch.transport, onMessage, onClose, ...(fetchFn ? { fetchFn } : {}) })
        : stdioChannel(launch, { spawnFn, onMessage, onClose });
    } catch (e) {
      finish({ error: e.message });
      return;
    }
    const send = (msg) => channel.send({ jsonrpc: '2.0', ...msg });
    const request = (method, params) =>
      new Promise((res) => {
        const id = ++seq;
        waiting.set(id, res);
        send({ id, method, params });
      });
    (async () => {
      const init = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'aska', version: '1' },
      });
      if (init.error) return finish({ error: String(init.error.message || 'initialize failed') });
      const info = init.result && init.result.serverInfo;
      if (info && typeof info === 'object') server = { name: String(info.name || ''), version: String(info.version || '') };
      await send({ method: 'notifications/initialized' });
      let cursor;
      for (let page = 0; page < 20; page++) {
        const r = await request('tools/list', cursor ? { cursor } : {});
        if (r.error) return finish({ error: String(r.error.message || 'tools/list failed') });
        const list = r.result && Array.isArray(r.result.tools) ? r.result.tools : [];
        for (const tl of list) if (tl && typeof tl.name === 'string') tools.push(tl);
        cursor = r.result && typeof r.result.nextCursor === 'string' ? r.result.nextCursor : null;
        if (!cursor) break;
      }
      finish({ tools, server });
    })().catch((e) => finish({ error: e.message }));
  });
}

/**
 * Tool list for the UI: name, short description, whether the agent gets it (read),
 * and whether it gets it call by call with the user's approval (confirm).
 */
function publicTools(tools, { confirm = true } = {}) {
  return tools.slice(0, 500).map((tl) => {
    const c = classifyTool(tl);
    const desc = typeof tl.description === 'string' ? tl.description.replace(/\s+/g, ' ').trim() : '';
    return {
      name: String(tl.name).slice(0, 120),
      description: desc.length > 160 ? desc.slice(0, 159) + '…' : desc,
      read: c.read,
      guessed: c.guessed,
      confirm: !c.read && confirm && isConfirmable(tl),
    };
  });
}

module.exports = {
  ID_RE,
  MAX_ACTIVE,
  slug,
  linkDir,
  cliFiles,
  normalizeEntry,
  parseToml,
  discover,
  publicServer,
  findMentions,
  sanitizeActive,
  classifyTool,
  supports,
  cliArgs,
  listTools,
  publicTools,
};
