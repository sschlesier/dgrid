#!/usr/bin/env node
// A fake ACP agent for the Rust tests and the E2E suite: speaks the protocol over stdin and
// stdout like a real adapter. `--mode <name>` picks the behavior and `--log <file>` records what
// it saw, one JSON object per line.
//
// Modes: reply (default), echo, no-reply, signin, crash-start, exit-mid, hang, permission,
// error, refusal, cut-off, noisy, child, tools. Every other mode ignores the MCP servers it is
// given.
//
// `tools` starts the MCP server `session/new` names, asks permission for each call and makes it.
// Its options: `--calls <json>` (a list of {name, arguments}; without it, list_collections of the
// database the question names as `LOOKUP <database>`), `--wording adapter|solid|none` (how the
// permission request is worded, `none` to ask no permission), `--then answer|hang|exit` (what follows the calls) and
// `--detach` (start the server outside the agent's process group), `--silent` (send no
// `tool_call` updates), `--native` (report a tool of the agent's own before the calls),
// `--report-only` (report the calls without making them), `--early` (answer without waiting for
// the results) and `--ask-on-cancel` (with `--then hang`, ask one more permission when told to
// stop).

import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const mode = option('--mode') ?? 'reply';
const logFile = option('--log');

if (args.includes('--version')) {
  console.log('fake-acp-agent 1.2.3');
  process.exit(0);
}

const log = (entry) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
};
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });
const update = (sessionId, text) =>
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });

const QUERY_REPLY = 'Try this:\n<dgrid-query>\ndb.users.find({ age: { $gt: 26 } })\n</dgrid-query>';

if (mode === 'crash-start') {
  console.error('fake agent: cannot start');
  process.exit(3);
}

if (mode === 'child') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {
    stdio: 'ignore',
  });
  log({ event: 'pids', agent: process.pid, child: child.pid });
}

log({ event: 'cwd', cwd: process.cwd() });
let sessionId = 'session-1';
let heldPrompt = null;
let mcpServers = [];
let onCancel = null;
let nextClientId = 1000;
const waiting = new Map();

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
    return;
  }
  log({ event: 'received', method: message.method, params: message.params });
  switch (message.method) {
    case 'initialize':
      reply(message.id, {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp-agent', version: '1.2.3' },
        agentCapabilities: {},
        authMethods: [],
      });
      break;
    case 'session/new':
      if (mode === 'signin') {
        fail(message.id, -32000, 'Authentication required');
      } else {
        mcpServers = message.params.mcpServers;
        reply(message.id, { sessionId });
      }
      break;
    case 'session/cancel':
      if (onCancel) {
        void onCancel();
        break;
      }
      if (heldPrompt !== null) {
        reply(heldPrompt, { stopReason: 'cancelled' });
        heldPrompt = null;
      }
      break;
    case 'session/prompt':
      void prompt(message);
      break;
    default:
      if (message.id !== undefined) fail(message.id, -32601, 'Method not found');
  }
});
lines.on('close', () => process.exit(0));

/** Start the server as a real agent does and speak MCP to it over its stdin and stdout. */
async function startMcpServer({ command, args: serverArgs, env }) {
  const server = spawn(command, serverArgs, {
    env: { ...process.env, ...Object.fromEntries(env.map((v) => [v.name, v.value])) },
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: args.includes('--detach'),
  });
  log({ event: 'mcp', pid: server.pid, command, args: serverArgs, env });
  const pending = new Map();
  let nextId = 0;
  createInterface({ input: server.stdout }).on('line', (line) => {
    const response = JSON.parse(line);
    pending.get(response.id)?.(response);
    pending.delete(response.id);
  });
  const call = (method, params) => {
    const id = ++nextId;
    const response = new Promise((resolve) => pending.set(id, resolve));
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  };
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const listed = await call('tools/list', {});
  log({ event: 'tools', tools: listed.result.tools });
  return call;
}

function permissionToolCall(wording, toolCallId, name, input) {
  const fullName = `mcp__dgrid__${name}`;
  if (wording === 'solid') return { toolCallId, title: fullName, kind: 'other' };
  // As claude-agent-acp 0.118.0 sends it.
  return {
    toolCallId,
    name: fullName,
    title: `dgrid: ${name}`,
    kind: 'other',
    rawInput: input,
    _meta: {
      claudeCode: { toolName: fullName, mcpServer: { name: 'dgrid', source: 'dynamic' } },
    },
  };
}

async function askPermission(toolCall) {
  const id = nextClientId++;
  const answer = new Promise((resolve) => waiting.set(id, resolve));
  send({
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall,
      options: [
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  const response = await answer;
  log({ event: 'permission-answer', result: response.result });
  return response.result.outcome.optionId === 'allow';
}

async function lookUp(message, text) {
  const callTool = await startMcpServer(mcpServers[0]);
  const database = /LOOKUP (\S+)/.exec(text)?.[1];
  const calls = option('--calls')
    ? JSON.parse(option('--calls'))
    : [{ name: 'list_collections', arguments: { database } }];
  const wording = option('--wording') ?? 'adapter';

  const report = (toolCall) =>
    send({
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } },
    });
  update(sessionId, 'Let me look. ');
  if (args.includes('--native')) report({ toolCallId: 'own', title: 'Think', kind: 'think' });
  const results = [];
  let number = 0;
  for (const { name, arguments: input } of calls) {
    const toolCallId = `call-${++number}`;
    const toolCall = permissionToolCall(wording, toolCallId, name, input);
    if (!args.includes('--silent')) report(toolCall);
    if (args.includes('--report-only')) continue;
    if (wording !== 'none' && !(await askPermission(toolCall))) continue;
    const answer = callTool('tools/call', { name, arguments: input });
    if (args.includes('--early')) {
      // Long enough for the call to reach the app.
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    const { result } = await answer;
    log({ event: 'result', result });
    results.push(result.content[0].text);
  }

  switch (option('--then')) {
    case 'hang':
      heldPrompt = message.id;
      if (args.includes('--ask-on-cancel')) {
        onCancel = async () => {
          await askPermission(permissionToolCall(wording, 'late', 'list_databases', {}));
          reply(message.id, { stopReason: 'cancelled' });
        };
      }
      log({ event: 'held' });
      return;
    case 'exit':
      process.exit(4);
      return;
    default:
      update(sessionId, `Found: ${results.join(' ')}`);
      reply(message.id, { stopReason: 'end_turn' });
  }
}

async function prompt(message) {
  const text = message.params.prompt.map((block) => block.text).join('\n---\n');
  switch (mode) {
    case 'tools':
      // An agent offered no server has nothing to look up with.
      if (mcpServers.length) return lookUp(message, text);
      update(sessionId, 'No tools');
      reply(message.id, { stopReason: 'end_turn' });
      return;
    case 'hang':
      heldPrompt = message.id;
      update(sessionId, 'thinking');
      return;
    case 'exit-mid':
      update(sessionId, 'half an ans');
      setTimeout(() => process.exit(4), 20);
      return;
    case 'no-reply':
      reply(message.id, { stopReason: 'end_turn' });
      return;
    case 'noisy':
      for (let i = 0; i < 40000; i++) process.stderr.write(`${'x'.repeat(100)}\n`);
      update(sessionId, 'quiet reply');
      reply(message.id, { stopReason: 'end_turn' });
      return;
    case 'cut-off':
      update(sessionId, 'SELECT * FROM');
      reply(message.id, { stopReason: 'max_tokens' });
      return;
    case 'refusal':
      update(sessionId, 'I cannot help with that');
      reply(message.id, { stopReason: 'refusal' });
      return;
    case 'error':
      fail(message.id, -32603, 'The model is overloaded');
      return;
    case 'echo':
      update(sessionId, text);
      reply(message.id, { stopReason: 'end_turn' });
      return;
    case 'permission': {
      const id = nextClientId++;
      const answer = new Promise((resolve) => waiting.set(id, resolve));
      send({
        id,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'call-1', title: 'Run rm' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      const response = await answer;
      log({ event: 'permission-answer', result: response.result });
      update(sessionId, `permission: ${JSON.stringify(response.result)}`);
      reply(message.id, { stopReason: 'end_turn' });
      return;
    }
    default:
      update(sessionId, QUERY_REPLY.slice(0, 10));
      update(sessionId, QUERY_REPLY.slice(10));
      reply(message.id, { stopReason: 'end_turn' });
  }
}
