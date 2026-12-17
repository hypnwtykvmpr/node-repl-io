/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// Reset gate (QA-08) unit tests over a mock MCP client, registered as a
// Vitest suite (vitest.config.ts collects scripts/*.test.mjs). The mock
// emulates a cell whose globalThis bindings either survive reset (defective
// server), are cleared (correct server), or never persist between calls at
// all (fresh-kernel regression); the scenarios pin that the gate cannot pass
// vacuously the way the old `typeof x` check did.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  proveResetGate,
  resetGatePayloadText,
  resetGatePlantCode,
  resetGateReadbackCode,
  resetGateAbsenceCode,
} from './reset-gate.mjs';

// A mock client executing the gate's code snippets against a real object as
// the cell global. kernelBehavior: 'clears' (correct server), 'keeps' (reset
// is a no-op) or 'fresh' (every js call evaluates in a new kernel - the
// regression the separate readback cell exists to catch). plantFails
// simulates a server that errors the plant call.
// The real kernel emits fresh CUA runtime documentation as ordinary text on
// the first cell of every fresh kernel (src/runtime/kernel.mjs preload).
const PRELUDE = 'cua runtime documentation\n# Computer Use\n';

function mockClient({
  kernelBehavior = 'clears',
  plantFails = false,
  framing = false,
  junkAfterReset = false,
  prelude = true,
} = {}) {
  const persistent = {};
  let preludePending = prelude;
  let written = '';
  const nodeRepl = {
    write: (s) => {
      written = String(s);
    },
  };
  const evaluate = (code) => {
    written = '';
    const cell = kernelBehavior === 'fresh' ? {} : persistent;
    const fn = new Function('globalThis', 'nodeRepl', code);
    fn(cell, nodeRepl);
    return written;
  };
  const calls = [];
  let plantSeen = false;
  return {
    calls,
    async callTool({ name, arguments: args }) {
      calls.push(name);
      if (name === 'js_reset') {
        if (kernelBehavior === 'clears') {
          for (const key of Object.keys(persistent)) delete persistent[key];
        }
        preludePending = prelude;
        return { content: [{ type: 'text', text: 'reset' }] };
      }
      if (plantFails && !plantSeen) {
        plantSeen = true;
        return { isError: true, content: [{ type: 'text', text: 'boom' }] };
      }
      try {
        const out = evaluate(args.code);
        let text = String(out ?? '');
        if (preludePending) {
          text = PRELUDE + text;
          preludePending = false;
        }
        if (junkAfterReset && args.code.includes('probe:')) {
          text = `diagnostic: reset completed
${text}`;
        }
        // Every real JavaScript reply ends with this status block
        // (src/io/mcp-response.ts); the gate must not read it as payload.
        const content = [
          { type: 'text', text },
          {
            type: 'text',
            text: `JavaScript succeeded. Execution: e-${calls.length}; request: r1.${calls.length}; session: managed; generation: 1.`,
          },
        ];
        if (framing) {
          content.unshift({
            type: 'text',
            text: 'metadata framing',
            _meta: { 'node-repl/response-metadata': {} },
          });
        }
        return { content };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(error) }],
        };
      }
    },
  };
}

test('gate passes with the real first-cell prelude present (priming control)', async () => {
  const client = mockClient({ kernelBehavior: 'clears' });
  await proveResetGate(client, 'unique-marker-1');
  assert.deepEqual(client.calls, ['js', 'js', 'js_reset', 'js', 'js']);
});

test('negative fixture: a failed plant fails the gate', async () => {
  const client = mockClient({ plantFails: true });
  await assert.rejects(
    proveResetGate(client, 'unique-marker-2'),
    /plant call failed/,
  );
});

test('negative fixture: a fresh kernel per call fails the gate', async () => {
  // The regression the separate readback cell exists for: a server that
  // hands every call a fresh kernel never lets the observation cell see the
  // plant, so the gate must fail even though reset "works".
  const client = mockClient({ kernelBehavior: 'fresh' });
  await assert.rejects(
    proveResetGate(client, 'unique-marker-3'),
    /plant failed/,
  );
});

test('negative fixture: a no-op reset fails the gate', async () => {
  const client = mockClient({ kernelBehavior: 'keeps' });
  await assert.rejects(
    proveResetGate(client, 'unique-marker-4'),
    /absence probe failed|still carries/,
  );
});

test('exactness: framing metadata is stripped and the pass still holds', async () => {
  const client = mockClient({ kernelBehavior: 'clears', framing: true });
  await proveResetGate(client, 'unique-marker-6');
});

test('exactness: diagnostics around the absence payload fail the gate', async () => {
  // A reply that merely CONTAINS probe:absent among other lines is not the
  // exact observation; substring matching would pass it.
  const client = mockClient({ kernelBehavior: 'clears', junkAfterReset: true });
  await assert.rejects(
    proveResetGate(client, 'unique-marker-7'),
    /absence probe failed/,
  );
});

test('payload reader strips only metadata-marked blocks and the status block', () => {
  const reply = {
    content: [
      {
        type: 'text',
        text: 'framing',
        _meta: { 'node-repl/response-clock': {} },
      },
      { type: 'text', text: 'probe:absent' },
      {
        type: 'text',
        text: 'JavaScript succeeded. Execution: 6b8381b1-42db-42ed-a966-7cde878cc9de; request: r1.179; session: managed; generation: 2.',
      },
    ],
  };
  assert.equal(resetGatePayloadText(reply), 'probe:absent');
  // Every terminal state the server can print, timed_out included.
  for (const terminal of [
    'succeeded',
    'failed',
    'cancelled',
    'timed_out',
    'lost',
  ]) {
    const footer = {
      content: [
        { type: 'text', text: 'probe:absent' },
        {
          type: 'text',
          text: `JavaScript ${terminal}. Execution: e; request: r; session: s; generation: 1. Output was truncated at the size limit.`,
        },
      ],
    };
    assert.equal(resetGatePayloadText(footer), 'probe:absent', terminal);
  }
  // A block that only mentions the status sentence is still payload.
  const mention = {
    content: [
      { type: 'text', text: 'probe:absent' },
      { type: 'text', text: 'note: JavaScript succeeded. Execution: x' },
    ],
  };
  assert.notEqual(resetGatePayloadText(mention), 'probe:absent');
});

test('red evidence: the old typeof pattern passes vacuously with no plant', async () => {
  // The pre-fix check evaluated `typeof x` after a reset and accepted
  // 'undefined'. With no plant at all, typeof is still 'undefined', so the
  // old check passes while proving nothing - the exact QA-08 defect.
  const cell = {};
  const oldCheck = typeof cell.x === 'undefined';
  assert.equal(oldCheck, true, 'vacuous pass demonstrates the defect');
  // The new gate in the same scenario fails at the plant step, because the
  // plant error is a gate failure.
  const client = mockClient({ plantFails: true });
  await assert.rejects(proveResetGate(client, 'unique-marker-5'));
});

test('gate also passes when no prelude exists', async () => {
  const client = mockClient({ kernelBehavior: 'clears', prelude: false });
  await proveResetGate(client, 'unique-marker-8');
});

test('snippets are shaped as documented', () => {
  assert.match(
    resetGatePlantCode('v'),
    /globalThis\.__nodeReplResetGate = "v"/,
  );
  assert.match(resetGateReadbackCode(), /planted:/);
  assert.match(resetGateAbsenceCode(), /probe:/);
});
