'use strict';
// Approval of MCP tools that write. The proxy in front of a server (mcp-proxy.js,
// run by the agent's CLI) cannot show anything: before passing on a call to such
// a tool, it asks Aska's main process through a private local socket, and Aska
// asks the user in its window. No answer, an error or a closed socket: refused.
//
// Only tools the server explicitly marks as writing without destroying
// (readOnlyHint: false and destructiveHint: false) can be approved; the others
// (deleting, or unmarked ones guessed from their name) stay hidden.
//
// Protocol: one JSON message per line.
//   proxy -> Aska  { token, id, tool, description, arguments }
//   Aska -> proxy  { id, approved }
// The token tells which server is asking: it is the server's, not something
// the proxy (or the server behind it) could claim.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const MAX_LINE = 64 * 1024;
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

/** A tool the user can approve call by call: marked as writing, and as not destructive. */
function isConfirmable(tool) {
  const a = tool && tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
  return a.readOnlyHint === false && a.destructiveHint === false;
}

/**
 * Where the socket of a request lives: in its private folder (POSIX), or a named
 * pipe with a random name (Windows). A path too long for a socket (about 100
 * bytes) goes to a private folder of the temporary directory.
 * Returns { path, cleanup }.
 */
function socketPath(dir, { platform = process.platform } = {}) {
  if (platform === 'win32') return { path: `\\\\.\\pipe\\aska-approve-${crypto.randomBytes(12).toString('hex')}`, cleanup() {} };
  const inDir = path.join(dir, 'approve.sock');
  if (Buffer.byteLength(inDir) <= 100) return { path: inDir, cleanup() {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aska-'));
  fs.chmodSync(tmp, 0o700);
  return { path: path.join(tmp, 'a.sock'), cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

const newToken = () => crypto.randomBytes(24).toString('hex');

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Arguments as the window shows them: [{ key, value }], values as text, cut short. */
function argSummary(args, { maxItems = 12, maxChars = 400 } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const cut = (s) => (s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s);
  const out = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .slice(0, maxItems)
    .map(([k, v]) => ({ key: cut(String(k)).slice(0, 80), value: cut(typeof v === 'string' ? v : JSON.stringify(v)) }));
  const more = Object.keys(args).length - maxItems;
  if (more > 0) out.push({ key: '…', value: `+${more}` });
  return out;
}

/** A request from the proxy, checked; null if malformed. */
function parseRequest(line) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object' || typeof m.token !== 'string') return null;
  if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(m.id)) return null;
  if (typeof m.tool !== 'string' || !m.tool || m.tool.length > 120) return null;
  const args = m.arguments && typeof m.arguments === 'object' && !Array.isArray(m.arguments) ? m.arguments : {};
  const description = typeof m.description === 'string' ? m.description.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return { token: m.token, id: m.id, tool: m.tool, description, arguments: args };
}

/**
 * Aska's side: listens on `socket`. servers: { token: serverName }. For each valid
 * request, ask({ server, tool, description, arguments }) -> Promise<boolean>.
 * Returns { close() }.
 */
function createApprovalServer({ socket, servers, ask, onError = () => {} }) {
  const conns = new Set();
  const server = net.createServer((conn) => {
    conns.add(conn);
    conn.on('close', () => conns.delete(conn));
    conn.on('error', () => {});
    conn.setEncoding('utf8');
    let buf = '';
    const reply = (id, approved) => {
      if (!conn.destroyed) conn.write(JSON.stringify({ id, approved }) + '\n');
    };
    conn.on('data', (d) => {
      buf += d;
      if (buf.length > MAX_LINE) return conn.destroy();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const req = parseRequest(line);
        if (!req) continue;
        const name = Object.keys(servers).find((tok) => sameToken(tok, req.token));
        if (!name) {
          reply(req.id, false);
          continue;
        }
        Promise.resolve(ask({ server: servers[name], tool: req.tool, description: req.description, arguments: req.arguments }))
          .then((ok) => reply(req.id, ok === true), () => reply(req.id, false));
      }
    });
  });
  server.on('error', onError);
  server.listen(socket, () => {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(socket, 0o600);
      } catch { /* the folder is private anyway */ }
    }
  });
  return {
    close() {
      for (const c of conns) c.destroy();
      server.close();
    },
    listening: () => server.listening,
  };
}

/**
 * The proxy's side: asks once. approve: { socket, token }. Resolves to true only
 * on an explicit approval.
 */
function askApproval(approve, { id, tool, description, arguments: args }, { timeoutMs = APPROVAL_TIMEOUT_MS + 10000 } = {}) {
  return new Promise((resolve) => {
    if (!approve || typeof approve.socket !== 'string' || typeof approve.token !== 'string') return resolve(false);
    let done = false;
    let buf = '';
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const conn = net.connect(approve.socket, () => {
      conn.write(JSON.stringify({ token: approve.token, id, tool, description, arguments: args }) + '\n');
    });
    conn.setEncoding('utf8');
    conn.on('error', () => finish(false));
    conn.on('close', () => finish(false));
    conn.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        let m = null;
        try {
          m = JSON.parse(buf.slice(0, i));
        } catch { /* ignored */ }
        buf = buf.slice(i + 1);
        if (m && m.id === id) return finish(m.approved === true);
      }
    });
  });
}

module.exports = {
  APPROVAL_TIMEOUT_MS,
  isConfirmable,
  socketPath,
  newToken,
  argSummary,
  parseRequest,
  createApprovalServer,
  askApproval,
};
