'use strict';
// Proxy between an agent CLI and an MCP server (stdio), run by the CLI as
//   <aska's electron> mcp-proxy.js <spec.json>   (with ELECTRON_RUN_AS_NODE=1)
// It starts the real server and passes messages both ways, except that the
// agent only sees the tools that read (see classifyTool in mcp.js), plus, when
// Aska gave the proxy a way to ask (spec.approve), the tools the server marks as
// writing without destroying: each call to one of those waits for the user's
// approval in Aska's window (mcp-approve.js). The other tools are left out of the
// tool list, and a call to them is answered by the proxy with an error, without
// reaching the server.
//
// spec.json (written by Aska, private): { command, args, env, cwd, name } for a
// local server, or { url, headers, transport, name } for a remote one: the proxy
// then talks to it over HTTP (mcp-http.js) and the CLI still sees a local server.
// Messages are JSON-RPC, one per line (the MCP stdio transport).

const fs = require('fs');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { classifyTool } = require('./mcp');
const { isConfirmable, askApproval } = require('./mcp-approve');

/**
 * The filtering itself, independent of any process: feed it the lines of each
 * side, it says what to write where. Used by the proxy below and by the tests.
 *   fromClient(line) -> { toServer: [line], toClient: [line], ask: [call] }
 *   fromServer(line) -> { toServer: [line], toClient: [line], ask: [] }
 *   answer(call, approved) -> { toServer, toClient, ask }: once the user decided.
 * confirm: tools that write without destroying are offered, each call waiting
 * for an approval (the calls to ask about come out in `ask`).
 */
function createFilter({ name = 'server', log = () => {}, confirm = false } = {}) {
  const listIds = new Set(); // ids of the client's tools/list requests
  const allowed = new Set(); // reading tools shown to the client
  const writes = new Map(); // tools shown to the client that need an approval -> description
  const key = (id) => `${typeof id}:${id}`;

  const refuse = (msg) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: `Aska: the tool "${msg.params && msg.params.name}" of ${name} is not available: Aska only gives agents the tools that read.` }],
        isError: true,
      },
    });

  const declined = (msg) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: `Aska: the user did not allow "${msg.params.name}" of ${name}. Nothing was done.` }],
        isError: true,
      },
    });

  function clientMessage(msg, out) {
    if (msg && typeof msg === 'object' && msg.method === 'tools/list' && msg.id !== undefined) listIds.add(key(msg.id));
    if (msg && typeof msg === 'object' && msg.method === 'tools/call') {
      const tool = msg.params && msg.params.name;
      if (typeof tool === 'string' && writes.has(tool) && msg.id !== undefined) {
        out.ask.push({ msg, tool, description: writes.get(tool) });
        return;
      }
      if (typeof tool !== 'string' || !allowed.has(tool)) {
        log(`refused: ${tool}`);
        if (msg.id !== undefined) out.toClient.push(refuse(msg));
        return;
      }
    }
    out.toServer.push(JSON.stringify(msg));
  }

  function serverMessage(msg, out) {
    if (msg && typeof msg === 'object' && msg.id !== undefined && listIds.has(key(msg.id)) && msg.result && Array.isArray(msg.result.tools)) {
      listIds.delete(key(msg.id));
      const kept = [];
      for (const tl of msg.result.tools) {
        if (!tl || typeof tl.name !== 'string') continue;
        if (classifyTool(tl).read) {
          kept.push(tl);
          allowed.add(tl.name);
        } else if (confirm && isConfirmable(tl)) {
          const desc = typeof tl.description === 'string' ? tl.description : '';
          writes.set(tl.name, desc);
          // The agent knows it waits for the user, and why a call may be declined.
          kept.push({ ...tl, description: `${desc}${desc ? ' ' : ''}(Aska asks the user to approve each call.)` });
        } else log(`hidden: ${tl.name}`);
      }
      msg = { ...msg, result: { ...msg.result, tools: kept } };
    }
    out.toClient.push(JSON.stringify(msg));
  }

  const handle = (line, fn) => {
    const out = { toServer: [], toClient: [], ask: [] };
    const s = String(line).trim();
    if (!s) return out;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch {
      // Not JSON: passed as is (the other side will report it).
      (fn === clientMessage ? out.toServer : out.toClient).push(s);
      return out;
    }
    // A batch is handled message by message.
    for (const m of Array.isArray(msg) ? msg : [msg]) fn(m, out);
    return out;
  };

  function answer(call, approved) {
    log(`${approved ? 'approved' : 'declined'}: ${call.tool}`);
    return approved
      ? { toServer: [JSON.stringify(call.msg)], toClient: [], ask: [] }
      : { toServer: [], toClient: [declined(call.msg)], ask: [] };
  }

  return {
    fromClient: (line) => handle(line, clientMessage),
    fromServer: (line) => handle(line, serverMessage),
    answer,
    allowed,
    writes,
  };
}

function lines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      onLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  stream.on('end', () => {
    if (buf) onLine(buf);
    buf = '';
  });
}

function main(specFile) {
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  } catch (e) {
    process.stderr.write(`aska mcp proxy: cannot read ${specFile}: ${e.message}\n`);
    process.exit(2);
  }
  if (spec.url) return remote(spec);
  const env = { ...process.env, ...(spec.env || {}) };
  if (!(spec.env && spec.env.ELECTRON_RUN_AS_NODE)) delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(spec.command, spec.args || [], {
    cwd: spec.cwd || undefined,
    env,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim === true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const log = (m) => process.stderr.write(`aska mcp proxy (${spec.name || 'server'}): ${m}\n`);
  const filter = createFilter({ name: spec.name, log, confirm: !!spec.approve });
  const write = (stream, list) => {
    for (const l of list) stream.write(l + '\n');
  };
  const settle = (o) => {
    write(child.stdin, o.toServer);
    write(process.stdout, o.toClient);
    for (const call of o.ask) ask(spec, call).then((ok) => settle(filter.answer(call, ok)));
  };
  child.on('error', (e) => {
    log(`cannot start: ${e.message}`);
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code ?? 1));
  child.stdin.on('error', () => {});
  lines(process.stdin, (l) => settle(filter.fromClient(l)));
  process.stdin.on('end', () => child.stdin.end());
  lines(child.stdout, (l) => {
    const o = filter.fromServer(l);
    write(process.stdout, o.toClient);
    write(child.stdin, o.toServer);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
}

// A remote server: the CLI's lines go over HTTP, the server's messages come back as lines.
function remote(spec) {
  const log = (m) => process.stderr.write(`aska mcp proxy (${spec.name || 'server'}): ${m}\n`);
  const filter = createFilter({ name: spec.name, log, confirm: !!spec.approve });
  const out = (list) => {
    for (const l of list) process.stdout.write(l + '\n');
  };
  const toServer = (list) => {
    for (const l of list) {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        continue; // not JSON: nothing a server could answer
      }
      conn.send(m);
    }
  };
  const conn = require('./mcp-http').connect({
    url: spec.url,
    headers: spec.headers || {},
    transport: spec.transport,
    onMessage(msg) {
      const o = filter.fromServer(JSON.stringify(msg));
      out(o.toClient);
      toServer(o.toServer);
    },
    onClose(e) {
      if (e) log(e.message);
      process.exit(e ? 1 : 0);
    },
  });
  const settle = (o) => {
    out(o.toClient);
    toServer(o.toServer);
    for (const call of o.ask) ask(spec, call).then((ok) => settle(filter.answer(call, ok)));
  };
  lines(process.stdin, (l) => settle(filter.fromClient(l)));
  const end = () => conn.close().finally(() => process.exit(0));
  process.stdin.on('end', end);
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, end);
}

// Asks Aska's window (through its private socket) whether this call may go through.
function ask(spec, call) {
  const args = call.msg.params && call.msg.params.arguments;
  return askApproval(spec.approve, { id: crypto.randomBytes(8).toString('hex'), tool: call.tool, description: call.description, arguments: args });
}

if (require.main === module) main(process.argv[2]);

module.exports = { createFilter };
