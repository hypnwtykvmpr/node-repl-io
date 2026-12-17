import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ArtifactReceipt, ArtifactView } from './types.js';
import type { OutputStore } from './output-contract.js';
import {
  artifactGate,
  artifactNotFound,
  artifactToolHandlers,
  registerArtifactTools,
} from './artifact-tools.js';
import { envelopeFromReply } from './mcp-response.js';
import { CLIENT_KEY_META } from '../sessions/defaults.js';

const receipt: ArtifactReceipt = {
  receiptId: 'a'.repeat(32),
  artifactId: 'a'.repeat(32),
  hostId: 'host',
  installationId: 'installation',
  origin: {
    requestId: 'r1',
    owner: {
      hostId: 'host',
      brokerInstance: 'broker',
      sessionId: 'session',
      generation: 1,
    },
    workerIncarnation: null,
    streamNumber: 1,
    direction: 'out',
    kind: 'operation',
    operationId: 'op',
    name: 'stdout',
  },
  byteRange: { start: 0, end: 3 },
  state: 'complete',
  digest: null,
  mediaType: 'application/octet-stream',
  localPath: '/managed/data.bin',
  pinnedUntil: null,
  expiresAt: null,
  retentionDeadline: null,
  releasedAt: null,
};

function fakeStore(
  calls: string[],
  overrides: Partial<Record<keyof OutputStore, unknown>> = {},
): OutputStore {
  const view: ArtifactView = {
    artifact: receipt,
    preview: {
      streams: [
        {
          name: 'stdout',
          cursor: 3,
          text: 'abc',
          encoding: 'utf8',
          truncated: false,
          disposition: 'complete',
          gaps: null,
          render: 'raw',
          renderedText: null,
          timingCoverage: {
            state: 'unavailable',
            reason: 'disabled',
            indexedThrough: null,
            retainedRecords: 0,
            retainedBytes: 0,
            residentBytes: 0,
          },
        },
      ],
      budget: { bytes: 3, estimatedTokens: 1 },
    },
  };
  const base = {
    prepare: () => {
      throw new Error('not used');
    },
    read: async () => {
      throw new Error('not used');
    },
    preview: async () => {
      throw new Error('not used');
    },
    artifact: async (id) => {
      calls.push(`artifact:${id}`);
      return { ok: true, value: view };
    },
    readArtifact: async (request) => {
      calls.push(`read:${request.receipt}:${request.cursor}`);
      return {
        ok: true,
        value: {
          data: 'abc',
          encoding: 'utf8',
          cursor: 3,
          gaps: {
            streamNumber: 1,
            direction: 'out',
            ranges: [],
            nextCursor: null,
            truncated: false,
            retainedRanges: 0,
          },
          truncated: false,
          render: 'raw',
          renderedText: null,
          timingCoverage: {
            state: 'unavailable',
            reason: 'disabled',
            indexedThrough: null,
            retainedRecords: 0,
            retainedBytes: 0,
            residentBytes: 0,
          },
          artifact: receipt,
        },
      };
    },
    artifactOwnerTag: () => ({ known: false }),
    listArtifacts: async (request) => {
      calls.push(`list:${request?.state ?? 'all'}`);
      return {
        ok: true,
        value: { artifacts: [receipt], nextCursor: null },
      };
    },
    exportArtifact: async (request) => {
      calls.push(`export:${request.destination}`);
      return {
        ok: true,
        value: {
          receiptId: receipt.receiptId,
          localPath: request.destination,
          bytes: 3,
          digest: null,
        },
      };
    },
    releaseArtifact: async (id) => {
      calls.push(`release:${id}`);
      return {
        ok: true,
        value: {
          receiptId: id,
          state: 'released',
          releasedAt: '2026-01-01T00:00:00.000Z',
        },
      };
    },
    expireArtifacts: async () => ({ ok: true, value: 0 }),
    expireCaptures: async () => ({ ok: true, value: 0 }),
    close: async () => ({ ok: true, value: { complete: true, pending: [] } }),
  } as OutputStore;
  return { ...base, ...overrides } as unknown as OutputStore;
}

describe('artifact tools', () => {
  it('returns an artifact view through the shared envelope', async () => {
    const calls: string[] = [];
    const handlers = artifactToolHandlers(fakeStore(calls));
    const result = await handlers.io_artifact({ receipt: receipt.receiptId });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.artifact.receiptId).toBe(receipt.receiptId);
      expect(result.response.session).toBeNull();
    }
    expect(calls).toEqual([`artifact:${receipt.receiptId}`]);
  });

  it('rejects a receipt that looks like a filesystem path', async () => {
    const calls: string[] = [];
    const handlers = artifactToolHandlers(fakeStore(calls));
    for (const value of ['../../etc/passwd', 'C:\\data\\x.bin', 'a/b', '']) {
      const result = await handlers.io_artifact({ receipt: value });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('ARGUMENT_INVALID');
      }
    }
    expect(calls).toHaveLength(0);
  });

  it('defaults the read cursor and forwards the decoder', async () => {
    const calls: string[] = [];
    const handlers = artifactToolHandlers(fakeStore(calls));
    const result = await handlers.io_artifact_read({
      receipt: receipt.receiptId,
      maxBytes: 8,
      decoder: 'utf-8',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.data).toBe('abc');
      expect(result.result.artifact.receiptId).toBe(receipt.receiptId);
    }
    expect(calls).toEqual([`read:${receipt.receiptId}:0`]);
  });

  it('refuses a non-positive read budget before touching the store', async () => {
    const calls: string[] = [];
    const handlers = artifactToolHandlers(fakeStore(calls));
    const result = await handlers.io_artifact_read({
      receipt: receipt.receiptId,
      maxBytes: 0,
      decoder: 'utf-8',
    });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('lists and releases through the same formatter path', async () => {
    const calls: string[] = [];
    const handlers = artifactToolHandlers(fakeStore(calls));
    const listed = await handlers.io_artifact_list({ state: 'complete' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.result.artifacts).toHaveLength(1);
      expect(listed.result.nextCursor).toBeNull();
    }
    const released = await handlers.io_artifact_release({
      receipt: receipt.receiptId,
    });
    expect(released.ok).toBe(true);
    if (released.ok) {
      expect(released.result.state).toBe('released');
    }
    expect(calls).toEqual(['list:complete', `release:${receipt.receiptId}`]);
  });

  it('requires a destination for export', async () => {
    const calls: string[] = [];
    const handlers = artifactToolHandlers(fakeStore(calls));
    const result = await handlers.io_artifact_export({
      receipt: receipt.receiptId,
      destination: '',
    });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

const ownerTag = {
  known: true as const,
  clientKey: 'k1',
  ownerSessionId: 'session',
};

const storeNotFound = {
  code: 'ARTIFACT_NOT_FOUND' as const,
  phase: 'artifact' as const,
  message: 'no managed artifact matches this receipt',
  retryable: false,
};
const notFound = {
  ...storeNotFound,
  nextStep:
    'Check the receipt string. io_artifact_list lists the receipts you can read.',
};

type ToolHandler = (
  input: Record<string, unknown>,
  extra: unknown,
) => Promise<unknown>;

function registeredTools(
  store: OutputStore,
  options: {
    visibleArtifact?: (
      ownerSessionId: string,
      clientKey: string,
      persistedTag: string | null,
    ) => boolean;
  } = {},
): Map<string, ToolHandler> {
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (name: string, _spec: unknown, handler: ToolHandler) => {
      tools.set(name, handler);
    },
  } as unknown as McpServer;
  registerArtifactTools(server, store, 1_000_000, options);
  return tools;
}

function extra(key: string): unknown {
  return { requestId: 'gate-test', _meta: { [CLIENT_KEY_META]: key } };
}

describe('artifact ownership gate', () => {
  it('refuses a foreign caller from the catalog record alone', () => {
    const calls: string[] = [];
    const store = fakeStore(calls, {
      artifactOwnerTag: () => ownerTag,
      // Any store read is pressure the gate must not need: a pin conflict, a
      // released artifact or a closing store must not decide the answer.
      artifact: async () => {
        throw new Error('the gate read the store');
      },
      readArtifact: async () => {
        throw new Error('the gate read the store');
      },
      exportArtifact: async () => {
        throw new Error('the gate read the store');
      },
    });
    const gate = artifactGate(
      store,
      (_owner, key, persisted) => persisted === key,
    );
    expect(gate(receipt.receiptId, 'k2', false)).toEqual(notFound);
    expect(gate(receipt.receiptId, '', false)).toEqual(notFound);
    expect(gate(receipt.receiptId, 'k1', false)).toBeNull();
    expect(gate(receipt.receiptId, 'k2', true)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('fails closed when the catalog has no record', () => {
    const store = fakeStore([], { artifactOwnerTag: () => ({ known: false }) });
    const gate = artifactGate(store, () => true);
    expect(gate('f'.repeat(32), '', false)).toEqual(notFound);
    expect(gate('f'.repeat(32), 'k1', false)).toEqual(notFound);
    expect(gate('f'.repeat(32), 'k1', true)).toBeNull();
  });

  it('passes every caller when no rule was supplied', () => {
    expect(artifactGate(fakeStore([]))('f'.repeat(32), 'k1', false)).toBeNull();
    expect(artifactNotFound()).toEqual(notFound);
  });

  it('gives the same recovery advice for missing receipts on both access paths', async () => {
    const store = fakeStore([], {
      artifact: async () => ({ ok: false as const, error: storeNotFound }),
    });
    const tools = registeredTools(store, { visibleArtifact: () => false });
    const metadata = tools.get('io_artifact')!;
    for (const operator of [false, true]) {
      expect(
        envelopeFromReply(
          await metadata({ receipt: receipt.receiptId, operator }, extra('k2')),
        ),
      ).toMatchObject({ ok: false, error: notFound });
    }
  });

  it('answers a failing later page with that page error, never an empty end', async () => {
    const calls: string[] = [];
    const pageFailure = {
      ok: false as const,
      error: {
        code: 'INTERNAL' as const,
        phase: 'artifact' as const,
        message: 'the catalog closed mid-listing',
        retryable: false,
        certainty: 'uncertain' as const,
      },
    };
    const store = fakeStore(calls, {
      artifactOwnerTag: () => ownerTag,
      listArtifacts: async (request?: { cursor?: string }) => {
        calls.push(`list:${request?.cursor ?? 'first'}`);
        return request?.cursor === undefined
          ? { ok: true, value: { artifacts: [receipt], nextCursor: 'p2' } }
          : pageFailure;
      },
    });
    const tools = registeredTools(store, { visibleArtifact: () => false });
    const envelope = envelopeFromReply(
      await tools.get('io_artifact_list')!({}, extra('k2')),
    );
    expect(envelope?.ok).toBe(false);
    if (envelope !== null && !envelope.ok) {
      expect(envelope.error).toEqual(pageFailure.error);
    }
    expect(calls).toEqual(['list:first', 'list:p2']);
  });
});
