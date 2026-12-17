/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// Shared installed-package reset gate (QA-08). The gate only means anything
// when the steps succeed in order: a unique value is planted, a SEPARATE
// successful cell observes that exact value, a reset succeeds, and a
// post-reset read proves the value absent. Reading back in a second cell is
// what defeats a server regression that hands every call a fresh kernel:
// there the observation cell never sees the plant, and the gate fails
// instead of passing the way a same-cell readback or a typeof probe would.
export const RESET_GATE_VALUE = `reset-gate-${Date.now().toString(36)}-marker`;

export function resetGatePlantCode(value) {
  return `globalThis.__nodeReplResetGate = ${JSON.stringify(value)};`;
}

export function resetGateReadbackCode() {
  return `nodeRepl.write('planted:' + String(globalThis.__nodeReplResetGate));`;
}

export function resetGatePrimeCode() {
  // A silent successful cell: it absorbs the fresh-kernel preload output
  // (the runtime documentation the first real cell emits) so the probe cell
  // after it carries nothing but the absence payload.
  return '1;';
}

export function resetGateAbsenceCode() {
  return (
    `nodeRepl.write('probe:' + (globalThis.__nodeReplResetGate === undefined ` +
    `? 'absent' : 'PRESENT:' + String(globalThis.__nodeReplResetGate)));`
  );
}

const clip = (text) => text.trim().slice(0, 120);

// The status block every JavaScript reply ends with (src/io/mcp-response.ts),
// one per TerminalState (src/io/types.ts), matched whole so a cell that only
// mentions it is still payload.
const JS_STATUS_BLOCK =
  /^JavaScript (succeeded|failed|cancelled|timed_out|lost)\. Execution: [^;]*; request: [^;]*; session: [^;]*; generation: [^;]*\.( Output was truncated at the size limit\.)?$/;

// The gate's own payload reader: text blocks carrying the response-metadata
// or response-clock markers are framing, not payload, exactly as the managed
// reply reader treats them, and so is the JavaScript status block. What
// remains is trimmed and compared EXACTLY - a diagnostic line that merely
// contains the expected string must not pass.
export function resetGatePayloadText(reply) {
  return (reply.content ?? [])
    .filter((block) => block.type === 'text')
    .filter((block) => {
      const meta = block._meta ?? {};
      return (
        meta['node-repl/response-metadata'] === undefined &&
        meta['node-repl/response-clock'] === undefined &&
        !JS_STATUS_BLOCK.test(block.text ?? '')
      );
    })
    .map((block) => block.text)
    .join('')
    .trim();
}

// Drives the gate over a connected MCP client. Returns nothing on success;
// throws with the exact failed step on any deviation.
export async function proveResetGate(client, value = RESET_GATE_VALUE) {
  const plant = await client.callTool({
    name: 'js',
    arguments: { code: resetGatePlantCode(value) },
  });
  if (plant.isError) {
    throw new Error('reset gate plant call failed');
  }
  const readback = await client.callTool({
    name: 'js',
    arguments: { code: resetGateReadbackCode() },
  });
  const readbackText = resetGatePayloadText(readback);
  if (readback.isError || readbackText !== `planted:${value}`) {
    throw new Error(
      `reset gate plant failed: separate cell did not observe the exact value (${clip(readbackText)})`,
    );
  }
  const reset = await client.callTool({ name: 'js_reset', arguments: {} });
  if (reset.isError) {
    throw new Error('reset gate reset call failed');
  }
  const prime = await client.callTool({
    name: 'js',
    arguments: { code: resetGatePrimeCode() },
  });
  if (prime.isError) {
    throw new Error('reset gate priming cell failed');
  }
  const probe = await client.callTool({
    name: 'js',
    arguments: { code: resetGateAbsenceCode() },
  });
  const probeText = resetGatePayloadText(probe);
  if (probe.isError || probeText !== 'probe:absent') {
    throw new Error(`reset gate absence probe failed (${clip(probeText)})`);
  }
}
