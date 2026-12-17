/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DrainController, DrainResult } from './drain-contract.js';
import { formatToolResult } from './mcp-response.js';
import { stampReply } from './clock-transport.js';
import { failure, success } from './response.js';
import type { DrainStatus, OperationError, ToolResult } from './types.js';
import { isRequestId } from './validation.js';
import { clientKeyFrom } from '../sessions/defaults.js';
import {
  REQUEST_ID_DESCRIPTION,
  REQUEST_ID_FORMAT,
  DRAIN_ID_DESCRIPTION,
  BYTE_CURSOR_DESCRIPTION,
} from './field-descriptions.js';

// A status is present once as structured JSON and once as JSON inside a text
// string. Escaping the latter costs at most twice its original JSON bytes.
// Reserve the separate envelope, error and three emission-clock projections.
const ENVELOPE_RESERVE_BYTES = 4096;
const CLOCK_RESERVE_BYTES = 64;
export function drainBodyBudget(resultMaxBytes: number): number {
  return Math.max(1, Math.floor((resultMaxBytes - ENVELOPE_RESERVE_BYTES) / 3));
}

function encodedSize(
  result: ReturnType<typeof formatToolResult>,
  requestId: number | string,
): number {
  return Buffer.byteLength(
    JSON.stringify(stampReply({ jsonrpc: '2.0', id: requestId, result })),
    'utf8',
  );
}

function tooLarge(drainId?: string, effected = false): ToolResult<never> {
  return failure({
    code: 'RESPONSE_TOO_LARGE',
    phase: 'drain',
    message: effected
      ? 'The retained drain response exceeds the result bound. Recover it with io_lookup using the original requestId.'
      : 'The result bound cannot hold the mandatory drain response. No control was invoked.',
    retryable: false,
    certainty: effected ? 'uncertain' : 'proved',
    ...(drainId === undefined ? {} : { drainId }),
  });
}

/** Final MCP result measurement, including duplicated text and emission metadata. */
export function formatDrainResult(
  envelope: ToolResult<unknown>,
  resultMaxBytes: number,
  drainId?: string,
  requestId: number | string = 0,
): ReturnType<typeof formatToolResult> {
  const result = formatToolResult(envelope);
  if (encodedSize(result, requestId) + CLOCK_RESERVE_BYTES <= resultMaxBytes)
    return result;
  // A cap below the refusal itself necessarily gets the smallest explicit
  // refusal. Never truncate a pending ID list or imply that it was complete.
  return formatToolResult(tooLarge(drainId, true));
}

function mandatoryFits(
  resultMaxBytes: number,
  requestId: number | string,
): boolean {
  // The actual RPC identity can be an arbitrarily long string. Fund it plus
  // the controller's entire reserved body BEFORE invoking a control; never
  // borrow the body's space for caller-controlled envelope metadata.
  return (
    encodedSize(formatToolResult(success(null)), requestId) +
      3 * drainBodyBudget(resultMaxBytes) +
      CLOCK_RESERVE_BYTES <=
    resultMaxBytes
  );
}

/** Retained recovery context is structured status, never stringified alternatives. */
export function drainEnvelope(
  result: DrainResult<DrainStatus>,
): ToolResult<DrainStatus> {
  if (result.ok) return success(structuredClone(result.value));
  const source = result.error;
  const error: OperationError = {
    code: source.code,
    phase: source.phase,
    message: source.message,
    retryable: source.retryable,
    certainty: source.certainty,
    ...(source.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: source.retryAfterMs }),
    ...(source.drainId === undefined ? {} : { drainId: source.drainId }),
    ...(source.dimension === undefined ? {} : { dimension: source.dimension }),
    ...(source.alternatives === undefined
      ? {}
      : { alternatives: [...source.alternatives] }),
  };
  return failure(
    error,
    null,
    source.retained === null
      ? {}
      : { status: structuredClone(source.retained) },
  );
}

export async function invokeDrainControl(
  run: () => Promise<DrainResult<DrainStatus>>,
  resultMaxBytes: number,
  requestId: number | string,
): Promise<ReturnType<typeof formatToolResult>> {
  if (!mandatoryFits(resultMaxBytes, requestId))
    return formatToolResult(tooLarge());
  const result = await run();
  return formatDrainResult(
    drainEnvelope(result),
    resultMaxBytes,
    result.ok ? result.value.drainId : result.error.drainId,
    requestId,
  );
}

const identity = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !v.includes('\0'));
const selector = { drainId: identity.describe(DRAIN_ID_DESCRIPTION) };
const OPERATOR_FLAG_DESCRIPTION =
  'Operator only: drain control stops admission for every client on this host. Required when the hub identifies your client.';

export const DRAIN_TOOL_INPUTS = {
  drain_begin: z
    .object({
      requestId: identity
        .refine(isRequestId, { message: REQUEST_ID_FORMAT })
        .describe(REQUEST_ID_DESCRIPTION),
      deadlineMs: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .describe('Milliseconds the drain may hold admission before it acts.'),
      onDeadline: z
        .enum(['abort', 'cancel'])
        .describe(
          'What happens at the deadline: abort the drain, or cancel the work it captured.',
        ),
      operator: z.boolean().optional().describe(OPERATOR_FLAG_DESCRIPTION),
    })
    .strict(),
  drain_status: z
    .object({
      ...selector,
      cursor: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe(BYTE_CURSOR_DESCRIPTION),
    })
    .strict(),
  drain_abort: z
    .object({
      ...selector,
      operator: z.boolean().optional().describe(OPERATOR_FLAG_DESCRIPTION),
    })
    .strict(),
  drain_finish: z
    .object({
      ...selector,
      cancelRemaining: z
        .boolean()
        .describe('Cancel the captured operations that have not finished.'),
      operator: z.boolean().optional().describe(OPERATOR_FLAG_DESCRIPTION),
    })
    .strict(),
  drain_resume: z
    .object({
      ...selector,
      operator: z.boolean().optional().describe(OPERATOR_FLAG_DESCRIPTION),
    })
    .strict(),
} as const;

export function registerDrainTools(
  server: McpServer,
  controller: DrainController,
  resultMaxBytes: number,
  brokerInstance: string,
): void {
  const invoke = (
    run: () => Promise<DrainResult<DrainStatus>>,
    requestId: number | string,
  ) => invokeDrainControl(run, resultMaxBytes, requestId);
  // S4: drain control is broker-wide. A hub identifies the caller, so a
  // tagged call must say it is acting as the installation operator. A caller
  // with no client tag is the one-direct-client case and stays unchanged.
  // Codex's drain_begin confirm check is independent and both apply.
  const operatorRefusal = (
    input: unknown,
    extra: unknown,
  ): ReturnType<typeof formatToolResult> | null => {
    if (clientKeyFrom(extra) === '') return null;
    if ((input as { operator?: boolean }).operator === true) return null;
    return formatToolResult(
      failure({
        code: 'REQUEST_CONFLICT',
        phase: 'admission',
        message:
          'Drain control stops admission for every client on this host, so a hub-identified caller must pass operator: true.',
        retryable: false,
        nextStep:
          'Confirm you are the installation operator, then repeat with operator: true. drain_status stays readable without it.',
      }),
    );
  };
  const control = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  } as const;
  server.registerTool(
    'drain_begin',
    {
      title: 'Begin broker drain',
      description:
        'Operator action. Stops new admissions for every client using this broker. Pass operator: true when using a hub. Read io_capabilities and pass its current brokerInstance as confirm. Previously admitted work continues under the selected deadline policy.',
      inputSchema: DRAIN_TOOL_INPUTS.drain_begin.extend({
        confirm: identity.describe(
          'Current brokerInstance from io_capabilities.',
        ),
      }),
      annotations: control,
    },
    async ({ confirm, operator, ...input }, extra) => {
      const refusal = operatorRefusal({ operator }, extra);
      if (refusal !== null) return refusal;
      if (confirm !== brokerInstance)
        return formatToolResult(
          failure({
            code: 'ARGUMENT_INVALID',
            phase: 'admission',
            retryable: false,
            message: 'The drain confirmation does not match this broker.',
            nextStep:
              'Call io_capabilities and pass its current brokerInstance as confirm if you intend to stop admissions for every client.',
          }),
        );
      return invoke(() => controller.begin(input), extra.requestId);
    },
  );
  server.registerTool(
    'drain_status',
    {
      title: 'Read broker drain',
      description:
        'Read the retained drain decision and current captured-operation cleanup, with bounded remaining-operation pages.',
      inputSchema: DRAIN_TOOL_INPUTS.drain_status,
      annotations: { ...control, readOnlyHint: true, destructiveHint: false },
    },
    async (input, extra) =>
      invoke(() => controller.status(input), extra.requestId),
  );
  server.registerTool(
    'drain_abort',
    {
      title: 'Abort undecided drain',
      description:
        'Commit abort for the current undecided drain and reopen admission without cancelling work. A prior decision remains unchanged.',
      inputSchema: DRAIN_TOOL_INPUTS.drain_abort,
      annotations: control,
    },
    async (input, extra) => {
      const refusal = operatorRefusal(input, extra);
      if (refusal !== null) return refusal;
      // The controller schemas are strict: the operator flag is ours, not its.
      const { operator: _operator, ...forwarded } = input;
      return invoke(() => controller.abort(forwarded), extra.requestId);
    },
  );
  server.registerTool(
    'drain_finish',
    {
      title: 'Finish broker drain',
      description:
        'Decide the drain that began earlier: finish it, or cancel the operations it captured. Admission stays stopped until drain_resume, and a decision already made does not change.',
      inputSchema: DRAIN_TOOL_INPUTS.drain_finish,
      annotations: control,
    },
    async (input, extra) => {
      const refusal = operatorRefusal(input, extra);
      if (refusal !== null) return refusal;
      // The controller schemas are strict: the operator flag is ours, not its.
      const { operator: _operator, ...forwarded } = input;
      return invoke(() => controller.finish(forwarded), extra.requestId);
    },
  );
  server.registerTool(
    'drain_resume',
    {
      title: 'Resume broker admission',
      description:
        'Reopen admission for the current decided drain. A cancellation decision requires proved cleanup of every captured operation.',
      inputSchema: DRAIN_TOOL_INPUTS.drain_resume,
      annotations: control,
    },
    async (input, extra) => {
      const refusal = operatorRefusal(input, extra);
      if (refusal !== null) return refusal;
      // The controller schemas are strict: the operator flag is ours, not its.
      const { operator: _operator, ...forwarded } = input;
      return invoke(() => controller.resume(forwarded), extra.requestId);
    },
  );
}
