'use strict';
// Fake MCP server (stdio, one JSON-RPC message per line), for the tests: six
// tools, some read-only. tools/call answers with the tool name and FAKE_SECRET.
const tools = [
  { name: 'search_notes', description: 'Search the notes of a client', annotations: { readOnlyHint: true } },
  { name: 'get_note', description: 'Read one note' },
  { name: 'list_clients', description: 'List the clients' },
  { name: 'create_note', description: 'Create a note' },
  { name: 'delete_note', description: 'Delete a note', annotations: { destructiveHint: true } },
  { name: 'propose_note', description: 'Propose a note', annotations: { readOnlyHint: false, destructiveHint: false } },
];
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
    if (m.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
    else if (m.method === 'tools/list') reply({ tools });
    else if (m.method === 'tools/call') reply({ content: [{ type: 'text', text: 'called ' + m.params.name + (process.env.FAKE_SECRET ? ' secret=' + process.env.FAKE_SECRET : '') }] });
  }
});
