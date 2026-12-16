#!/usr/bin/env node
// A fake ACP agent for the Rust tests and the E2E suite: speaks the protocol over stdin and
// stdout like a real adapter. `--mode <name>` picks the behavior and `--log <file>` records what
// it saw, one JSON object per line.
//
// Modes: reply (default), echo, no-reply, signin, crash-start, exit-mid, hang, permission,
// error, refusal, cut-off, noisy, child.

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
        reply(message.id, { sessionId });
      }
      break;
    case 'session/cancel':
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

async function prompt(message) {
  const text = message.params.prompt.map((block) => block.text).join('\n---\n');
  switch (mode) {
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
