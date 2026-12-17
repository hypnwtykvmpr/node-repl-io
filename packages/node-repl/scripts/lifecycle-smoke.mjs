/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Verifies the managed server and its kernel child shut down when the MCP host
// closes stdin — the way a stdio host signals exit. Run after `npm run build`.
//
// The teardown proof does not depend on pgrep, tasklist, WMI or CIM. A cell in
// the kernel child connects to a TCP listener this script owns and keeps the
// socket open. The child is therefore observable twice: while it is live, the
// managed `process_tree` tool reports it as a verified child of the server, and
// when the child process ends, the operating system closes its socket and this
// script sees that close. A rejected cell never opens the socket, and a kernel
// that outlives the server never closes it, so neither case can pass.
//
// `--held-peer` is the negative control and it must exit nonzero. The script
// opens a connection of its own, whose peer it deliberately keeps open, leaves
// stdin open so the kernel survives, and then runs the real teardown check. The
// check must report the kernel as not reaped, and the process must still finish
// inside CLEANUP_BOUND_MS: cleanup destroys the accepted sockets before it
// closes the listener, because closing a listening server waits for every
// accepted socket, and waiting on the socket of a surviving kernel would hang.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';

// Replies no longer carry structuredContent (S17b); the envelope is rebuilt
// from the text blocks in the built module, so this smoke reads it the same
// way every other consumer does.
import { envelopeFromReply } from '../dist/io/mcp-response.js';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'experimental.js');
const heldPeerControl = process.argv.includes('--held-peer');

const REPLY_TIMEOUT_MS = 20_000;
const TEARDOWN_TIMEOUT_MS = 10_000;
const CONTROL_WAIT_MS = 2_000;
const CLEANUP_BOUND_MS = 5_000;

let failures = 0;
const check = (label, cond, detail) => {
  console.log(
    `${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`,
  );
  if (!cond) failures++;
};

const requestId = () =>
  `r1.${Date.now()}.${Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join('')}`;

/** One TCP listener this script owns and the kernel child connects to. */
const witness = net.createServer();
const witnessState = { connected: 0, closed: 0 };
const accepted = new Set();
witness.on('connection', (socket) => {
  witnessState.connected += 1;
  accepted.add(socket);
  socket.on('close', () => {
    accepted.delete(socket);
    witnessState.closed += 1;
  });
  socket.on('error', () => undefined);
  socket.resume();
});
await new Promise((resolve, reject) => {
  witness.once('error', reject);
  witness.listen(0, '127.0.0.1', resolve);
});
const port = witness.address().port;

// An isolated state directory keeps this run off the installation journal a
// live hub or another test process owns.
const scratch = await fs.mkdtemp(
  path.join(os.tmpdir(), 'node-repl-lifecycle-state-'),
);

const server = spawn(process.execPath, [entry], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: path.join(here, '..'),
  windowsHide: true,
  env: {
    ...process.env,
    // Let the managed entry create its own user-owned state root.
    NODE_REPL_IO_STATE_DIR: path.join(scratch, 'state'),
    NODE_REPL_DESKTOP_LOCK_ROOT: path.join(scratch, 'desktop-lock'),
  },
});

// Installed before anything can close stdin; its deadline is applied where it
// is awaited, so the setup time above cannot expire it early.
const serverExited = new Promise((resolve) => {
  server.once('exit', () => resolve(true));
});

const pending = new Map();
let buffer = '';
server.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const settle = pending.get(message.id);
    if (settle === undefined) continue;
    pending.delete(message.id);
    settle(message);
  }
});

let nextId = 1;
const rpc = (method, params, timeoutMs = REPLY_TIMEOUT_MS) => {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`no reply to ${method} within ${timeoutMs} ms`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error !== undefined) {
        reject(
          new Error(
            `${method} failed: ${message.error.code ?? ''} ${message.error.message ?? ''}`,
          ),
        );
        return;
      }
      resolve(message.result);
    });
    server.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
    );
  });
};

const notify = (method) =>
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');

/** MCP invokes a tool through tools/call, not by the tool name as a method. */
const callTool = async (name, args) => {
  const reply = await rpc('tools/call', { name, arguments: args });
  return envelopeFromReply(reply);
};

/** True when every witness connection that opened has also closed. */
const waitForClose = async (timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (
    witnessState.connected === 0 ||
    witnessState.closed < witnessState.connected
  ) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Setup checks that must pass before a control result can mean anything. */
let setupOk = false;
let teardownReaped = null;
let cleanupMs = null;

try {
  await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'lifecycle', version: '1' },
  });
  notify('notifications/initialized');

  const opened = await callTool('session_open', {
    requestId: requestId(),
    cwd: path.join(here, '..'),
  });
  check(
    'session opened',
    opened?.ok === true,
    `${opened?.error?.code ?? 'ok'}`,
  );
  if (opened?.ok !== true) throw new Error('no session to drive');
  const session = opened.result.handle;

  const cell = await callTool('js', {
    session,
    requestId: requestId(),
    code: `const witness = await import('node:net');
await new Promise((resolve, reject) => {
  const socket = witness.connect(${port}, '127.0.0.1', resolve);
  socket.on('error', reject);
  globalThis.__lifecycleWitness = socket;
});
nodeRepl.write('witness=connected');`,
  });
  check(
    'cell ran in the kernel',
    cell?.ok === true &&
      cell.result?.terminal === 'succeeded' &&
      String(cell.result?.text ?? '').includes('witness=connected'),
    cell?.ok === true
      ? `terminal=${cell.result?.terminal}`
      : `${cell?.error?.code}: ${cell?.error?.message}`,
  );

  // A refused cell never opens the socket, so this is the positive control.
  const connected = await (async () => {
    const deadline = Date.now() + REPLY_TIMEOUT_MS;
    while (witnessState.connected === 0 && Date.now() < deadline)
      await sleep(50);
    return witnessState.connected > 0;
  })();
  check(
    'kernel child holds the witness',
    connected,
    `connections=${witnessState.connected}`,
  );

  const tree = await callTool('process_tree', { rootPid: server.pid });
  const children = (tree?.ok === true ? tree.result.nodes : [])
    .filter((node) => node.parentPid === server.pid)
    .filter(
      (node) => node.parentLink === 'verified' || node.parentLink === 'root',
    );
  check(
    'process_tree reports the kernel child',
    children.length > 0,
    children.length > 0
      ? children.map((node) => `${node.pid}@${node.createdAt}`).join(',')
      : `${tree?.error?.code ?? 'no child'} for server ${server.pid}`,
  );

  setupOk = failures === 0;

  if (heldPeerControl) {
    // A peer this script holds open, so cleanup always faces a live endpoint
    // whatever the kernel does, and stdin stays open so the kernel survives.
    const held = net.connect(port, '127.0.0.1');
    held.on('error', () => undefined);
    await new Promise((resolve) => held.once('connect', resolve));
    await sleep(100);
    teardownReaped = await waitForClose(CONTROL_WAIT_MS);
    check(
      'control keeps the kernel unreaped',
      teardownReaped === false,
      `reaped=${String(teardownReaped)}`,
    );
  } else {
    server.stdin.end();
    const exited = await Promise.race([
      serverExited,
      sleep(TEARDOWN_TIMEOUT_MS).then(() => false),
    ]);
    check('server exits on stdin EOF', exited);
    teardownReaped = await waitForClose(TEARDOWN_TIMEOUT_MS);
    check(
      'kernel child reaped',
      teardownReaped,
      `connections=${witnessState.connected}`,
    );
  }
} catch (error) {
  check(String(error?.message ?? error), false);
} finally {
  // The verdict is fixed here. Cleanup must not wait on a peer that a failing
  // kernel, or this control, deliberately keeps open: destroy the accepted
  // sockets first, then close the listener.
  const verdictFailures = failures;
  const cleanupStartedAt = Date.now();
  if (server.exitCode === null && server.signalCode === null)
    server.kill('SIGKILL');
  for (const socket of accepted) socket.destroy();
  accepted.clear();
  await Promise.race([
    new Promise((resolve) => witness.close(resolve)),
    sleep(2_000),
  ]);
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  cleanupMs = Date.now() - cleanupStartedAt;
  failures = verdictFailures;
}

if (heldPeerControl) {
  // This mode must never look green: the kernel was left running on purpose.
  const control =
    setupOk && teardownReaped === false && cleanupMs <= CLEANUP_BOUND_MS;
  console.log(
    control
      ? `\nHELD-PEER CONTROL PASSED (cleanup ${cleanupMs} ms, exit 1 as required)`
      : `\nHELD-PEER CONTROL FAILED (setupOk=${String(setupOk)} reaped=${String(teardownReaped)} cleanupMs=${cleanupMs})`,
  );
  process.exit(1);
}

console.log(
  failures === 0
    ? `\nLIFECYCLE SMOKE PASSED (cleanup ${cleanupMs} ms)`
    : `\n${failures} FAILED (cleanup ${cleanupMs} ms)`,
);
process.exit(failures === 0 ? 0 : 1);
