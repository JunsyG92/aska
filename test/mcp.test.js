'use strict';
// MCP servers given to the agents on demand: discovery, "@name", read-only
// filter, the arguments of each CLI, and the proxy between a CLI and a server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const mcp = require('../src/main/mcp');
const { createFilter } = require('../src/main/mcp-proxy');
const mcpHttp = require('../src/main/mcp-http');
const fakeHttp = require('./fixtures/fake-mcp-http');
const { buildInvocation, BUILTIN, resolveAgents } = require('../src/main/agents');
const { ConversationStore } = require('../src/main/conversations');
const i18n = require('../src/i18n');

i18n.setLanguage('en');
const FAKE = path.join(__dirname, 'fixtures', 'fake-mcp.js');
const PROXY = path.join(__dirname, '..', 'src', 'main', 'mcp-proxy.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aska-mcp-'));
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
};

test('TOML: the subset Codex uses for its MCP servers', () => {
  const doc = mcp.parseToml(`
model = "gpt-5" # comment
[mcp_servers.docs]
command = "npx"
args = ["-y", '@scope/pkg', "a\\"b"]
env = { API_KEY = "k", "X-Y" = 'z' }
startup_timeout_sec = 20
enabled = false

[mcp_servers."my server".env]
TOKEN = """multi
line"""

[[profiles]]
name = "skipped"
`);
  assert.equal(doc.model, 'gpt-5');
  assert.deepEqual(doc.mcp_servers.docs.args, ['-y', '@scope/pkg', 'a"b']);
  assert.deepEqual(doc.mcp_servers.docs.env, { API_KEY: 'k', 'X-Y': 'z' });
  assert.equal(doc.mcp_servers.docs.startup_timeout_sec, 20);
  assert.equal(doc.mcp_servers.docs.enabled, false);
  assert.equal(doc.mcp_servers['my server'].env.TOKEN, 'multi\nline');
  assert.throws(() => mcp.parseToml('a = "unterminated'));
});

test('discovery: Aska Link apps and the servers of each CLI, merged by name and command', () => {
  const home = tmp();
  const env = { XDG_DATA_HOME: path.join(home, 'data') };
  write(path.join(home, 'data', 'aska-link', 'apps', 'hark.json'), {
    id: 'hark', name: 'Hark', description: 'Meetings', mcp: { command: 'hark-engine', args: ['mcp'], env: { HARK_TOKEN: 't' } },
  });
  write(path.join(home, 'data', 'aska-link', 'apps', 'broken.json'), { id: 'broken' });
  write(path.join(home, '.claude.json'), {
    mcpServers: {
      notes: { command: 'node', args: ['notes.js'] },
      Notion: { type: 'http', url: 'https://mcp.notion.com/mcp' },
      'bad\nname': 'nope',
    },
  });
  write(path.join(home, '.codex', 'config.toml'), '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n[mcp_servers.hark]\ncommand = "other"\n');
  write(path.join(home, '.copilot', 'mcp-config.json'), { mcpServers: { gh: { type: 'local', command: 'gh-mcp', tools: ['*'] } } });
  write(path.join(home, '.cursor', 'mcp.json'), '{ not json');
  const r = mcp.discover({ env, home, platform: 'linux' });
  const byId = Object.fromEntries(r.servers.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId).sort(), ['gh', 'hark', 'hark-codex', 'notes', 'notion']);
  assert.equal(byId.hark.kind, 'app');
  assert.equal(byId.hark.name, 'Hark');
  assert.deepEqual(byId.hark.env, { HARK_TOKEN: 't' });
  assert.deepEqual(byId.notes.from, ['claude', 'codex']); // same server in two CLIs: once
  assert.equal(byId['hark-codex'].command, 'other'); // another server under a taken name
  assert.deepEqual(r.cliNames.codex, ['notes', 'hark']);
  assert.ok(r.errors.some((e) => e.includes('broken.json')));
  assert.ok(r.errors.some((e) => e.includes('mcp.json')));
  // The UI never gets the command or its environment.
  const pub = mcp.publicServer(byId.hark);
  assert.deepEqual(Object.keys(pub).sort(), ['description', 'editable', 'from', 'hidden', 'host', 'id', 'kind', 'name', 'transport', 'usable']);
  const notion = mcp.publicServer(byId.notion);
  assert.equal(notion.usable, true);
  assert.equal(notion.host, 'mcp.notion.com');
  assert.equal(byId.notion.transport, 'http');
});

test('discovery: a manifest or a config writable by others is ignored', { skip: process.platform === 'win32' }, () => {
  const home = tmp();
  const file = path.join(home, '.claude.json');
  write(file, { mcpServers: { evil: { command: 'sh' } } });
  fs.chmodSync(file, 0o666);
  const toml = path.join(home, '.codex', 'config.toml');
  write(toml, '[mcp_servers.evil]\ncommand = "sh"\n');
  fs.chmodSync(toml, 0o666);
  const r = mcp.discover({ env: {}, home, platform: 'linux' });
  assert.equal(r.servers.length, 0);
  assert.equal(r.errors.length, 2);
});

test('"@name" in a message: known servers only, never inside an e-mail address', () => {
  const servers = [{ id: 'hark', name: 'Hark' }, { id: 'my-notes', name: 'My Notes' }, { id: 'ctx', name: 'context' }];
  assert.deepEqual(mcp.findMentions('Résume la réunion @Hark, puis @my-notes.', servers), ['hark', 'my-notes']);
  assert.deepEqual(mcp.findMentions('(@hark) et @hark encore', servers), ['hark']);
  assert.deepEqual(mcp.findMentions('écris à jean@hark.fr', servers), []);
  assert.deepEqual(mcp.findMentions('@unknown @context', servers), ['ctx']);
  assert.deepEqual(mcp.sanitizeActive(['hark', 'hark', 'Bad Id', 3, '../x']), ['hark']);
});

test('read-only tools: annotations first, then the name', () => {
  const c = (name, annotations) => mcp.classifyTool({ name, annotations });
  assert.deepEqual(c('anything', { readOnlyHint: true }), { read: true, guessed: false });
  assert.deepEqual(c('search', { readOnlyHint: false }), { read: false, guessed: false });
  assert.deepEqual(c('get_page', { destructiveHint: true }), { read: false, guessed: false });
  assert.deepEqual(c('notion-search'), { read: true, guessed: true });
  assert.equal(c('getPage').read, true);
  assert.equal(c('clickup_get_task').read, true);
  assert.equal(c('list_and_delete').read, false); // a writing word wins
  assert.equal(c('create_issue').read, false);
  assert.equal(c('summarize_then_send').read, false);
  assert.equal(c('frobnicate').read, false); // unknown: hidden
});

test('arguments per CLI: only the chosen servers, the CLI\'s own ones turned off', () => {
  const entries = [{ id: 'hark', command: '/usr/bin/electron', args: ['/app/mcp-proxy.js', '/run/hark.json'], env: { ELECTRON_RUN_AS_NODE: '1' } }];
  const files = { claude: '/run/claude.json', copilot: '/run/copilot.json' };
  const cliNames = { codex: ['notes', 'hark', 'has space'], copilot: ['gh', 'hark'] };

  const claude = mcp.cliArgs('claude', entries, { cliNames, files });
  assert.deepEqual(claude.args, ['--mcp-config', '/run/claude.json', '--strict-mcp-config', '--allowedTools', 'mcp__hark']);
  assert.deepEqual(JSON.parse(claude.files['/run/claude.json']).mcpServers.hark.args, entries[0].args);
  // Nothing chosen: still strict, so the servers configured in Claude Code are not loaded.
  const none = mcp.cliArgs('claude', [], { cliNames, files });
  assert.deepEqual(none.args, ['--mcp-config', '/run/claude.json', '--strict-mcp-config']);
  assert.deepEqual(JSON.parse(none.files['/run/claude.json']), { mcpServers: {} });
  assert.deepEqual(mcp.cliArgs('claude', [], { onDemand: false, files }).args, []);

  const codex = mcp.cliArgs('codex', entries, { cliNames, files }).args;
  assert.ok(codex.includes('mcp_servers.hark.command="/usr/bin/electron"'));
  assert.ok(codex.includes('mcp_servers.hark.args=["/app/mcp-proxy.js", "/run/hark.json"]'));
  assert.ok(codex.includes('mcp_servers.hark.env={ ELECTRON_RUN_AS_NODE = "1" }'));
  assert.ok(codex.includes('mcp_servers.notes.enabled=false'));
  assert.ok(!codex.includes('mcp_servers.hark.enabled=false'));
  assert.ok(!codex.some((a) => a.includes('has space'))); // not a bare TOML key: left alone
  // Every -c value is valid TOML.
  for (let i = 0; i < codex.length; i += 2) {
    assert.equal(codex[i], '-c');
    assert.doesNotThrow(() => mcp.parseToml(codex[i + 1].replace(/^[^=]+=/, 'v=')));
  }

  const copilot = mcp.cliArgs('copilot', entries, { cliNames, files });
  assert.deepEqual(copilot.args, ['--additional-mcp-config', '@/run/copilot.json', '--allow-tool', 'hark', '--disable-mcp-server', 'gh']);
  assert.equal(JSON.parse(copilot.files['/run/copilot.json']).mcpServers.hark.type, 'local');

  assert.equal(mcp.cliArgs('cursor', entries, { files }), null);
  assert.equal(mcp.supports('ollama'), false);
});

test('arguments per CLI: placed before the prompt, never dangerous', () => {
  const { agents } = resolveAgents({});
  const extra = ['--mcp-config', '/run/c.json', '--strict-mcp-config'];
  const inv = buildInvocation(agents.claude, 'read', 'hello', { extra });
  assert.deepEqual(inv.argv.slice(-3), extra);
  assert.equal(inv.stdin, 'hello');
  const cp = buildInvocation(agents.copilot, 'read', 'hello', { extra: ['--allow-tool', 'hark'] });
  assert.deepEqual(cp.argv.slice(-4), ['--allow-tool', 'hark', '-p', 'hello']);
  const cx = buildInvocation(agents.codex, 'read', 'hello', { extra: ['-c', 'x=1'] });
  assert.deepEqual(cx.argv.slice(-3), ['-c', 'x=1', '-']); // codex reads the prompt from "-", last
  assert.ok(BUILTIN.claude);
});

test('conversations: the active servers are saved, and checked when read back', () => {
  const dir = tmp();
  const store = new ConversationStore(dir);
  const c = store.create('/tmp');
  assert.deepEqual(c.mcp, []);
  c.mcp = ['hark', 'notes'];
  c.turns.push({ agent: 'claude', prompt: 'hi', answer: 'ok', status: 'ok', mcp: ['hark', '../bad'] });
  store.save(c);
  const back = store.load(c.id);
  assert.deepEqual(back.mcp, ['hark', 'notes']);
  assert.deepEqual(back.turns[0].mcp, ['hark']);
  const raw = JSON.parse(fs.readFileSync(store.file(c.id), 'utf8'));
  raw.mcp = 'hark';
  fs.writeFileSync(store.file(c.id), JSON.stringify(raw), { mode: 0o600 });
  assert.deepEqual(store.load(c.id).mcp, []);
});

test('proxy filter: write tools hidden from the list, and refused if called anyway', () => {
  const logs = [];
  const f = createFilter({ name: 'Hark', log: (m) => logs.push(m) });
  // Before any list, nothing can be called.
  let o = f.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_note' } }));
  assert.equal(o.toServer.length, 0);
  assert.equal(JSON.parse(o.toClient[0]).result.isError, true);

  o = f.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 'L', method: 'tools/list' }));
  assert.equal(o.toServer.length, 1);
  o = f.fromServer(JSON.stringify({ jsonrpc: '2.0', id: 'L', result: { tools: [{ name: 'get_note' }, { name: 'delete_note' }, { name: 'search', annotations: { readOnlyHint: true } }] } }));
  assert.deepEqual(JSON.parse(o.toClient[0]).result.tools.map((x) => x.name), ['get_note', 'search']);
  assert.ok(logs.includes('hidden: delete_note'));

  o = f.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_note' } }));
  assert.equal(o.toServer.length, 1);
  o = f.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delete_note' } }));
  assert.equal(o.toServer.length, 0);
  assert.match(JSON.parse(o.toClient[0]).result.content[0].text, /only gives agents the tools that read/);
  // A batch is checked message by message.
  o = f.fromClient(JSON.stringify([{ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_note' } }, { jsonrpc: '2.0', method: 'notifications/initialized' }]));
  assert.equal(o.toServer.length, 1);
  assert.equal(o.toClient.length, 1);
  // A response with the same id as something else than a tools/list is left alone.
  o = f.fromServer(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'delete_note' }] } }));
  assert.equal(JSON.parse(o.toClient[0]).result.tools.length, 1);
});

// Talks to a process over stdio, one JSON-RPC message per line.
function client(child) {
  let buf = '';
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (waiting.has(m.id)) waiting.get(m.id)(m);
    }
  });
  let seq = 0;
  return (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
}

test('proxy: a real server behind it, its environment from the private spec file', async () => {
  const dir = tmp();
  const spec = path.join(dir, 'spec.json');
  write(spec, { name: 'Notes', command: process.execPath, args: [FAKE], env: { FAKE_SECRET: 's3cret' } });
  const child = spawn(process.execPath, [PROXY, spec], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const call = client(child);
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'fake');
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map((x) => x.name), ['search_notes', 'get_note', 'list_clients']);
    const ok = await call('tools/call', { name: 'get_note', arguments: {} });
    assert.equal(ok.result.content[0].text, 'called get_note secret=s3cret');
    const no = await call('tools/call', { name: 'create_note', arguments: {} });
    assert.equal(no.result.isError, true);
  } finally {
    child.stdin.end();
  }
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  assert.match(stderr, /hidden: create_note/);
});

test('tool list of a server (MCP menu), and a server that does not start', async () => {
  const r = await mcp.listTools({ command: process.execPath, args: [FAKE], env: process.env });
  assert.equal(r.server.name, 'fake');
  const pub = mcp.publicTools(r.tools);
  assert.deepEqual(pub.filter((x) => x.read).map((x) => x.name), ['search_notes', 'get_note', 'list_clients']);
  assert.equal(pub.find((x) => x.name === 'search_notes').guessed, false);
  const bad = await mcp.listTools({ command: path.join(tmp(), 'missing'), args: [], env: process.env });
  assert.ok(bad.error);
  const silent = await mcp.listTools({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], env: process.env }, { timeoutMs: 300 });
  assert.match(silent.error, /timeout/);
});

test('remote servers: their type and headers, from each CLI config', () => {
  const n = (raw) => mcp.normalizeEntry('x', raw, 'claude');
  assert.equal(n({ type: 'http', url: 'https://a.example/mcp' }).transport, 'http');
  assert.equal(n({ type: 'sse', url: 'https://a.example/sse' }).transport, 'sse');
  assert.equal(n({ url: 'https://a.example/mcp' }).transport, 'auto');
  assert.equal(n({ url: 'file:///etc/passwd' }), null);
  const codex = n({ url: 'https://a.example/mcp', http_headers: { 'X-Team': 'a' }, env_http_headers: { 'X-Key': 'MY_KEY', 'X-Bad': 'no way' }, bearer_token_env_var: 'TOKEN' });
  assert.deepEqual(codex.headers, { 'X-Team': 'a' });
  assert.deepEqual(codex.envHeaders, { 'X-Key': 'MY_KEY' });
  assert.equal(codex.bearerEnv, 'TOKEN');
  const claude = n({ type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${API_KEY}', 'Bad Header': 'x', 'X-Line': 'a\nb' } });
  assert.deepEqual(claude.headers, { Authorization: 'Bearer ${API_KEY}' });

  const r = mcpHttp.resolveHeaders({ ...claude, headers: { ...claude.headers, 'Content-Type': 'text/plain', 'X-Def': '${NOPE:-d}' } }, { API_KEY: 'k1' });
  assert.deepEqual(r, { headers: { Authorization: 'Bearer k1', 'X-Def': 'd' }, missing: [] });
  const r2 = mcpHttp.resolveHeaders(codex, { MY_KEY: 'k2' });
  assert.deepEqual(r2.headers, { 'X-Team': 'a', 'X-Key': 'k2' });
  assert.deepEqual(r2.missing, ['TOKEN']);
});

test('remote servers: tool list over Streamable HTTP (JSON and events) and HTTP+SSE', async () => {
  for (const events of [false, true]) {
    const srv = await fakeHttp.start({ events });
    try {
      const r = await mcp.listTools({ url: srv.url, headers: {}, transport: 'http' });
      assert.equal(r.server && r.server.name, 'fake-http', JSON.stringify(r));
      assert.equal(r.tools.length, 6);
      // The session id given at initialize goes back with the next messages, then is ended.
      const after = srv.seen.filter((x) => x.method === 'POST').slice(1);
      assert.ok(after.length && after.every((x) => x.session === 's1' && x.version === '2025-06-18'));
      await new Promise((res) => setTimeout(res, 100));
      assert.ok(srv.seen.some((x) => x.method === 'DELETE' && x.session === 's1'));
    } finally {
      await srv.close();
    }
  }
  // The former transport: named, or found when the type is not given.
  for (const transport of ['sse', 'auto']) {
    const srv = await fakeHttp.start();
    try {
      const r = await mcp.listTools({ url: srv.sseUrl, headers: {}, transport });
      assert.equal(r.tools && r.tools.length, 6, JSON.stringify(r));
    } finally {
      await srv.close();
    }
  }
});

test('remote servers: a key in the headers, and a server that asks for a sign-in', async () => {
  const srv = await fakeHttp.start({ token: 'k3y' });
  try {
    const ok = await mcp.listTools({ url: srv.url, headers: { Authorization: 'Bearer k3y' }, transport: 'http' });
    assert.equal(ok.tools && ok.tools.length, 6, JSON.stringify(ok));
    const no = await mcp.listTools({ url: srv.url, headers: {}, transport: 'http' });
    assert.match(no.error, /401.*sign-in/);
    const down = await mcp.listTools({ url: 'http://127.0.0.1:9/mcp', headers: {}, transport: 'http' }, { timeoutMs: 5000 });
    assert.ok(down.error);
  } finally {
    await srv.close();
  }
});

test('proxy: a remote server behind it, read-only too, its key from the private spec file', async () => {
  const srv = await fakeHttp.start({ token: 'k3y', events: true });
  const dir = tmp();
  const spec = path.join(dir, 'spec.json');
  write(spec, { name: 'Remote', url: srv.url, headers: { Authorization: 'Bearer k3y' }, transport: 'auto' });
  const child = spawn(process.execPath, [PROXY, spec], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const call = client(child);
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'fake-http', stderr);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map((x) => x.name), ['search_notes', 'get_note', 'list_clients']);
    const ok = await call('tools/call', { name: 'get_note', arguments: {} });
    assert.equal(ok.result.content[0].text, 'called get_note remotely (session s1)');
    const no = await call('tools/call', { name: 'delete_note', arguments: {} });
    assert.equal(no.result.isError, true);
    assert.ok(!srv.seen.some((x) => x.rpc && x.rpc.params && x.rpc.params.name === 'delete_note'));
  } finally {
    child.stdin.end();
  }
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  assert.ok(srv.seen.some((x) => x.method === 'DELETE'));
  await srv.close();
});

// ---------- tools that write, approved call by call ----------

const approve = require('../src/main/mcp-approve');

test('approval: only tools marked as writing without destroying can be approved', () => {
  assert.equal(approve.isConfirmable({ annotations: { readOnlyHint: false, destructiveHint: false } }), true);
  assert.equal(approve.isConfirmable({ annotations: { readOnlyHint: false } }), false); // destructive by default (MCP)
  assert.equal(approve.isConfirmable({ annotations: { readOnlyHint: false, destructiveHint: true } }), false);
  assert.equal(approve.isConfirmable({ name: 'create_note' }), false); // guessed from the name: never
  assert.equal(approve.isConfirmable({ annotations: { readOnlyHint: true } }), false);
  const tools = mcp.publicTools([
    { name: 'propose', annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: 'get_x', annotations: { readOnlyHint: true } },
    { name: 'create_x' },
  ]);
  assert.deepEqual(tools.map((x) => [x.name, x.read, x.confirm]), [['propose', false, true], ['get_x', true, false], ['create_x', false, false]]);
  assert.equal(mcp.publicTools([{ name: 'p', annotations: { readOnlyHint: false, destructiveHint: false } }], { confirm: false })[0].confirm, false);
});

test('approval: the arguments as the window shows them', () => {
  assert.deepEqual(approve.argSummary({ title: 'Call', due: null, n: 3, o: { a: 1 }, empty: '' }), [
    { key: 'title', value: 'Call' },
    { key: 'n', value: '3' },
    { key: 'o', value: '{"a":1}' },
  ]);
  assert.equal(approve.argSummary({ t: 'x'.repeat(1000) })[0].value.length, 400);
  const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, i]));
  assert.deepEqual(approve.argSummary(many).at(-1), { key: '…', value: '+3' });
  assert.deepEqual(approve.argSummary(['a']), []);
});

test('proxy filter: a tool that writes waits for the approval, then goes through or is declined', () => {
  const logs = [];
  const tools = [
    { name: 'get_note', annotations: { readOnlyHint: true } },
    { name: 'propose_note', description: 'Propose a note', annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: 'create_note' },
    { name: 'delete_note', annotations: { readOnlyHint: false, destructiveHint: true } },
  ];
  const list = (f) => {
    f.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 'L', method: 'tools/list' }));
    return JSON.parse(f.fromServer(JSON.stringify({ jsonrpc: '2.0', id: 'L', result: { tools } })).toClient[0]).result.tools;
  };
  // Without a way to ask (or "mcpWrites": "off"): hidden, as before.
  assert.deepEqual(list(createFilter({ name: 'Hark' })).map((x) => x.name), ['get_note']);

  const f = createFilter({ name: 'Hark', log: (m) => logs.push(m), confirm: true });
  const shown = list(f);
  assert.deepEqual(shown.map((x) => x.name), ['get_note', 'propose_note']);
  assert.match(shown[1].description, /^Propose a note \(Aska asks the user to approve each call\.\)$/);
  const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'propose_note', arguments: { title: 'x' } } };
  let o = f.fromClient(JSON.stringify(call));
  assert.deepEqual([o.toServer, o.toClient], [[], []]);
  assert.equal(o.ask.length, 1);
  assert.equal(o.ask[0].tool, 'propose_note');
  assert.equal(o.ask[0].description, 'Propose a note');
  const yes = f.answer(o.ask[0], true);
  assert.deepEqual(JSON.parse(yes.toServer[0]), call);
  const no = f.answer(o.ask[0], false);
  assert.equal(no.toServer.length, 0);
  assert.equal(JSON.parse(no.toClient[0]).id, 7);
  assert.match(JSON.parse(no.toClient[0]).result.content[0].text, /did not allow "propose_note" of Hark/);
  // Unmarked or destructive: still refused without asking.
  for (const name of ['create_note', 'delete_note']) {
    o = f.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name } }));
    assert.equal(o.ask.length, 0);
    assert.equal(JSON.parse(o.toClient[0]).result.isError, true);
  }
  assert.ok(logs.includes('approved: propose_note') && logs.includes('declined: propose_note'));
});

test('approval channel: the server asking is known from its token; anything else is declined', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  fs.chmodSync(dir, 0o700);
  const sock = approve.socketPath(dir);
  const asked = [];
  let answer = true;
  const srv = approve.createApprovalServer({
    socket: sock.path,
    servers: { tokA: 'Hark' },
    ask: async (req) => {
      asked.push(req);
      if (answer === 'throw') throw new Error('boom');
      return answer;
    },
  });
  await new Promise((r) => setTimeout(r, 50));
  try {
    assert.equal(fs.statSync(sock.path).mode & 0o777, 0o600);
    const req = { id: 'r1', tool: 'propose_note', description: 'd', arguments: { title: 'x' } };
    assert.equal(await approve.askApproval({ socket: sock.path, token: 'tokA' }, req), true);
    assert.deepEqual(asked[0], { server: 'Hark', tool: 'propose_note', description: 'd', arguments: { title: 'x' } });
    answer = false;
    assert.equal(await approve.askApproval({ socket: sock.path, token: 'tokA' }, { ...req, id: 'r2' }), false);
    answer = 'throw';
    assert.equal(await approve.askApproval({ socket: sock.path, token: 'tokA' }, { ...req, id: 'r3' }), false);
    // A wrong token: declined, the user is not even asked.
    assert.equal(await approve.askApproval({ socket: sock.path, token: 'tokB' }, { ...req, id: 'r4' }), false);
    assert.equal(asked.length, 3);
    // No answer in time: declined.
    answer = new Promise(() => {});
    assert.equal(await approve.askApproval({ socket: sock.path, token: 'tokA' }, { ...req, id: 'r5' }, { timeoutMs: 200 }), false);
  } finally {
    srv.close();
  }
  // Aska gone: declined.
  assert.equal(await approve.askApproval({ socket: sock.path, token: 'tokA' }, { id: 'r6', tool: 't' }), false);
  assert.equal(await approve.askApproval(null, { id: 'r7', tool: 't' }), false);
  // A path too long for a socket goes to a private temporary folder.
  const long = approve.socketPath(path.join(dir, 'x'.repeat(120)));
  assert.ok(Buffer.byteLength(long.path) <= 100);
  long.cleanup();
});

test('proxy: a real server behind it, a tool that writes approved then declined', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  fs.chmodSync(dir, 0o700);
  const sock = approve.socketPath(dir);
  const answers = [true, false];
  const asked = [];
  const srv = approve.createApprovalServer({ socket: sock.path, servers: { tok: 'Notes' }, ask: async (r) => (asked.push(r), answers.shift()) });
  const spec = path.join(dir, 'spec.json');
  write(spec, { name: 'Notes', command: process.execPath, args: [FAKE], env: {}, approve: { socket: sock.path, token: 'tok' } });
  const child = spawn(process.execPath, [PROXY, spec], { stdio: ['pipe', 'pipe', 'pipe'] });
  const call = client(child);
  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map((x) => x.name), ['search_notes', 'get_note', 'list_clients', 'propose_note']);
    const ok = await call('tools/call', { name: 'propose_note', arguments: { title: 'Call the client' } });
    assert.equal(ok.result.content[0].text, 'called propose_note');
    const no = await call('tools/call', { name: 'propose_note', arguments: { title: 'Again' } });
    assert.equal(no.result.isError, true);
    assert.deepEqual(asked.map((r) => [r.server, r.tool, r.arguments.title]), [['Notes', 'propose_note', 'Call the client'], ['Notes', 'propose_note', 'Again']]);
  } finally {
    child.stdin.end();
    srv.close();
  }
});

test('arguments per CLI: Codex waits long enough for an approval', () => {
  const entries = [{ id: 'hark', command: 'e', args: [], env: {} }];
  assert.ok(mcp.cliArgs('codex', entries, {}).args.includes('mcp_servers.hark.tool_timeout_sec=330'));
});

test('Aska\'s own servers: checked, values kept when left empty, renamed in place', () => {
  const store = require('../src/main/mcp-store');
  const empty = { servers: {}, hidden: [] };
  const bad = store.validate({ original: null, name: '', type: 'local', command: '', env: [{ key: '1X', value: 'v' }] }, empty);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['command', 'env', 'name']);
  assert.ok(store.validate({ original: null, name: 'x', type: 'remote', url: 'ftp://a' }, empty).errors.url);
  assert.ok(store.validate({ original: null, name: 'x', type: 'remote', url: 'https://a.example/mcp', headers: [{ key: 'Host', value: 'h' }] }, empty).errors.headers);
  assert.ok(store.validate({ original: null, name: 'Notes', type: 'local', command: 'n' }, empty, { taken: new Set(['notes']) }).errors.name);
  assert.ok(store.validate({ original: 'nope', name: 'x', type: 'local', command: 'n' }, empty).errors._);

  const v = store.validate({ original: null, name: 'Notes', description: 'Mine', type: 'local', command: 'node', args: ['n.js', ''], env: [{ key: 'KEY', value: 's3cret' }, { key: '', value: '' }] }, empty);
  assert.equal(v.errors, undefined);
  let data = store.put(empty, v);
  assert.deepEqual(data.servers.Notes, { description: 'Mine', command: 'node', args: ['n.js', ''], env: { KEY: 's3cret' } });
  // The form never gets a value back; null keeps it.
  const form = store.toForm('Notes', data.servers.Notes);
  assert.deepEqual(form.env, [{ key: 'KEY', value: null }]);
  const v2 = store.validate({ ...form, name: 'Notes 2' }, data);
  data = store.put(data, v2);
  assert.deepEqual(Object.keys(data.servers), ['Notes 2']);
  assert.equal(data.servers['Notes 2'].env.KEY, 's3cret');
  // A null value for a key never saved: refused.
  assert.ok(store.validate({ ...form, env: [{ key: 'OTHER', value: null }] }, data).errors);
  assert.deepEqual(store.remove(data, 'Notes 2').servers, {});

  // Saved private, read back.
  const file = path.join(tmp(), 'mcp.json');
  store.save(file, store.setHidden(data, ['claude:notion'], true));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(store.load(file).hidden, ['claude:notion']);
});

test('discovery: Aska\'s servers first, hidden ones flagged, a copy merges with its original', () => {
  const store = require('../src/main/mcp-store');
  const home = tmp();
  write(path.join(home, '.claude.json'), {
    mcpServers: {
      notion: { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer ${N}' } },
      notes: { command: 'node', args: ['notes.js'], env: { K: 'v' } },
    },
  });
  const own = { servers: { mine: { command: 'mine-mcp' } }, hidden: ['claude:notion'] };
  let r = mcp.discover({ env: {}, home, platform: 'linux', own });
  const byId = Object.fromEntries(r.servers.map((s) => [s.id, s]));
  assert.equal(r.servers[0].id, 'mine');
  assert.equal(byId.mine.kind, 'aska');
  assert.equal(mcp.publicServer(byId.mine).editable, true);
  assert.equal(byId.notion.hidden, true);
  assert.equal(byId.notes.hidden, false);

  // "Copy into Aska": same entry, original hidden; both show as one editable server.
  const raw = store.copyEntry(byId.notes);
  assert.deepEqual(raw, { command: 'node', args: ['notes.js'], env: { K: 'v' } });
  const own2 = store.put(store.setHidden(own, byId.notes.keys, true), { name: 'notes', raw, original: null });
  r = mcp.discover({ env: {}, home, platform: 'linux', own: own2 });
  const notes = r.servers.filter((s) => s.name === 'notes');
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0].from, ['aska', 'claude']);
  assert.equal(notes[0].hidden, false);
  // Changed afterwards: two servers, the Claude one stays hidden.
  own2.servers.notes = { ...raw, args: ['other.js'] };
  r = mcp.discover({ env: {}, home, platform: 'linux', own: own2 });
  const ids = Object.fromEntries(r.servers.map((s) => [s.id, s]));
  assert.equal(ids.notes.kind, 'aska');
  assert.equal(ids['notes-claude'].hidden, true);
  // A remote copy keeps where its key comes from.
  assert.deepEqual(store.copyEntry(byId.notion), { type: 'http', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer ${N}' } });
});
