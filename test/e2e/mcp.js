'use strict';
// End-to-end test of the MCP servers given on demand: the real app, a fake Claude
// CLI that really starts the servers it is given (through Aska's proxy, run by
// Electron as Node), and a fake MCP server.
// Usage: xvfb-run -a node test/e2e/mcp.js   (ASKA_E2E_NO_SANDBOX=1 when run as root)
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron: electron } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const FAKE_MCP = path.join(ROOT, 'test', 'fixtures', 'fake-mcp.js');
const fakeHttp = require(path.join(ROOT, 'test', 'fixtures', 'fake-mcp-http.js'));
const WIN = process.platform === 'win32';
const { paths } = require(path.join(ROOT, 'src', 'main', 'config'));

// Fake Claude: logs its arguments, then for each server of --mcp-config, starts it
// as Claude would, lists its tools and calls two of them; the answer reports it.
const AGENT = String.raw`
const fs = require('fs');
const { spawn } = require('child_process');
const args = process.argv.slice(2);
fs.appendFileSync(FAKE_LOG, JSON.stringify(args) + '\n');
const rpc = (server) => new Promise((resolve) => {
  const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  const waiting = new Map();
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
  const call = (method, params) => new Promise((r) => {
    const id = ++seq;
    waiting.set(id, r);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  resolve({ call, end: () => child.stdin.end() });
});
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', async () => {
  const lines = [];
  const i = args.indexOf('--mcp-config');
  const config = i >= 0 ? JSON.parse(fs.readFileSync(args[i + 1], 'utf8')) : { mcpServers: {} };
  for (const [name, server] of Object.entries(config.mcpServers)) {
    const s = await rpc(server);
    await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    const list = await s.call('tools/list', {});
    const ok = await s.call('tools/call', { name: 'get_note', arguments: {} });
    const no = await s.call('tools/call', { name: 'delete_note', arguments: {} });
    // A tool that writes: offered by the proxy, each call waiting for the user in Aska.
    let proposed = 'not offered';
    if (list.result.tools.some((t) => t.name === 'propose_note')) {
      const p = await s.call('tools/call', { name: 'propose_note', arguments: { title: 'Call the client', due: '2030-01-15' } });
      proposed = p.result.isError ? 'declined' : p.result.content[0].text;
    }
    s.end();
    lines.push(name + ' tools: ' + list.result.tools.map((t) => t.name).join(', '));
    lines.push(name + ' get_note: ' + ok.result.content[0].text);
    lines.push(name + ' delete_note: ' + (no.result.isError ? 'refused' : 'done'));
    lines.push(name + ' propose_note: ' + proposed);
  }
  const text = lines.length ? lines.join('\n\n') : 'no MCP server';
  const j = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  j({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'sess-mcp-0001' });
  j({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'sess-mcp-0001' });
});
`;

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aska-e2e-mcp-'));
  const callLog = path.join(home, 'calls.jsonl');
  const calls = () => fs.readFileSync(callLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const env = { ...process.env };
  const setVar = (k, v) => {
    for (const x of Object.keys(env)) if (x.toUpperCase() === k.toUpperCase()) delete env[x];
    if (v !== undefined) env[k] = v;
  };
  // A remote server, its key given in a header from Aska's environment.
  const remoteSrv = await fakeHttp.start({ token: 'r3mote' });
  for (const k of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CURRENT_DESKTOP', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME']) setVar(k);
  if (WIN) {
    setVar('USERPROFILE', home);
    setVar('APPDATA', path.join(home, 'AppData', 'Roaming'));
    setVar('LOCALAPPDATA', path.join(home, 'AppData', 'Local'));
  } else setVar('HOME', home);
  setVar('REMOTE_KEY', 'r3mote');
  const P = paths(env, home);
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
  };

  // The fake Claude, given to Aska by its absolute path (a .js runs through node).
  const agent = path.join(home, 'agents', WIN ? 'claude.js' : 'claude');
  // Aska passes the agents a filtered environment: the log path is written in the script.
  write(agent, (WIN ? '' : `#!${process.execPath}\n`) + `const FAKE_LOG = ${JSON.stringify(callLog)};\n` + AGENT);
  fs.chmodSync(agent, 0o755);
  write(P.config, { shortcut: false, selectionShortcut: false, language: 'en', agents: { claude: { bin: agent } } });
  // A server configured in Claude Code (with a key in its environment), and an Aska Link app.
  write(path.join(home, '.claude.json'), {
    mcpServers: {
      notes: { command: process.execPath, args: [FAKE_MCP], env: { FAKE_SECRET: 's3cret' } },
      remote: { type: 'http', url: remoteSrv.url, headers: { Authorization: 'Bearer ${REMOTE_KEY}' } },
    },
  });
  const linkDir = WIN ? path.join(home, 'AppData', 'Local', 'aska-link', 'apps') : process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'aska-link', 'apps')
    : path.join(home, '.local', 'share', 'aska-link', 'apps');
  write(path.join(linkDir, 'hark.json'), { id: 'hark', name: 'Hark', description: 'Meetings and tasks', mcp: { command: process.execPath, args: [FAKE_MCP] } });

  const args = [ROOT];
  if (process.env.ASKA_E2E_NO_SANDBOX === '1') args.unshift('--no-sandbox');
  const app = await electron.launch({ executablePath: require(path.join(ROOT, 'node_modules', 'electron')), args, env, cwd: ROOT });
  const page = await app.firstWindow();
  const send = async (text) => {
    await page.fill('#input', text);
    await page.keyboard.press('Enter');
  };
  const done = () => page.waitForSelector('.panel[data-state="done"]', { timeout: 30000 });
  // Answers the approval card of a server (the agent waits for it).
  const decide = async (server, allow) => {
    const card = page.locator(`.approval[data-server="${server}"]`);
    await card.waitFor({ timeout: 30000 });
    assert.match(await card.locator('.approval-head').textContent(), new RegExp(`^${server} · the agent wants to use "propose_note"$`));
    assert.deepEqual(await card.locator('dt').allTextContents(), ['title', 'due']);
    assert.deepEqual(await card.locator('dd').allTextContents(), ['Call the client', '2030-01-15']);
    await card.locator(`button:has-text("${allow ? 'Allow' : 'Decline'}")`).click();
    await card.waitFor({ state: 'detached' });
  };
  const shotDir = path.join(__dirname, 'out');
  fs.mkdirSync(shotDir, { recursive: true });
  const shot = (name) => page.screenshot({ path: path.join(shotDir, `${name}.png`) });

  try {
    await page.waitForSelector('.panel.in');
    await page.waitForTimeout(500);
    // The window actions are in the "…" menu: three buttons left in the bar.
    assert.equal(await page.locator('.bar .win-btn:visible').count(), 3);
    await page.click('#more-btn');
    assert.deepEqual(
      await page.locator('#more-menu .more-item span').allTextContents(),
      ['New tab', 'Conversations', 'MCP servers', 'Large view', 'Pin', 'Settings']
    );
    assert.equal(await page.textContent('#mcp-btn kbd'), 'Ctrl+Shift+I');
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#more-menu'), false);

    // No server asked for: Claude gets none, not even its own.
    await send('Hello');
    await done();
    assert.match(await page.textContent('.turn .output'), /no MCP server/);
    let log = calls();
    assert.ok(log[0].includes('--strict-mcp-config'));
    assert.ok(!log[0].includes('--allowedTools'));

    // The MCP menu lists the servers found; the tools of one can be read from it.
    await page.keyboard.press('Control+i');
    await page.waitForSelector('#mcp-menu:not([hidden])');
    assert.deepEqual((await page.locator('.mcp-item .src-name b').allTextContents()).sort(), ['Hark', 'notes', 'remote']);
    assert.match(await page.textContent('.mcp-item[data-id="remote"] .src-sub'), /Remote server \(127\.0\.0\.1:/);
    await page.click('.mcp-item[data-id="remote"] .mcp-tools');
    await page.waitForFunction(() => /3 of 6 tools/.test(document.querySelector('.mcp-item[data-id="remote"] .src-sub').textContent), null, { timeout: 20000 });
    await page.click('.mcp-item[data-id="hark"] .mcp-tools');
    await page.waitForFunction(() => /3 of 6 tools/.test(document.querySelector('.mcp-item[data-id="hark"] .src-sub').textContent), null, { timeout: 20000 });
    assert.match(await page.textContent('.mcp-item[data-id="hark"] .src-sub'), /With your approval, call by call: propose_note/);
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#mcp-menu'), false);

    // "@hark" in a message: on for this request and the rest of the conversation.
    await send('What was decided? @hark');
    await decide('Hark', true);
    await done();
    const out = await page.locator('.turn .output').nth(1).textContent();
    assert.match(out, /hark tools: search_notes, get_note, list_clients, propose_note/);
    assert.match(out, /hark propose_note: called propose_note/);
    assert.match(await page.locator('.turn').nth(1).locator('.approval-done').textContent(), /Hark · "propose_note" allowed/);
    assert.match(out, /hark get_note: called get_note/);
    assert.match(out, /hark delete_note: refused/);
    assert.match(await page.locator('.turn .meta').nth(1).textContent(), /MCP: Hark/);
    assert.equal(await page.textContent('#mcp-count'), 'Hark');
    log = calls();
    assert.deepEqual(log[1].slice(log[1].indexOf('--allowedTools')), ['--allowedTools', 'mcp__hark']);

    // "/mcp notes": a second server; its environment reaches it, never the command line.
    await send('/mcp notes');
    assert.equal(await page.textContent('#mcp-count'), '2 MCP');
    await send('And the notes?');
    await decide('Hark', true);
    await decide('notes', false);
    await done();
    const out2 = await page.locator('.turn .output').nth(2).textContent();
    assert.match(out2, /notes get_note: called get_note secret=s3cret/);
    assert.match(out2, /hark propose_note: called propose_note/);
    assert.match(out2, /notes propose_note: declined/);
    // Each decision is in the audit log (no arguments: they may be private).
    const audit = fs.readFileSync(P.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.mcpApproval);
    assert.deepEqual(audit.map((e) => [e.mcpApproval.server, e.mcpApproval.approved, e.mcpApproval.how]), [['Hark', true, 'user'], ['Hark', true, 'user'], ['notes', false, 'user']]);
    log = calls();
    assert.deepEqual(log[2].slice(log[2].indexOf('--allowedTools')), ['--allowedTools', 'mcp__hark,mcp__notes']);
    assert.ok(!JSON.stringify(log[2]).includes('s3cret'));
    // The files written for a request are gone once it ends.
    const runs = path.join(P.stateDir, 'mcp-runs');
    assert.deepEqual(fs.existsSync(runs) ? fs.readdirSync(runs) : [], []);
    // Saved with the conversation.
    const convDir = P.conversations;
    const conv = JSON.parse(fs.readFileSync(path.join(convDir, fs.readdirSync(convDir)[0]), 'utf8'));
    assert.deepEqual(conv.mcp, ['hark', 'notes']);

    // A remote server: reached by the proxy over HTTP, with its key, read-only too.
    await send('/mcp remote');
    await send('And remotely? ');
    await decide('Hark', false);
    await decide('notes', false);
    await decide('remote', true);
    await done();
    const out3 = await page.locator('.turn .output').nth(3).textContent();
    assert.match(out3, /remote tools: search_notes, get_note, list_clients/);
    assert.match(out3, /remote get_note: called get_note remotely/);
    assert.match(out3, /remote delete_note: refused/);
    assert.match(out3, /remote propose_note: called propose_note remotely/);
    assert.equal(remoteSrv.seen.filter((x) => x.rpc && x.rpc.params && x.rpc.params.name === 'propose_note').length, 1);
    assert.ok(!remoteSrv.seen.some((x) => x.rpc && x.rpc.params && x.rpc.params.name === 'delete_note'));
    assert.ok(remoteSrv.seen.filter((x) => x.method === 'POST').every((x) => x.auth === 'Bearer r3mote'));
    assert.ok(!JSON.stringify(calls()[3]).includes('r3mote'));

    // Turned off from the menu.
    await page.click('#mcp');
    await page.click('.mcp-item[data-id="hark"]');
    await page.waitForFunction(() => document.querySelector('#mcp-count').textContent === '2 MCP');
    await page.keyboard.press('Escape');

    // ----- The MCP page: every server, its details, and the forms -----
    const wasWide = (await page.$('.panel.wide')) !== null;
    await page.keyboard.press('Control+Shift+I');
    await page.waitForSelector('#mcp-page:not([hidden]) .mcpp-card');
    await page.waitForSelector('.panel.wide');
    assert.deepEqual((await page.locator('.mcpp-card .mcpp-title b').allTextContents()).sort(), ['Hark', 'notes', 'remote']);
    assert.match(await page.textContent('.mcpp-filters'), /All 3.*This conversation 2/);
    // Details: the command, the names of the variables, never their values.
    await page.click('.mcpp-card[data-id="notes"] .mcpp-title');
    await page.waitForSelector('.mcpp-card[data-id="notes"] .mcpp-tools li');
    const notesText = await page.textContent('.mcpp-card[data-id="notes"]');
    assert.match(notesText, /FAKE_SECRET \(values not shown\)/);
    assert.match(notesText, /fake-mcp\.js/);
    assert.match(notesText, /3 of 6 tools given to the agent \(the ones that read\) · 1 more with your approval/);
    assert.match(notesText, /\?propose_notewith approval/);
    assert.ok(!notesText.includes('s3cret'));
    await shot('mcp-page');

    // Add a server: filled from a pasted JSON block, tested, saved.
    await page.click('[data-act="add"]');
    await page.click('[data-act="paste"]');
    await page.fill('.mcpp-paste textarea', JSON.stringify({ mcpServers: { local2: { command: process.execPath, args: [FAKE_MCP], env: { FAKE_SECRET: 'xyz' } } } }));
    await page.click('[data-act="paste-apply"]');
    assert.equal(await page.inputValue('[data-focus-key="name"]'), 'local2');
    assert.equal(await page.inputValue('[data-focus-key="env.0.key"]'), 'FAKE_SECRET');
    await page.fill('[data-focus-key="description"]', 'My local notes');
    await page.click('[data-act="test"]');
    await page.waitForFunction(() => /It works: 3 of 6/.test(document.querySelector('.mcpp-form-msg').textContent), null, { timeout: 20000 });
    await shot('mcp-form');
    await page.click('[data-act="save"]');
    await page.waitForSelector('.mcpp-card[data-id="local2"]');
    const ownFile = path.join(P.configDir, 'mcp.json');
    const own = JSON.parse(fs.readFileSync(ownFile, 'utf8'));
    assert.equal(own.servers.local2.env.FAKE_SECRET, 'xyz');
    if (!WIN) assert.equal(fs.statSync(ownFile).mode & 0o777, 0o600);
    assert.match(await page.textContent('.mcpp-card[data-id="local2"]'), /Aska/);

    // Edit it: renamed, its key left as saved (the form never shows it).
    await page.click('.mcpp-card[data-id="local2"] [data-act="edit"]');
    assert.equal(await page.inputValue('[data-focus-key="env.0.value"]'), '');
    assert.ok(!(await page.textContent('#mcp-page')).includes('xyz'));
    await page.fill('[data-focus-key="name"]', 'local3');
    await page.click('[data-act="save"]');
    await page.waitForSelector('.mcpp-card[data-id="local3"]');
    assert.equal(JSON.parse(fs.readFileSync(ownFile, 'utf8')).servers.local3.env.FAKE_SECRET, 'xyz');

    // A wrong form: errors on the fields, nothing saved.
    await page.click('[data-act="add"]');
    await page.click('.mcpp-seg-btn[data-type="remote"]');
    await page.fill('[data-focus-key="url"]', 'ftp://nope');
    await page.click('[data-act="save"]');
    await page.waitForSelector('#mcp-page .set-error');
    assert.match(await page.textContent('#mcp-page'), /Give the server a name/);
    assert.match(await page.textContent('#mcp-page'), /Give an http\(s\) address/);
    // Esc with changes: warns first, then goes back to the list.
    await page.keyboard.press('Escape');
    assert.match(await page.textContent('.mcpp-form-msg'), /unsaved|not saved/i);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.mcpp-card');

    // Hide a server of a CLI: out of the lists and of the conversation, config untouched.
    await page.click('.mcpp-card[data-id="notes"] [data-act="hide"]');
    await page.waitForFunction(() => !document.querySelector('.mcpp-card[data-id="notes"]'));
    assert.equal(await page.textContent('#mcp-count'), 'remote');
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers.notes);
    await page.click('.mcpp-filters [data-filter="hidden"]');
    await page.waitForSelector('.mcpp-card[data-id="notes"].is-hidden');
    await page.click('.mcpp-card[data-id="notes"] [data-act="show"]');
    await page.waitForFunction(() => !document.querySelector('.mcpp-card[data-id="notes"]'));
    await page.click('.mcpp-filters [data-filter="all"]');
    await page.waitForSelector('.mcpp-card[data-id="notes"]');

    // Copy an app's server into Aska to change it: one editable server, same id.
    await page.click('.mcpp-card[data-id="hark"] [data-act="copy"]');
    await page.waitForSelector('[data-focus-key="name"]');
    assert.equal(await page.inputValue('[data-focus-key="name"]'), 'Hark');
    await page.click('[data-act="save"]');
    await page.waitForSelector('.mcpp-card[data-id="hark"] [data-act="edit"]');

    // Remove: two clicks.
    await page.click('.mcpp-card[data-id="local3"] [data-act="trash"]');
    await page.click('.mcpp-card[data-id="local3"] [data-act="trash"]');
    await page.waitForFunction(() => !document.querySelector('.mcpp-card[data-id="local3"]'));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ownFile, 'utf8')).servers), ['Hark']);

    // Turned on from the page; Esc closes it and gives the normal size back.
    await page.click('.mcpp-card[data-id="hark"] .set-switch');
    await page.waitForFunction(() => document.querySelector('#mcp-count').textContent === '2 MCP');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#mcp-page', { state: 'hidden' });
    await page.waitForTimeout(600);
    assert.equal((await page.$('.panel.wide')) !== null, wasWide);
    console.log('MCP e2e: OK');
  } catch (e) {
    console.error('Thread:', await page.textContent('#thread').catch(() => ''), await page.textContent('#notice').catch(() => ''));
    throw e;
  } finally {
    await app.close().catch(() => {});
    await remoteSrv.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
