'use strict';
// Fake remote MCP server, for the tests: the same six tools as fake-mcp.js,
// over Streamable HTTP (POST /mcp, answers as JSON or as events) and over the
// former HTTP+SSE transport (GET /sse, POST /messages). With a token, every
// request without "Authorization: Bearer <token>" gets a 401.
// start({ token, events }) -> Promise<{ url, sseUrl, seen, close() }>
const http = require('http');

const tools = [
  { name: 'search_notes', description: 'Search the notes of a client', annotations: { readOnlyHint: true } },
  { name: 'get_note', description: 'Read one note' },
  { name: 'list_clients', description: 'List the clients' },
  { name: 'create_note', description: 'Create a note' },
  { name: 'delete_note', description: 'Delete a note', annotations: { destructiveHint: true } },
  { name: 'propose_note', description: 'Propose a note', annotations: { readOnlyHint: false, destructiveHint: false } },
];

function answer(m, session) {
  if (m.id === undefined) return null;
  const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-http', version: '1' } });
  if (m.method === 'tools/list') return reply({ tools });
  if (m.method === 'tools/call') return reply({ content: [{ type: 'text', text: `called ${m.params.name} remotely (session ${session})` }] });
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } };
}

function start({ token = null, events = false } = {}) {
  const seen = []; // { method, path, session, auth, rpc }
  const streams = new Map(); // former transport: session -> response
  let sessions = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const auth = req.headers.authorization || null;
    const sid = req.headers['mcp-session-id'] || u.searchParams.get('session') || null;
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let rpc = null;
      try {
        rpc = body ? JSON.parse(body) : null;
      } catch { /* not JSON */ }
      seen.push({ method: req.method, path: u.pathname, session: sid, auth, rpc, version: req.headers['mcp-protocol-version'] || null });
      if (token && auth !== `Bearer ${token}`) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
        return res.end();
      }
      if (u.pathname === '/mcp' && req.method === 'POST') {
        let session = sid;
        if (rpc && rpc.method === 'initialize') session = `s${++sessions}`;
        else if (!session) {
          res.writeHead(400);
          return res.end();
        }
        const a = answer(rpc, session);
        if (!a) {
          res.writeHead(202, { 'Mcp-Session-Id': session });
          return res.end();
        }
        if (events) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': session });
          return res.end(`event: message\ndata: ${JSON.stringify(a)}\n\n`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': session });
        return res.end(JSON.stringify(a));
      }
      if (u.pathname === '/mcp' && req.method === 'DELETE') {
        res.writeHead(200);
        return res.end();
      }
      if (u.pathname === '/sse' && req.method === 'GET') {
        const session = `l${++sessions}`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: endpoint\ndata: /messages?session=${session}\n\n`);
        streams.set(session, res);
        res.on('close', () => streams.delete(session));
        return;
      }
      if (u.pathname === '/messages' && req.method === 'POST') {
        const stream = streams.get(sid);
        if (!stream) {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(202);
        res.end();
        const a = answer(rpc, sid);
        if (a) stream.write(`event: message\ndata: ${JSON.stringify(a)}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        url: `${base}/mcp`,
        sseUrl: `${base}/sse`,
        seen,
        close() {
          for (const r of streams.values()) r.end();
          server.closeAllConnections();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

module.exports = { start, tools };
