'use strict';
// Aska's own MCP servers, added, changed and removed from its MCP page, and the
// servers of the CLIs and apps hidden from Aska. One private file in the
// configuration folder, mcp.json, in the format of the CLI configs:
//   {
//     "servers": {
//       "notes":  { "description": "…", "command": "node", "args": ["notes.js"], "env": { "KEY": "…" }, "cwd": "/…" },
//       "remote": { "type": "http", "url": "https://…/mcp", "headers": { "Authorization": "Bearer ${KEY}" } }
//     },
//     "hidden": ["claude:notion", "app:hark"]
//   }
// The values of "env" and "headers" (often keys) never go to the window: the
// form gets their names, and a value left empty keeps the one saved.
// Independent of Electron.

const path = require('path');
const { readOwnedJson, writePrivate } = require('./security');
const { slug, normalizeEntry } = require('./mcp');
const { t } = require('../i18n');

const MAX_OWN = 50;
const MAX_HIDDEN = 200;
const MAX_VARS = 50;
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const RESERVED_HEADERS = new Set(['accept', 'content-type', 'content-length', 'host', 'mcp-session-id', 'mcp-protocol-version', 'connection', 'transfer-encoding']);
const TRANSPORTS = ['auto', 'http', 'sse'];

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => (typeof v === 'string' && !v.includes('\0') ? v.trim().slice(0, max) : '');

/** { servers: { name: raw }, hidden: [key] }, with { error } when the file cannot be used. */
function load(file, readJson = readOwnedJson) {
  const r = readJson(file);
  const out = { servers: {}, hidden: [] };
  if (r.error) return { ...out, error: r.error };
  if (!isObj(r.data)) return out;
  if (isObj(r.data.servers)) {
    for (const [name, raw] of Object.entries(r.data.servers).slice(0, MAX_OWN)) if (isObj(raw)) out.servers[name] = raw;
  }
  if (Array.isArray(r.data.hidden)) out.hidden = [...new Set(r.data.hidden.filter((k) => typeof k === 'string' && k.length <= 200))].slice(0, MAX_HIDDEN);
  return out;
}

function save(file, data) {
  writePrivate(file, JSON.stringify({ servers: data.servers, hidden: data.hidden }, null, 2) + '\n');
}

/** The saved server named `name` (case of the name ignored), or null. */
function findName(data, name) {
  const key = Object.keys(data.servers).find((k) => k === name) || Object.keys(data.servers).find((k) => slug(k) === slug(name));
  return key === undefined ? null : key;
}

/** A saved server as the form shows it: no value of env or headers, only their names. */
function toForm(name, raw) {
  const remote = typeof raw.url === 'string';
  const names = (m) => (isObj(m) ? Object.keys(m) : []);
  return {
    original: name,
    name,
    description: str(raw.description, 200),
    type: remote ? 'remote' : 'local',
    command: remote ? '' : str(raw.command, 1024),
    args: remote || !Array.isArray(raw.args) ? [] : raw.args.filter((a) => typeof a === 'string'),
    cwd: remote ? '' : str(raw.cwd, 1024),
    env: remote ? [] : names(raw.env).map((key) => ({ key, value: null })),
    url: remote ? str(raw.url, 2048) : '',
    transport: remote ? (raw.type === 'sse' ? 'sse' : raw.type === 'http' ? 'http' : 'auto') : 'auto',
    headers: remote ? names(raw.headers).map((key) => ({ key, value: null })) : [],
  };
}

/**
 * Checks what the form sends and builds the entry to save.
 *   input: { original, name, description, type, command, args, cwd, env: [{ key, value }], url, transport, headers: [{ key, value }] }
 *   (value null: keep the value saved for that key)
 *   taken: ids of the other servers (a name may not take one)
 * Returns { name, raw } or { errors: { field: message } }.
 */
function validate(input, data, { taken = new Set() } = {}) {
  const errors = {};
  if (!isObj(input)) return { errors: { _: t('mcpForm.invalid') } };
  const original = typeof input.original === 'string' ? findName(data, input.original) : null;
  if (typeof input.original === 'string' && original === null) return { errors: { _: t('mcp.unknown', { name: String(input.original).slice(0, 60) }) } };
  const before = original !== null ? data.servers[original] : {};

  const name = str(input.name, 64);
  const id = slug(name);
  if (!name) errors.name = t('mcpForm.nameRequired');
  else if (!id || /[\r\n]/.test(name)) errors.name = t('mcpForm.nameInvalid');
  else {
    const same = Object.keys(data.servers).find((k) => k !== original && slug(k) === id);
    if (same !== undefined || taken.has(id)) errors.name = t('mcpForm.nameTaken', { name });
  }
  if (original === null && Object.keys(data.servers).length >= MAX_OWN) errors._ = t('mcpForm.tooMany', { max: MAX_OWN });

  // env / headers: [{ key, value }], value null keeping the saved one.
  const pairs = (list, field, keyOk, saved) => {
    const out = {};
    if (!Array.isArray(list)) return out;
    if (list.length > MAX_VARS) {
      errors[field] = t('mcpForm.tooManyVars', { max: MAX_VARS });
      return out;
    }
    for (const p of list) {
      if (!isObj(p)) continue;
      const key = typeof p.key === 'string' ? p.key.trim() : '';
      if (!key && (p.value === null || p.value === '')) continue; // empty row
      if (!keyOk(key)) {
        errors[field] = t(field === 'env' ? 'mcpForm.envInvalid' : 'mcpForm.headerInvalid', { key: key.slice(0, 60) || '…' });
        continue;
      }
      if (key in out) {
        errors[field] = t('mcpForm.duplicate', { key });
        continue;
      }
      if (p.value === null) {
        if (isObj(saved) && typeof saved[key] === 'string') out[key] = saved[key];
        else errors[field] = t('mcpForm.valueRequired', { key });
        continue;
      }
      if (typeof p.value !== 'string' || /[\0]/.test(p.value) || (field === 'headers' && /[\r\n]/.test(p.value)) || p.value.length > 8192) {
        errors[field] = t('mcpForm.valueInvalid', { key });
        continue;
      }
      out[key] = p.value;
    }
    return out;
  };

  const raw = {};
  const description = str(input.description, 200);
  if (description) raw.description = description;
  if (input.type === 'remote') {
    const url = str(input.url, 2048);
    let ok = false;
    try {
      ok = /^https?:$/.test(new URL(url).protocol);
    } catch { /* invalid */ }
    if (!ok) errors.url = t('mcpForm.urlInvalid');
    raw.type = TRANSPORTS.includes(input.transport) && input.transport !== 'auto' ? input.transport : undefined;
    if (!raw.type) delete raw.type;
    raw.url = url;
    const headers = pairs(input.headers, 'headers', (k) => HEADER_RE.test(k) && !RESERVED_HEADERS.has(k.toLowerCase()), before.headers);
    if (Object.keys(headers).length) raw.headers = headers;
  } else if (input.type === 'local') {
    const command = str(input.command, 1024);
    if (!command) errors.command = t('mcpForm.commandRequired');
    raw.command = command;
    const args = Array.isArray(input.args) ? input.args.filter((a) => typeof a === 'string' && !a.includes('\0')) : [];
    if (args.length > 200) errors.args = t('mcpForm.tooManyArgs', { max: 200 });
    raw.args = args.slice(0, 200);
    const env = pairs(input.env, 'env', (k) => VAR_RE.test(k), before.env);
    if (Object.keys(env).length) raw.env = env;
    const cwd = str(input.cwd, 1024);
    if (cwd && !path.isAbsolute(cwd)) errors.cwd = t('mcpForm.cwdInvalid');
    if (cwd) raw.cwd = cwd;
  } else errors.type = t('mcpForm.invalid');

  if (!Object.keys(errors).length && !normalizeEntry(name, raw, 'aska')) errors._ = t('mcpForm.invalid');
  return Object.keys(errors).length ? { errors } : { name, raw, original };
}

/** Saves a checked entry (renamed if needed): the new data. */
function put(data, { name, raw, original }) {
  const servers = {};
  // Same place in the list when changed.
  for (const [k, v] of Object.entries(data.servers)) {
    if (k === original) servers[name] = raw;
    else servers[k] = v;
  }
  if (original === null || original === undefined) servers[name] = raw;
  return { ...data, servers };
}

function remove(data, name) {
  const servers = { ...data.servers };
  delete servers[name];
  return { ...data, servers };
}

function setHidden(data, keys, hidden) {
  const set = new Set(data.hidden);
  for (const k of keys) {
    if (hidden) set.add(k);
    else set.delete(k);
  }
  return { ...data, hidden: [...set].slice(0, MAX_HIDDEN) };
}

/**
 * A copy, among Aska's servers, of a server found in a CLI or an app, to change
 * it from Aska: same name, same command or URL, same env or headers. The rest
 * of a CLI's entry (its own options) is left out.
 */
function copyEntry(server) {
  const raw = {};
  if (server.description) raw.description = server.description;
  if (server.transport === 'stdio') {
    raw.command = server.command;
    raw.args = [...server.args];
    if (Object.keys(server.env || {}).length) raw.env = { ...server.env };
    if (server.cwd) raw.cwd = server.cwd;
  } else {
    if (server.transport !== 'auto') raw.type = server.transport;
    raw.url = server.url;
    const headers = { ...(server.headers || {}) };
    for (const [k, v] of Object.entries(server.envHeaders || {})) headers[k] = '${' + v + '}';
    if (server.bearerEnv) headers.Authorization = 'Bearer ${' + server.bearerEnv + '}';
    if (Object.keys(headers).length) raw.headers = headers;
  }
  return raw;
}

module.exports = { load, save, findName, toForm, validate, put, remove, setHidden, copyEntry, MAX_OWN };
