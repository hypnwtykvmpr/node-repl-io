/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Artifact MCP tools.
 *
 * Receipts are opaque handles, never filesystem paths: parsing one cannot grant
 * access to arbitrary data. Every tool is installation-scoped, works without a
 * live session, and returns through the shared tool-result formatter.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  BYTE_CURSOR_DESCRIPTION,
  DECODER_DESCRIPTION,
  GAP_CURSOR_DESCRIPTION,
  MAX_BYTES_DESCRIPTION,
  RECEIPT_DESCRIPTION,
  RENDER_DESCRIPTION,
} from './field-descriptions.js';
import { formatToolResult } from './mcp-response.js';
import {
  boundedRead,
  encodedReplyBytes,
  REPLY_CLOCK_RESERVE_BYTES,
} from './operation-tools.js';
import { failure, success } from './response.js';
import { clientKeyFrom } from '../sessions/defaults.js';
import { OPERATOR_IDLE_MS } from '../sessions/registry.js';
import { collectVisible } from './artifacts/retention.js';
import type {
  ArtifactManifest,
  ArtifactReceipt,
  ArtifactView,
  OperationError,
  RenderMode,
  ToolResult,
} from './types.js';
import type {
  CaptureReadRequest,
  OutputReadResult,
  OutputStore,
} from './output-contract.js';
import {
  EXACT_U64_OVERFLOW,
  isExactU64Overflow,
  parseExactU64Input,
} from './validation.js';

const RECEIPT_MAX_LENGTH = 128;
const DECODERS = [
  'utf-8',
  'utf-8-lossy',
  'utf-16le',
  'system-codepage',
  'bytes',
] as const;
const RENDERS = ['raw', 'lines'] as const;
const STATES = [
  'complete',
  'partial',
  'uncertain',
  'released',
  'expired',
] as const;

export type ArtifactToolName =
  | 'io_artifact'
  | 'io_artifact_read'
  | 'io_artifact_export'
  | 'io_artifact_list'
  | 'io_artifact_release';

export interface ArtifactReadToolResult extends OutputReadResult {
  readonly artifact: ArtifactReceipt;
}

export interface ArtifactExportToolResult {
  readonly receiptId: string;
  readonly localPath: string;
  readonly bytes: number;
  readonly digest: ArtifactReceipt['digest'];
}

export interface ArtifactListToolResult {
  readonly artifacts: ArtifactReceipt[];
  readonly nextCursor: string | null;
}

export interface ArtifactReleaseToolResult {
  readonly receiptId: string;
  readonly state: 'released';
  readonly releasedAt: string;
}

export interface ArtifactToolHandlers {
  io_artifact(input: {
    receipt: string;
    clientKey?: string;
    operator?: boolean;
  }): Promise<ToolResult<ArtifactView>>;
  io_artifact_read(input: {
    receipt: string;
    cursor?: number | string;
    maxBytes: number;
    decoder: (typeof DECODERS)[number];
    gapCursor?: string;
    render?: RenderMode;
    clientKey?: string;
    operator?: boolean;
  }): Promise<ToolResult<ArtifactReadToolResult>>;
  io_artifact_export(input: {
    receipt: string;
    destination: string;
    overwrite?: boolean;
    digest?: 'sha-256';
    clientKey?: string;
    operator?: boolean;
  }): Promise<ToolResult<ArtifactExportToolResult>>;
  io_artifact_list(input: {
    cursor?: string;
    state?: ArtifactReceipt['state'];
    clientKey?: string;
    allClients?: boolean;
  }): Promise<ToolResult<ArtifactListToolResult>>;
  io_artifact_release(input: {
    receipt: string;
    clientKey?: string;
    operator?: boolean;
  }): Promise<ToolResult<ArtifactReleaseToolResult>>;
}

function invalidReceipt(): OperationError {
  return {
    code: 'ARGUMENT_INVALID',
    phase: 'artifact',
    message: 'receipt must be an opaque artifact handle, not a path',
    retryable: false,
  };
}

function receiptError(receipt: unknown): OperationError | null {
  if (
    typeof receipt !== 'string' ||
    receipt.length === 0 ||
    receipt.length > RECEIPT_MAX_LENGTH ||
    /[\\/\0]/.test(receipt)
  ) {
    return invalidReceipt();
  }
  return null;
}

function internalError(error: unknown): OperationError {
  return {
    code: 'INTERNAL',
    phase: 'artifact',
    message:
      error instanceof Error ? error.message : 'the artifact tool failed',
    retryable: false,
    certainty: 'uncertain',
  };
}

const ARTIFACT_NOT_FOUND_ADVICE =
  'Check the receipt string. io_artifact_list lists the receipts you can read.';

function unwrap<T>(
  outcome: { ok: true; value: T } | { ok: false; error: OperationError },
): ToolResult<T> {
  if (outcome.ok) return success(outcome.value);
  return failure(
    outcome.error.code === 'ARTIFACT_NOT_FOUND'
      ? { ...outcome.error, nextStep: ARTIFACT_NOT_FOUND_ADVICE }
      : outcome.error,
  );
}

/**
 * The read handler's argument checks, kept in one place so the registered tool
 * can run them before the ownership gate and the raw handler can run them
 * before the store. Nothing here touches the store, so a refusal cannot depend
 * on a record's state.
 */
function readArguments(
  input: Parameters<ArtifactToolHandlers['io_artifact_read']>[0],
):
  | { ok: false; error: OperationError }
  | { ok: true; cursor: number; maxBytes: number } {
  const bad = receiptError(input.receipt);
  if (bad !== null) return { ok: false, error: bad };
  if (!DECODERS.includes(input.decoder)) {
    return {
      ok: false,
      error: {
        code: 'ARGUMENT_INVALID',
        phase: 'read',
        message: 'decoder is not a supported decoder',
        retryable: false,
      },
    };
  }
  if (input.render !== undefined && !RENDERS.includes(input.render)) {
    return {
      ok: false,
      error: {
        code: 'ARGUMENT_INVALID',
        phase: 'read',
        message: 'render is not a supported mode',
        retryable: false,
      },
    };
  }
  const rawCursor = input.cursor ?? 0;
  const cursor = parseExactU64Input(rawCursor);
  if (cursor === null) {
    return {
      ok: false,
      error: isExactU64Overflow(rawCursor)
        ? {
            code: EXACT_U64_OVERFLOW,
            phase: 'read',
            message: 'cursor exceeds the exact unsigned 64-bit input range',
            retryable: false,
            dimension: 'cursor',
          }
        : {
            code: 'ARGUMENT_INVALID',
            phase: 'read',
            message: 'cursor must be an exact non-negative byte offset',
            retryable: false,
          },
    };
  }
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) {
    return {
      ok: false,
      error: {
        code: 'ARGUMENT_INVALID',
        phase: 'read',
        message: 'maxBytes must be a positive exact byte count',
        retryable: false,
      },
    };
  }
  return { ok: true, cursor, maxBytes: input.maxBytes };
}

type OperatorReleaseGuard = (
  artifact: Readonly<ArtifactManifest>,
  callerKey: string,
) => OperationError | null;

export function artifactToolHandlers(
  store: OutputStore,
  guardOperatorRelease?: OperatorReleaseGuard,
): ArtifactToolHandlers {
  return {
    async io_artifact(input) {
      const bad = receiptError(input.receipt);
      if (bad !== null) {
        return failure(bad);
      }
      try {
        return unwrap(await store.artifact(input.receipt));
      } catch (error) {
        return failure(internalError(error));
      }
    },

    async io_artifact_read(input) {
      const args = readArguments(input);
      if (!args.ok) {
        return failure(args.error);
      }
      const request: CaptureReadRequest & { receipt: string } = {
        receipt: input.receipt,
        cursor: args.cursor,
        maxBytes: args.maxBytes,
        decoder: input.decoder,
        ...(input.gapCursor === undefined
          ? {}
          : { gapCursor: input.gapCursor }),
        ...(input.render === undefined ? {} : { render: input.render }),
      };
      try {
        return unwrap(await store.readArtifact(request));
      } catch (error) {
        return failure(internalError(error));
      }
    },

    async io_artifact_export(input) {
      const bad = receiptError(input.receipt);
      if (bad !== null) {
        return failure(bad);
      }
      if (
        typeof input.destination !== 'string' ||
        input.destination.length === 0
      ) {
        return failure({
          code: 'ARGUMENT_INVALID',
          phase: 'artifact',
          message: 'destination must be a non-empty path',
          retryable: false,
        });
      }
      try {
        return unwrap(
          await store.exportArtifact({
            receipt: input.receipt,
            destination: input.destination,
            ...(input.overwrite === undefined
              ? {}
              : { overwrite: input.overwrite }),
            ...(input.digest === undefined ? {} : { digest: input.digest }),
          }),
        );
      } catch (error) {
        return failure(internalError(error));
      }
    },

    async io_artifact_list(input) {
      if (input.state !== undefined && !STATES.includes(input.state)) {
        return failure({
          code: 'ARGUMENT_INVALID',
          phase: 'artifact',
          message: 'state is not a canonical artifact state',
          retryable: false,
        });
      }
      try {
        return unwrap(
          await store.listArtifacts({
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.state === undefined ? {} : { state: input.state }),
          }),
        );
      } catch (error) {
        return failure(internalError(error));
      }
    },

    async io_artifact_release(input) {
      const bad = receiptError(input.receipt);
      if (bad !== null) {
        return failure(bad);
      }
      try {
        const guard =
          input.operator === true && guardOperatorRelease !== undefined
            ? (artifact: Readonly<ArtifactManifest>) =>
                guardOperatorRelease(artifact, input.clientKey ?? '')
            : undefined;
        return unwrap(await store.releaseArtifact(input.receipt, guard));
      } catch (error) {
        return failure(internalError(error));
      }
    },
  };
}

const receiptSchema = z.string().min(1).max(RECEIPT_MAX_LENGTH);
const cursorSchema = z.union([z.number(), z.string()]);

/**
 * The one refusal: exactly the store's own not-found answer, so a foreign
 * receipt and an absent one are the same object -- same code, same words, same
 * absence of a certainty claim.
 */
export function artifactNotFound(): OperationError {
  return {
    code: 'ARTIFACT_NOT_FOUND',
    phase: 'artifact',
    message: 'no managed artifact matches this receipt',
    retryable: false,
    nextStep: ARTIFACT_NOT_FOUND_ADVICE,
  };
}

/** The registry's artifact rule, as the gate takes it. */
export type ArtifactVisibility = (
  ownerSessionId: string,
  clientKey: string,
  persistedTag: string | null,
) => boolean;

/**
 * The owner decision for one receipt, taken before anything is read: the
 * catalog record is the only input, so a pin conflict, a released or expired
 * artifact, or a closing store cannot turn a refusal into an allow.
 */
export function artifactGate(
  store: OutputStore,
  visibleArtifact?: ArtifactVisibility,
): (
  receipt: string,
  clientKey: string,
  operator: boolean,
) => OperationError | null {
  return (receipt, clientKey, operator) => {
    if (visibleArtifact === undefined || operator) return null;
    const owner = store.artifactOwnerTag(receipt);
    if (!owner.known) return artifactNotFound();
    return visibleArtifact(owner.ownerSessionId, clientKey, owner.clientKey)
      ? null
      : artifactNotFound();
  };
}

export function registerArtifactTools(
  server: McpServer,
  store: OutputStore,
  resultMaxBytes: number,
  options: {
    /**
     * The registry's artifact rule: the tag recorded on the receipt, else the
     * live session's tag, and otherwise no verdict. An unknown owner is not
     * visible to a normal caller. Operators can act on it with operator: true.
     */
    visibleArtifact?: ArtifactVisibility;
    sessionActivity?: (
      sessionId: string,
    ) => { lastActivityAt: number; hasActiveWork: boolean } | null;
    now?: () => number;
  } = {},
): void {
  const raw = artifactToolHandlers(store, (artifact, callerKey) => {
    const sessionId = artifact.origin.owner.sessionId;
    if (
      options.visibleArtifact?.(
        sessionId,
        callerKey,
        artifact.clientKey ?? null,
      ) !== false
    )
      return null;
    const session = options.sessionActivity?.(sessionId);
    const receiptActivity = Math.max(
      Date.parse(artifact.createdAt),
      artifact.lastReadAt ?? 0,
    );
    const lastActivity = Math.max(
      receiptActivity,
      session?.lastActivityAt ?? 0,
    );
    const elapsed = Math.max(0, (options.now ?? Date.now)() - lastActivity);
    const activeWork = session?.hasActiveWork === true;
    if (!activeWork && elapsed >= OPERATOR_IDLE_MS) return null;
    return {
      code: 'REQUEST_CONFLICT',
      phase: 'artifact',
      message: activeWork
        ? 'The owning session has active work, so an operator release is refused.'
        : receiptActivity > (session?.lastActivityAt ?? 0)
          ? 'The receipt was created or read recently, so an operator release is refused.'
          : 'The owning session was active recently, so an operator release is refused.',
      retryable: true,
      ...(activeWork ? {} : { retryAfterMs: OPERATOR_IDLE_MS - elapsed }),
      nextStep: activeWork
        ? 'Wait for the owning session to finish its work and for the quiet period to pass, or ask the owner to release the receipt.'
        : 'Wait for the remaining quiet time in retryAfterMs, or ask the owner to release the receipt.',
    };
  });
  // S2: artifacts follow the same owner rule as sessions, reached through the
  // receipt's recorded origin.owner. An unknown receipt keeps its own error; a
  // foreign one answers exactly as an unknown one does.
  const invisible = artifactGate(store, options.visibleArtifact);
  const handlers: ArtifactToolHandlers = {
    io_artifact: async (input) => {
      const invalid = receiptError(input.receipt);
      if (invalid !== null) return failure(invalid);
      const blocked = invisible(
        input.receipt,
        input.clientKey ?? '',
        input.operator === true,
      );
      return blocked === null ? raw.io_artifact(input) : failure(blocked);
    },
    io_artifact_read: async (input) => {
      if (options.visibleArtifact === undefined || input.operator === true)
        return raw.io_artifact_read(input);
      // Argument checks first: a malformed request keeps its own answer and
      // reveals no record. Ownership is then decided from the catalog record
      // alone, before any read, so a foreign caller never takes the owner's pin
      // and a released, expired or pin-conflicted foreign artifact answers
      // exactly as an absent one.
      const args = readArguments(input);
      if (!args.ok) return failure(args.error);
      const refused = invisible(input.receipt, input.clientKey ?? '', false);
      return refused === null ? raw.io_artifact_read(input) : failure(refused);
    },
    io_artifact_export: async (input) => {
      const invalid = receiptError(input.receipt);
      if (invalid !== null) return failure(invalid);
      const blocked = invisible(
        input.receipt,
        input.clientKey ?? '',
        input.operator === true,
      );
      return blocked === null
        ? raw.io_artifact_export(input)
        : failure(blocked);
    },
    io_artifact_release: async (input) => {
      const invalid = receiptError(input.receipt);
      if (invalid !== null) return failure(invalid);
      const blocked = invisible(
        input.receipt,
        input.clientKey ?? '',
        input.operator === true,
      );
      return blocked === null
        ? raw.io_artifact_release(input)
        : failure(blocked);
    },
    io_artifact_list: async (input) => {
      const key = input.clientKey ?? '';
      if (options.visibleArtifact === undefined || input.allClients === true)
        return raw.io_artifact_list(input);
      const visible = (receipt: ArtifactReceipt) =>
        invisible(receipt.receiptId, key, false) === null;
      // Pages are fetched through the raw handler, so every reply keeps the
      // store's own envelope; collectVisible keeps the real continuation
      // cursor across pages that are entirely another client's.
      const state: {
        reply: Awaited<ReturnType<typeof raw.io_artifact_list>> | null;
        laterFailure: Awaited<ReturnType<typeof raw.io_artifact_list>> | null;
      } = { reply: null, laterFailure: null };
      const walked = await collectVisible(async (cursor) => {
        const next = await raw.io_artifact_list({
          ...input,
          ...(cursor === null ? {} : { cursor }),
        });
        state.reply ??= next;
        if (!next.ok) {
          // A failure after the first page cannot prove the listing ended, so
          // it stops the walk and answers as that error instead of as an empty
          // final page. The first page's own failure is already the reply.
          if (state.reply !== next) {
            state.laterFailure = next;
            throw new Error('artifact list page failed');
          }
          return { items: [], nextCursor: null };
        }
        return {
          items: next.result.artifacts,
          nextCursor: next.result.nextCursor,
        };
      }, visible).catch((error: unknown) => {
        if (state.laterFailure === null) throw error;
        return null;
      });
      const envelope = state.reply;
      if (envelope === null) return raw.io_artifact_list(input);
      if (state.laterFailure !== null) return state.laterFailure;
      if (!envelope.ok || walked === null) return envelope;
      return {
        ...envelope,
        result: {
          ...envelope.result,
          artifacts: walked.items,
          nextCursor: walked.nextCursor,
        },
      };
    },
  };

  const fits = (
    result: Parameters<typeof encodedReplyBytes>[0],
    requestId: string | number,
  ): boolean =>
    encodedReplyBytes(result, requestId) + REPLY_CLOCK_RESERVE_BYTES <=
    resultMaxBytes;

  /** The smallest explicit refusal; always tiny enough to fit itself. */
  const tooLargeRefusal = (tool: string) =>
    formatToolResult(
      failure({
        code: 'RESPONSE_TOO_LARGE',
        phase: tool === 'io_artifact_read' ? 'read' : 'artifact',
        message: `The ${tool} result cannot be encoded within managed.resultMaxBytes.`,
        retryable: false,
      }),
    );

  /**
   * Effectful oversize reconciliation (io_artifact_export/io_artifact_release):
   * the effect already occurred when a success cannot fit, so the reply says
   * exactly that and names the receipt as the reconciliation handle. It never
   * certifies nonexecution and never suggests io_status.
   */
  const effectOccurredReply = (tool: string, receipt: string) =>
    formatToolResult(
      failure({
        code: 'RESPONSE_TOO_LARGE',
        phase: 'artifact',
        message: `The ${tool} effect completed; its reply exceeds managed.resultMaxBytes. Reconcile with io_artifact receipt '${receipt}'.`,
        retryable: false,
        certainty: 'proved',
      }),
    );
  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  server.registerTool(
    'io_artifact',
    {
      title: 'Read artifact metadata',
      description:
        'Return a managed artifact receipt and a bounded preview without requiring the original session.',
      inputSchema: {
        receipt: receiptSchema.describe(RECEIPT_DESCRIPTION),
        operator: z
          .boolean()
          .optional()
          .describe(
            "Operator only: act on an artifact another client's session produced.",
          ),
      },
      annotations: readOnly,
    },
    async (input, extra) => {
      const formatted = formatToolResult(
        await handlers.io_artifact({
          receipt: input.receipt,
          clientKey: clientKeyFrom(extra),
          ...(input.operator === undefined ? {} : { operator: input.operator }),
        }),
      );
      if (!fits(formatted, extra.requestId))
        return tooLargeRefusal('io_artifact');
      return formatted;
    },
  );

  server.registerTool(
    'io_artifact_read',
    {
      title: 'Read artifact bytes',
      description:
        'Read retained artifact bytes from a cursor. Bytes that were dropped are reported as explicit gap ranges, and the reply returns the next cursor to pass back.',
      inputSchema: {
        receipt: receiptSchema.describe(RECEIPT_DESCRIPTION),
        operator: z
          .boolean()
          .optional()
          .describe(
            "Operator only: act on an artifact another client's session produced.",
          ),
        cursor: cursorSchema.optional().describe(BYTE_CURSOR_DESCRIPTION),
        maxBytes: z.number().int().positive().describe(MAX_BYTES_DESCRIPTION),
        decoder: z.enum(DECODERS).describe(DECODER_DESCRIPTION),
        gapCursor: z.string().optional().describe(GAP_CURSOR_DESCRIPTION),
        render: z.enum(RENDERS).optional().describe(RENDER_DESCRIPTION),
      },
      annotations: readOnly,
    },
    async (input, extra) =>
      boundedRead(
        (maxBytes) =>
          handlers.io_artifact_read({
            receipt: input.receipt,
            clientKey: clientKeyFrom(extra),
            ...(input.operator === undefined
              ? {}
              : { operator: input.operator }),
            maxBytes,
            decoder: input.decoder,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.gapCursor === undefined
              ? {}
              : { gapCursor: input.gapCursor }),
            ...(input.render === undefined ? {} : { render: input.render }),
          }),
        {
          maxBytes: input.maxBytes,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        },
        extra.requestId,
        resultMaxBytes,
        'io_artifact_read',
      ),
  );

  server.registerTool(
    'io_artifact_export',
    {
      title: 'Export artifact bytes',
      description:
        'Copy retained artifact bytes into a caller-chosen file outside managed retention.',
      inputSchema: {
        receipt: receiptSchema.describe(RECEIPT_DESCRIPTION),
        operator: z
          .boolean()
          .optional()
          .describe(
            "Operator only: act on an artifact another client's session produced.",
          ),
        destination: z
          .string()
          .min(1)
          .describe('Path on this machine to write the retained bytes to.'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Replace an existing file at destination.'),
        digest: z
          .literal('sha-256')
          .optional()
          .describe('Ask for a sha-256 of the exported bytes.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      const envelope = await handlers.io_artifact_export({
        receipt: input.receipt,
        clientKey: clientKeyFrom(extra),
        ...(input.operator === undefined ? {} : { operator: input.operator }),
        destination: input.destination,
        ...(input.overwrite === undefined
          ? {}
          : { overwrite: input.overwrite }),
        ...(input.digest === undefined ? {} : { digest: input.digest }),
      });
      const formatted = formatToolResult(envelope);
      if (fits(formatted, extra.requestId)) return formatted;
      return envelope.ok
        ? effectOccurredReply('io_artifact_export', input.receipt)
        : tooLargeRefusal('io_artifact_export');
    },
  );

  server.registerTool(
    'io_artifact_list',
    {
      title: 'List artifacts',
      description:
        'Page artifact receipts your sessions created and see their retention state.',
      inputSchema: {
        cursor: z.string().optional().describe(BYTE_CURSOR_DESCRIPTION),
        state: z
          .enum(STATES)
          .optional()
          .describe('Only list artifacts in this retention state.'),
        allClients: z
          .boolean()
          .optional()
          .describe(
            "Operator only: list every client's artifacts. Without it you see artifacts created by your own sessions.",
          ),
      },
      annotations: readOnly,
    },
    async (input, extra) => {
      const formatted = formatToolResult(
        await handlers.io_artifact_list({
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          ...(input.state === undefined ? {} : { state: input.state }),
          ...(input.allClients === undefined
            ? {}
            : { allClients: input.allClients }),
          clientKey: clientKeyFrom(extra),
        }),
      );
      if (!fits(formatted, extra.requestId))
        return tooLargeRefusal('io_artifact_list');
      return formatted;
    },
  );

  server.registerTool(
    'io_artifact_release',
    {
      title: 'Release an artifact',
      description:
        'Delete verified managed artifact bytes and keep the receipt as an audit tombstone.',
      inputSchema: {
        receipt: receiptSchema.describe(RECEIPT_DESCRIPTION),
        operator: z
          .boolean()
          .optional()
          .describe(
            "Operator only: act on an artifact another client's session produced.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      const envelope = await handlers.io_artifact_release({
        receipt: input.receipt,
        clientKey: clientKeyFrom(extra),
        ...(input.operator === undefined ? {} : { operator: input.operator }),
      });
      const formatted = formatToolResult(envelope);
      if (fits(formatted, extra.requestId)) return formatted;
      return envelope.ok
        ? effectOccurredReply('io_artifact_release', input.receipt)
        : tooLargeRefusal('io_artifact_release');
    },
  );
}
