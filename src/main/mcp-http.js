'use strict';
// MCP client side of a remote server (a URL rather than a command), for the
// proxy (mcp-proxy.js) and for reading a server's tools (listTools in mcp.js).
// Two transports:
// - Streamable HTTP (the current one): each message is POSTed; the answer comes
//   back as JSON or as a stream of events (text/event-stream). The server may
//   give a session id at initialize, sent back with every message after;
// - HTTP+SSE (the former one, "type": "sse"): a GET opens a stream of events;
//   its first event names the URL the messages are POSTed to, and the answers
//   come on the stream.
// A server whose type is not given is tried with Streamable HTTP, then with
// HTTP+SSE if it refuses the first message (404 or 405), as the MCP spec asks.
//
// The headers (often a key: "Authorization: Bearer …") are only sent to the
// server's own origin: no redirect is followed, and an HTTP+SSE server cannot
// name a message URL on another origin.
// A server that asks for a sign-in (OAuth) answers 401: the CLIs keep their
// sign-ins to themselves, so such a server needs a token given in its headers.
// Independent of Electron.

const PROTOCOL = '2025-06-18';
const MAX_BODY = 32 * 1024 * 1024;
const HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
// Headers the transport sets itself.
const RESERVED = new Set(['accept', 'content-type', 'content-length', 'host', 'mcp-session-id', 'mcp-protocol-version', 'connection', 'transfer-encoding']);

/** "${VAR}" and "${VAR:-default}" in a header value, from the environment (as Claude Code does). */
function expandVars(value, env = process.env) {
  return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k, def) => {
    const v = env[k];
    return v !== undefined && v !== '' ? v : def !== undefined ? def : '';
  });
}

/**
 * The headers of a remote server, ready to send: { headers } or { error }.
 * server: { headers, envHeaders: { header: VAR }, bearerEnv: VAR } (see normalizeEntry).
 */
function resolveHeaders(server, env = process.env) {
  const out = {};
  const missing = [];
  const set = (k, v) => {
    if (!HEADER_RE.test(k) || RESERVED.has(k.toLowerCase())) return;
    const s = String(v);
    if (/[\r\n\0]/.test(s)) return;
    out[k] = s;
  };
  for (const [k, v] of Object.entries(server.headers || {})) set(k, expandVars(v, env));
  for (const [k, name] of Object.entries(server.envHeaders || {})) {
    if (env[name]) set(k, env[name]);
    else missing.push(name);
  }
  if (server.bearerEnv) {
    if (env[server.bearerEnv]) set('Authorization', `Bearer ${env[server.bearerEnv]}`);
    else missing.push(server.bearerEnv);
  }
  return { headers: out, missing };
}

/** Reads a text/event-stream body; calls onEvent({ event, data }) for each event. */
async function readEvents(body, onEvent) {
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data = [];
  let size = 0;
  const line = (l) => {
    if (l === '') {
      if (data.length) onEvent({ event: event || 'message', data: data.join('\n') });
      event = '';
      data = [];
      return;
    }
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? '' : l.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('answer too large');
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r\n|\r|\n/)) >= 0) {
      const sep = buf[i] === '\r' && buf[i + 1] === '\n' ? 2 : 1;
      line(buf.slice(0, i));
      buf = buf.slice(i + sep);
    }
  }
  buf += decoder.decode();
  if (buf) line(buf);
  line('');
}

async function readJson(res) {
  const text = await res.text();
  if (text.length > MAX_BODY) throw new Error('answer too large');
  return text.trim() ? JSON.parse(text) : null;
}

/** Short reason of a refused request, for the agent and the UI. */
function httpReason(res, url) {
  if (res.status === 401 || res.status === 403) {
    return `HTTP ${res.status}: ${new URL(url).host} asks for a sign-in. Aska cannot use the sign-in a CLI made (OAuth): give the server a token in the "headers" of its config.`;
  }
  return `HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''} from ${new URL(url).host}`;
}

/**
 * Connects to a remote MCP server.
 *   opts: { url, headers, transport: 'http' | 'sse' | 'auto', onMessage(msg), onClose(error), fetchFn }
 * Returns { send(msg) -> Promise, close() -> Promise }.
 * A request the server refuses (HTTP error, network) is answered to onMessage
 * with a JSON-RPC error, so the client always gets an answer.
 */
function connect({ url, headers = {}, transport = 'auto', onMessage, onClose = () => {}, fetchFn = globalThis.fetch }) {
  const origin = new URL(url).origin;
  let mode = transport === 'sse' ? 'sse' : 'http';
  let session = null;
  let version = null;
  let closed = false;
  let ready = null; // Streamable HTTP: the first message (initialize) goes alone
  const aborter = new AbortController();
  // HTTP+SSE: the stream, and the URL the messages go to once it is known.
  let endpoint = null;
  let opening = null;

  const failed = (msg, reason) => {
    if (msg && msg.id !== undefined && msg.method) onMessage({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: reason } });
  };
  const deliver = (m) => {
    if (m && typeof m === 'object' && m.id !== undefined && m.result && typeof m.result.protocolVersion === 'string') version = m.result.protocolVersion;
    onMessage(m);
  };
  const deliverAll = (m) => {
    for (const x of Array.isArray(m) ? m : [m]) if (x && typeof x === 'object') deliver(x);
  };
  const base = (extra) => ({
    ...headers,
    ...(session ? { 'Mcp-Session-Id': session } : {}),
    ...(version ? { 'MCP-Protocol-Version': version } : {}),
    ...extra,
  });

  // ----- HTTP+SSE (former transport) -----
  function openStream() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      (async () => {
        const res = await fetchFn(url, { method: 'GET', headers: base({ Accept: 'text/event-stream' }), redirect: 'error', signal: aborter.signal });
        if (!res.ok) throw new Error(httpReason(res, url));
        await readEvents(res.body, ({ event, data }) => {
          if (event === 'endpoint') {
            let u;
            try {
              u = new URL(data.trim(), url);
            } catch {
              return reject(new Error('the server named an invalid message URL'));
            }
            if (u.origin !== origin) return reject(new Error('the server named a message URL on another origin'));
            endpoint = u.href;
            resolve();
          } else if (event === 'message') {
            try {
              deliverAll(JSON.parse(data));
            } catch { /* not JSON: ignored */ }
          }
        });
        throw new Error('the server closed the stream');
      })().catch((e) => {
        reject(e);
        if (!closed) {
          closed = true;
          onClose(e.name === 'AbortError' ? null : e);
        }
      });
    });
    return opening;
  }

  async function sendSse(msg) {
    await openStream();
    const res = await fetchFn(endpoint, { method: 'POST', headers: base({ 'Content-Type': 'application/json' }), body: JSON.stringify(msg), redirect: 'error', signal: aborter.signal });
    if (!res.ok) throw new Error(httpReason(res, endpoint));
    await res.arrayBuffer().catch(() => {}); // the answer comes on the stream
  }

  // ----- Streamable HTTP -----
  async function sendHttp(msg) {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: base({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }),
      body: JSON.stringify(msg),
      redirect: 'error',
      signal: aborter.signal,
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid && /^[\x21-\x7e]{1,256}$/.test(sid)) session = sid;
    if (!res.ok) {
      const e = new Error(httpReason(res, url));
      e.status = res.status;
      throw e;
    }
    if (res.status === 202 || res.status === 204) return;
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (type.includes('text/event-stream')) {
      await readEvents(res.body, ({ event, data }) => {
        if (event !== 'message') return;
        try {
          deliverAll(JSON.parse(data));
        } catch { /* not JSON: ignored */ }
      });
    } else {
      const body = await readJson(res);
      if (body) deliverAll(body);
    }
  }

  async function send(msg) {
    if (closed) return failed(msg, 'the connection to the server is closed');
    try {
      if (mode === 'sse') return await sendSse(msg);
      if (ready) await ready;
      const first = !ready;
      const p = sendHttp(msg);
      if (first) ready = p.catch(() => {});
      try {
        await p;
      } catch (e) {
        // Not a Streamable HTTP server: the former transport, if the type was not given.
        if (first && transport === 'auto' && (e.status === 404 || e.status === 405)) {
          mode = 'sse';
          return await sendSse(msg);
        }
        throw e;
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
      const reason = e.cause && e.cause.message ? `${e.message} (${e.cause.message})` : e.message;
      failed(msg, reason);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    aborter.abort();
    // Ends the session on the server, as the spec asks (it may not care).
    if (mode === 'http' && session) {
      await fetchFn(url, { method: 'DELETE', headers: base({}), redirect: 'error', signal: AbortSignal.timeout(3000) }).catch(() => {});
    }
  }

  return { send, close };
}

module.exports = { connect, resolveHeaders, expandVars, readEvents, PROTOCOL };
