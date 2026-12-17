import { randomBytes } from 'node:crypto';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';
import { createExperimentalNodeReplMcpServer } from './experimental-server.js';
import type { AdmissionRecord } from './io/admission-types.js';
import type {
  ArtifactReceipt,
  ArtifactOrigin,
  StreamRef,
  ToolResult,
} from './io/types.js';
import { artifactFiles } from './io/artifacts/paths.js';
import { envelopeFromReply } from './io/mcp-response.js';
import { CLIENT_KEY_META } from './sessions/defaults.js';

it('retains installation ownership after incomplete disposal and permits reconciliation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-disposal-'));
  const context = {
    cwd: root,
    homeDir: root,
    tmpRootDir: path.join(root, 'kernels'),
    readableRoots: [root],
  };
  const options = {
    stateDirectory: path.join(root, 'state'),
    preloadCua: false,
  };
  const runtime = await createExperimentalNodeReplMcpServer(context, options);
  try {
    vi.spyOn(runtime.output, 'close').mockResolvedValueOnce({
      ok: true,
      value: { complete: false, pending: [] },
    });
    await expect(runtime.dispose()).rejects.toThrow(
      'Experimental server cleanup failed',
    );
    // A competing broker cannot recover files while the first still owns I/O.
    await expect(
      createExperimentalNodeReplMcpServer(context, options),
    ).rejects.toBeDefined();
    await runtime.dispose();
    const recovered = await createExperimentalNodeReplMcpServer(
      context,
      options,
    );
    await recovered.dispose();
    await recovered.server.close();
  } finally {
    await runtime.dispose();
    await runtime.server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('recovers endpoint artifact tools without a live producing session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-endpoint-'));
  const context = {
    cwd: root,
    homeDir: root,
    tmpRootDir: path.join(root, 'kernels'),
    readableRoots: [root],
  };
  const options = {
    stateDirectory: path.join(root, 'state'),
    preloadCua: false,
  };
  let runtime = await createExperimentalNodeReplMcpServer(context, options);
  let client: Client | undefined;
  try {
    const owner = {
      hostId: runtime.admission.installationId,
      brokerInstance: 'fixture-producer',
      sessionId: 'fixture-session',
      generation: 1,
    };
    const requestId = `r1.${runtime.admission.retryTimestamp()}.${randomBytes(16).toString('hex')}`;
    const origin: ArtifactOrigin = {
      kind: 'operation',
      owner,
      workerIncarnation: null,
      requestId,
      operationId: 'fixture-operation',
      streamNumber: 1,
      direction: 'out',
      name: 'stdout',
    };
    const stream: StreamRef = {
      owner,
      workerIncarnation: null,
      operationId: origin.operationId,
      endpointId: null,
      streamNumber: 1,
      kind: 'process-stdout',
      direction: 'out',
      media: 'bytes',
      halfClose: 'unsupported',
      finalOffset: null,
    };
    const prepared = runtime.output.prepare([
      {
        origin,
        stream,
        output: { capture: 'artifact', lineTimestamps: 'observed' },
        producerBufferedBytes: 64,
        maxBatchBytes: 64,
      },
    ]);
    if (!prepared.ok) throw prepared.error;
    // A fixture supplies the broker's committed authority; this check exercises
    // capture/recovery/MCP assembly, not process launch or journal qualification.
    const record = {
      requestId,
      owner,
      workerIncarnation: null,
      kind: 'operation',
      canonicalHash: 'fixture',
      configVersion: 1,
      phase: 'admitted',
      version: 1,
    } as AdmissionRecord;
    expect(
      prepared.value.settleAdmission({
        kind: 'committed',
        record,
        startToken: 'fixture',
      }).ok,
    ).toBe(true);
    expect(
      (
        await prepared.value.openSinks(
          {
            kind: 'committed',
            record: { ...record, phase: 'started', version: 2 },
          },
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
    const capture = prepared.value.captures[0]!;
    const bytes = Buffer.from('retained\n');
    const append = capture.tryAppend({
      offset: 0,
      bytes,
      observation: capture.observeBatch(),
    });
    if (append.kind !== 'accepted')
      throw new Error('Fixture append was not accepted.');
    expect((await append.completion).error).toBeNull();
    expect(
      capture.endProducer({ kind: 'eof', finalOffset: bytes.length }).ok,
    ).toBe(true);
    expect((await capture.finalizeSinks()).ok).toBe(true);
    expect(
      (await capture.owningTerminal(runtime.admission.retryTimestamp())).ok,
    ).toBe(true);
    const receipt = capture.snapshot().status.artifact!;
    expect(receipt).not.toBeNull();
    await runtime.dispose();
    await runtime.server.close();
    runtime = await createExperimentalNodeReplMcpServer(context, options);
    client = new Client({ name: 'artifact-development-probe', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await runtime.server.connect(b);
    await client.connect(a);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'io_artifact',
        'io_artifact_read',
        'io_artifact_export',
        'io_artifact_list',
        'io_artifact_release',
      ]),
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const reply = CallToolResultSchema.parse(
        await client!.callTool({ name, arguments: args }),
      );
      const envelope = envelopeFromReply(reply) as ToolResult<unknown>;
      expect(envelope.response.serverTime).toMatch(/Z$/);
      expect(envelope).toMatchObject({ ok: true });
      if (!envelope.ok) throw new Error('Expected successful artifact reply.');
      return envelope.result as Record<string, unknown>;
    };
    const list = await call('io_artifact_list');
    expect(
      (list['artifacts'] as ArtifactReceipt[]).map((item) => item.receiptId),
    ).toContain(receipt.receiptId);
    const read = await call('io_artifact_read', {
      receipt: receipt.receiptId,
      cursor: 0,
      maxBytes: 64,
      decoder: 'utf-8',
    });
    expect(JSON.stringify(read)).toContain('retained');
    // A caller the hub identifies as another client cannot read these bytes,
    // and the refusal does not confirm that the receipt exists. This covers the
    // read path specifically: the gate has to carry the trusted key.
    const foreign = CallToolResultSchema.parse(
      await client!.callTool({
        name: 'io_artifact_read',
        arguments: {
          receipt: receipt.receiptId,
          maxBytes: 64,
          decoder: 'utf-8',
        },
        _meta: { [CLIENT_KEY_META]: 'other-client' },
      }),
    );
    const refusal = envelopeFromReply(foreign) as ToolResult<unknown>;
    expect(refusal.ok).toBe(false);
    if (!refusal.ok) expect(refusal.error.code).toBe('ARTIFACT_NOT_FOUND');
    const exported = await call('io_artifact_export', {
      receipt: receipt.receiptId,
      destination: path.join(root, 'exported.txt'),
    });
    expect(exported['bytes']).toBe(bytes.length);
    await call('io_artifact_release', { receipt: receipt.receiptId });
    const capability = await call('io_capabilities');
    expect(capability['capabilities']).toMatchObject({
      features: {
        'io.artifact.export': { supported: true },
        'io.process.spawn': { supported: false },
      },
    });
  } finally {
    await client?.close();
    await runtime.dispose();
    await runtime.server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('validates malformed artifact receipts before looking up ownership', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-invalid-'));
  const runtime = await createExperimentalNodeReplMcpServer(
    {
      cwd: root,
      homeDir: root,
      tmpRootDir: path.join(root, 'kernels'),
      readableRoots: [root],
    },
    { stateDirectory: path.join(root, 'state'), preloadCua: false },
  );
  const client = new Client({ name: 'artifact-receipt-format', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await runtime.server.connect(b);
    await client.connect(a);
    const call = async (
      key: string | undefined,
      name: string,
      args: Record<string, unknown>,
    ) =>
      envelopeFromReply(
        await client.callTool(
          {
            name,
            arguments: args,
            ...(key === undefined ? {} : { _meta: { [CLIENT_KEY_META]: key } }),
          },
          CallToolResultSchema,
        ),
      );
    for (const key of [undefined, 'client-a']) {
      for (const [name, args] of [
        ['io_artifact', {}],
        ['io_artifact_export', { destination: path.join(root, 'export') }],
        ['io_artifact_release', {}],
      ] as const) {
        expect
          .soft(
            await call(key, name, { ...args, receipt: 'not/a/receipt' }),
            name,
          )
          .toMatchObject({
            ok: false,
            error: { code: 'ARGUMENT_INVALID', phase: 'artifact' },
          });
        expect
          .soft(
            await call(key, name, { ...args, receipt: 'f'.repeat(32) }),
            name,
          )
          .toMatchObject({ ok: false, error: { code: 'ARTIFACT_NOT_FOUND' } });
      }
    }
  } finally {
    await client.close();
    await runtime.dispose();
    await runtime.server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { ownerKey: 'k1', kind: 'stamped' },
  { ownerKey: '', kind: 'unstamped' },
])(
  'keeps an artifact’s $kind owner and its read window across a restart',
  async ({ ownerKey }) => {
    let now = Date.now();
    const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-tagged-'));
    const context = {
      cwd: root,
      homeDir: root,
      tmpRootDir: path.join(root, 'kernels'),
      readableRoots: [root],
    };
    const options = {
      stateDirectory: path.join(root, 'state'),
      preloadCua: false,
      now: () => now,
    };
    const connect = async () => {
      const runtime = await createExperimentalNodeReplMcpServer(
        context,
        options,
      );
      const client = new Client({
        name: 'tagged-artifact-probe',
        version: '1',
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await runtime.server.connect(b);
      await client.connect(a);
      const call = async (
        name: string,
        args: Record<string, unknown> = {},
        key = ownerKey,
      ) => {
        const reply = CallToolResultSchema.parse(
          await client.callTool(
            {
              name,
              arguments: args,
              ...(key === '' ? {} : { _meta: { [CLIENT_KEY_META]: key } }),
            },
            CallToolResultSchema,
          ),
        );
        const envelope = envelopeFromReply(reply) as ToolResult<unknown>;
        if (!envelope.ok) throw new Error(JSON.stringify(envelope.error));
        return envelope.result as Record<string, unknown>;
      };
      const reply = async (
        name: string,
        args: Record<string, unknown> = {},
        key = ownerKey,
      ) =>
        envelopeFromReply(
          await client.callTool(
            {
              name,
              arguments: args,
              ...(key === '' ? {} : { _meta: { [CLIENT_KEY_META]: key } }),
            },
            CallToolResultSchema,
          ),
        ) as ToolResult<unknown>;
      return { runtime, client, call, reply };
    };
    let first: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      first = await connect();
      // A real session is the producer, so the manifest records its tag, even when empty.
      const opened = await first.call('session_open', { cwd: root });
      const owner = {
        hostId: opened['hostId'],
        brokerInstance: opened['brokerInstance'],
        sessionId: opened['sessionId'],
        generation: opened['generation'],
      } as ArtifactOrigin['owner'];
      const requestId = `r1.${first.runtime.admission.retryTimestamp()}.${randomBytes(16).toString('hex')}`;
      const origin: ArtifactOrigin = {
        kind: 'operation',
        owner,
        workerIncarnation: null,
        requestId,
        operationId: 'tagged-operation',
        streamNumber: 1,
        direction: 'out',
        name: 'stdout',
      };
      const stream: StreamRef = {
        owner,
        workerIncarnation: null,
        operationId: origin.operationId,
        endpointId: null,
        streamNumber: 1,
        kind: 'process-stdout',
        direction: 'out',
        media: 'bytes',
        halfClose: 'unsupported',
        finalOffset: null,
      };
      const prepared = first.runtime.output.prepare([
        {
          origin,
          stream,
          output: { capture: 'artifact', lineTimestamps: 'observed' },
          producerBufferedBytes: 64,
          maxBatchBytes: 64,
        },
      ]);
      if (!prepared.ok) throw prepared.error;
      const record = {
        requestId,
        owner,
        workerIncarnation: null,
        kind: 'operation',
        canonicalHash: 'fixture',
        configVersion: 1,
        phase: 'admitted',
        version: 1,
      } as AdmissionRecord;
      expect(
        prepared.value.settleAdmission({
          kind: 'committed',
          record,
          startToken: 'fixture',
        }).ok,
      ).toBe(true);
      expect(
        (
          await prepared.value.openSinks(
            {
              kind: 'committed',
              record: { ...record, phase: 'started', version: 2 },
            },
            new AbortController().signal,
          )
        ).ok,
      ).toBe(true);
      const capture = prepared.value.captures[0]!;
      const bytes = Buffer.from('tagged\n');
      const append = capture.tryAppend({
        offset: 0,
        bytes,
        observation: capture.observeBatch(),
      });
      if (append.kind !== 'accepted')
        throw new Error('Fixture append was not accepted.');
      expect((await append.completion).error).toBeNull();
      expect(
        capture.endProducer({ kind: 'eof', finalOffset: bytes.length }).ok,
      ).toBe(true);
      expect((await capture.finalizeSinks()).ok).toBe(true);
      expect(
        (await capture.owningTerminal(first.runtime.admission.retryTimestamp()))
          .ok,
      ).toBe(true);
      const receipt = capture.snapshot().status.artifact!;
      expect(receipt).not.toBeNull();
      now += 15 * 60_000;
      expect(
        await first.call('io_artifact_read', {
          receipt: receipt.receiptId,
          maxBytes: 64,
          decoder: 'utf-8',
        }),
      ).toMatchObject({ artifact: { receiptId: receipt.receiptId } });
      const manifestPath = path.join(
        path.dirname(receipt.localPath),
        artifactFiles(receipt.receiptId).manifest,
      );
      expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({
        lastReadAt: now,
      });
      await first.client.close();
      await first.runtime.dispose();
      await first.runtime.server.close();
      first = undefined;
      // The restart loses the session; only the tag recorded on the manifest can
      // still answer for the owner.
      now += 5 * 60_000;
      const second = await connect();
      try {
        expect(
          await second.reply(
            'io_artifact_release',
            {
              receipt: receipt.receiptId,
              operator: true,
            },
            'k2',
          ),
        ).toMatchObject({
          ok: false,
          error: {
            code: 'REQUEST_CONFLICT',
            message: expect.stringContaining('receipt'),
            retryAfterMs: 5 * 60_000,
          },
        });
        expect(
          second.runtime.output.artifactOwnerTag(receipt.receiptId),
        ).toEqual({
          known: true,
          clientKey: ownerKey,
          ownerSessionId: owner.sessionId,
        });
        const absentReceipt = 'f'.repeat(32);
        const unknown = await second.reply('io_artifact_read', {
          receipt: absentReceipt,
          maxBytes: 64,
          decoder: 'utf-8',
        });
        const foreign = await second.reply(
          'io_artifact_read',
          { receipt: receipt.receiptId, maxBytes: 64, decoder: 'utf-8' },
          'k2',
        );
        expect(foreign.ok).toBe(false);
        // Byte-identical apart from the per-call clock: a foreign receipt and an
        // absent one are the same answer.
        expect(foreign.ok ? null : foreign.error).toEqual(
          unknown.ok ? null : unknown.error,
        );
        const mine = await second.call('io_artifact_read', {
          receipt: receipt.receiptId,
          maxBytes: 64,
          decoder: 'utf-8',
        });
        expect(JSON.stringify(mine)).toContain('tagged');
        // The tag never appears in a reply.
        expect(
          JSON.stringify(await second.call('io_artifact_list')),
        ).not.toContain('k1');
      } finally {
        await second.client.close();
        await second.runtime.dispose();
        await second.runtime.server.close();
      }
    } finally {
      await first?.client.close();
      await first?.runtime.dispose();
      await first?.runtime.server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function taggedArtifactFixture(
  storeProbes?: Parameters<
    typeof createExperimentalNodeReplMcpServer
  >[1]['storeProbes'],
) {
  let now = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-pressure-'));
  const context = {
    cwd: root,
    homeDir: root,
    tmpRootDir: path.join(root, 'kernels'),
    readableRoots: [root],
  };
  const options = {
    stateDirectory: path.join(root, 'state'),
    preloadCua: false,
    now: () => now,
    ...(storeProbes === undefined ? {} : { storeProbes }),
  };
  const runtime = await createExperimentalNodeReplMcpServer(context, options);
  const client = new Client({ name: 'artifact-pressure-probe', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await runtime.server.connect(b);
  await client.connect(a);
  const reply = async (
    name: string,
    args: Record<string, unknown>,
    key: string,
  ) =>
    envelopeFromReply(
      await client.callTool(
        { name, arguments: args, _meta: { [CLIENT_KEY_META]: key } },
        CallToolResultSchema,
      ),
    ) as ToolResult<unknown>;
  const call = async (
    name: string,
    args: Record<string, unknown>,
    key: string,
  ) => {
    const envelope = await reply(name, args, key);
    if (!envelope.ok) throw new Error(JSON.stringify(envelope.error));
    return envelope.result as Record<string, unknown>;
  };
  const dispose = async () => {
    await client.close();
    await runtime.dispose();
    await runtime.server.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    // A real keyed session produces the artifact, so the manifest records k1.
    const opened = await call('session_open', { cwd: root }, 'k1');
    const owner = {
      hostId: opened['hostId'],
      brokerInstance: opened['brokerInstance'],
      sessionId: opened['sessionId'],
      generation: opened['generation'],
    } as ArtifactOrigin['owner'];
    const bytes = Buffer.from('tagged\n');
    const createReceipt = async (operationId: string, lostBytes = 0) => {
      const requestId = `r1.${runtime.admission.retryTimestamp()}.${randomBytes(16).toString('hex')}`;
      const origin: ArtifactOrigin = {
        kind: 'operation',
        owner,
        workerIncarnation: null,
        requestId,
        operationId,
        streamNumber: 1,
        direction: 'out',
        name: 'stdout',
      };
      const stream: StreamRef = {
        owner,
        workerIncarnation: null,
        operationId: origin.operationId,
        endpointId: null,
        streamNumber: 1,
        kind: 'process-stdout',
        direction: 'out',
        media: 'bytes',
        halfClose: 'unsupported',
        finalOffset: null,
      };
      const prepared = runtime.output.prepare([
        {
          origin,
          stream,
          output: { capture: 'artifact', lineTimestamps: 'observed' },
          producerBufferedBytes: 64,
          maxBatchBytes: 64,
        },
      ]);
      if (!prepared.ok) throw prepared.error;
      const record = {
        requestId,
        owner,
        workerIncarnation: null,
        kind: 'operation',
        canonicalHash: 'fixture',
        configVersion: 1,
        phase: 'admitted',
        version: 1,
      } as AdmissionRecord;
      expect(
        prepared.value.settleAdmission({
          kind: 'committed',
          record,
          startToken: 'fixture',
        }).ok,
      ).toBe(true);
      expect(
        (
          await prepared.value.openSinks(
            {
              kind: 'committed',
              record: { ...record, phase: 'started', version: 2 },
            },
            new AbortController().signal,
          )
        ).ok,
      ).toBe(true);
      const capture = prepared.value.captures[0]!;
      const append = capture.tryAppend({
        offset: 0,
        bytes,
        observation: capture.observeBatch(),
      });
      if (append.kind !== 'accepted')
        throw new Error('Fixture append was not accepted.');
      expect((await append.completion).error).toBeNull();
      expect(
        capture.endProducer(
          lostBytes === 0
            ? { kind: 'eof', finalOffset: bytes.length }
            : {
                kind: 'forced-close',
                observedOffset: bytes.length + lostBytes,
                cause: 'cancel-discard',
              },
        ).ok,
      ).toBe(true);
      expect((await capture.finalizeSinks()).ok).toBe(true);
      expect(
        (await capture.owningTerminal(runtime.admission.retryTimestamp())).ok,
      ).toBe(true);
      const receipt = capture.snapshot().status.artifact!;
      expect(receipt).not.toBeNull();
      return receipt;
    };
    const receipt = await createReceipt('pressure-operation');
    return {
      root,
      client,
      runtime,
      call,
      reply,
      opened,
      receipt,
      createReceipt,
      bytes,
      advance: (ms: number) => {
        now += ms;
        return now;
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

it('isolates foreign artifacts and requires an idle period before operator release', async () => {
  const {
    root,
    client,
    runtime,
    call,
    reply,
    opened,
    receipt,
    bytes,
    advance,
    dispose,
  } = await taggedArtifactFixture();
  try {
    const absentReceipt = 'f'.repeat(32);
    const absent = await reply(
      'io_artifact_read',
      { receipt: absentReceipt, maxBytes: 64, decoder: 'utf-8' },
      'k2',
    );
    expect(absent.ok).toBe(false);
    const metadataReads = vi.spyOn(runtime.output, 'artifact');
    const byteReads = vi.spyOn(runtime.output, 'readArtifact');
    // Nine concurrent exports is one more than the eight read pins a record
    // holds, so a gate that asks the store cannot answer all nine the same way.
    const destinations = Array.from({ length: 9 }, (_, index) =>
      path.join(root, `foreign-${index}.bin`),
    );
    const foreign = await Promise.all(
      destinations.map((destination) =>
        reply(
          'io_artifact_export',
          { receipt: receipt.receiptId, destination },
          'k2',
        ),
      ),
    );
    for (const one of foreign) {
      expect(one.ok).toBe(false);
      expect(one.ok ? null : one.error).toEqual(
        absent.ok ? null : absent.error,
      );
    }
    // The answer came from the catalog record, so a foreign caller took no pin
    // and copied no byte, whatever the store's state or pressure.
    expect(metadataReads).not.toHaveBeenCalled();
    expect(byteReads).not.toHaveBeenCalled();
    for (const destination of destinations) {
      await expect(access(destination)).rejects.toThrow();
    }
    const readArg = {
      receipt: receipt.receiptId,
      maxBytes: 64,
      decoder: 'utf-8',
    };
    expect(
      JSON.stringify(await call('io_artifact_read', readArg, 'k1')),
    ).toContain('tagged');
    const refusedRelease = await reply(
      'io_artifact_release',
      { receipt: receipt.receiptId },
      'k2',
    );
    expect(refusedRelease.ok).toBe(false);
    expect(refusedRelease.ok ? null : refusedRelease.error).toEqual(
      absent.ok ? null : absent.error,
    );
    expect(
      JSON.stringify(await call('io_artifact_read', readArg, 'k1')),
    ).toContain('tagged');
    // A released artifact is a state a store would report by name; a foreign
    // caller still sees the absent answer and nothing about its state.
    const tools = (await client.listTools()).tools;
    expect(
      tools.find(({ name }) => name === 'session_list')?.inputSchema
        .properties?.['allClients'],
    ).toMatchObject({
      description: expect.stringMatching(
        /owner: other.*session_close.*operator: true/,
      ),
    });
    const list = tools.find(({ name }) => name === 'io_artifact_list');
    expect(list?.description).toMatch(/your sessions created/i);
    expect(list?.inputSchema.properties?.['allClients']).toBeDefined();
    expect(list?.inputSchema.properties?.['operator']).toBeUndefined();
    for (const name of [
      'io_artifact',
      'io_artifact_read',
      'io_artifact_export',
      'io_artifact_release',
    ]) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema;
      expect(schema?.properties?.['operator']).toBeDefined();
      expect(schema?.properties?.['allClients']).toBeUndefined();
    }
    expect(await call('io_artifact_list', {}, 'k2')).toMatchObject({
      artifacts: [],
    });
    expect(
      await call('io_artifact_list', { allClients: true }, 'k2'),
    ).toMatchObject({
      artifacts: [{ receiptId: receipt.receiptId }],
    });
    const operatorArgs = { receipt: receipt.receiptId, operator: true };
    const release = () => reply('io_artifact_release', operatorArgs, 'k2');
    const fiveMinutes = 5 * 60_000;
    advance(fiveMinutes);
    expect(await release()).toMatchObject({
      ok: false,
      error: {
        code: 'REQUEST_CONFLICT',
        retryable: true,
        retryAfterMs: fiveMinutes,
        nextStep: expect.stringContaining('retryAfterMs'),
      },
    });
    advance(fiveMinutes);
    expect(await call('io_artifact', operatorArgs, 'k2')).toHaveProperty(
      'artifact',
    );
    expect(
      JSON.stringify(
        await call('io_artifact_read', { ...readArg, operator: true }, 'k2'),
      ),
    ).toContain('tagged');
    const destination = path.join(root, 'operator-export.bin');
    await expect(
      call('io_artifact_export', { ...operatorArgs, destination }, 'k2'),
    ).resolves.toMatchObject({
      receiptId: receipt.receiptId,
      bytes: bytes.length,
    });
    advance(fiveMinutes);
    expect(await release()).toMatchObject({
      ok: false,
      error: {
        code: 'REQUEST_CONFLICT',
        message: expect.stringContaining('receipt'),
        retryAfterMs: fiveMinutes,
      },
    });

    advance(fiveMinutes);
    const ownerActivity = await call(
      'js',
      {
        session: opened['handle'],
        code: '1;',
      },
      'k1',
    );
    expect(ownerActivity['terminal']).toBe('succeeded');
    advance(fiveMinutes);
    expect(await release()).toMatchObject({
      ok: false,
      error: {
        code: 'REQUEST_CONFLICT',
        message: expect.stringContaining('owning session'),
        retryAfterMs: fiveMinutes,
      },
    });

    advance(fiveMinutes);
    expect(await release()).toMatchObject({
      ok: true,
      result: { state: 'released' },
    });
    const afterRelease = await reply('io_artifact_read', readArg, 'k2');
    expect(afterRelease.ok).toBe(false);
    expect(afterRelease.ok ? null : afterRelease.error).toEqual(
      absent.ok ? null : absent.error,
    );
  } finally {
    await dispose();
  }
});

it('preserves successful MCP reads and exports when receipt activity cannot be written', async () => {
  const { root, receipt, reply, advance, dispose, runtime } =
    await taggedArtifactFixture();
  const manifestPath = path.join(
    path.dirname(receipt.localPath),
    artifactFiles(receipt.receiptId).manifest,
  );
  const backup = manifestPath + '.fixture';
  const release = () =>
    reply(
      'io_artifact_release',
      { receipt: receipt.receiptId, operator: true },
      'k2',
    );
  const read = () =>
    reply(
      'io_artifact_read',
      {
        receipt: receipt.receiptId,
        maxBytes: 64,
        decoder: 'utf-8',
      },
      'k1',
    );
  try {
    advance(10 * 60_000);
    await rename(manifestPath, backup);
    try {
      await mkdir(manifestPath);
      try {
        expect(await read()).toMatchObject({
          ok: true,
          result: { data: 'tagged\n' },
        });
        expect(await release()).toMatchObject({
          ok: false,
          error: { code: 'REQUEST_CONFLICT', retryAfterMs: 10 * 60_000 },
        });

        advance(10 * 60_000);
        const destination = path.join(
          root,
          'activity-write-failure-export.bin',
        );
        expect(
          await reply(
            'io_artifact_export',
            { receipt: receipt.receiptId, destination },
            'k1',
          ),
        ).toMatchObject({ ok: true, result: { receiptId: receipt.receiptId } });
        expect(await readFile(destination, 'utf8')).toBe('tagged\n');
        expect(await release()).toMatchObject({
          ok: false,
          error: { code: 'REQUEST_CONFLICT', retryAfterMs: 10 * 60_000 },
        });
      } finally {
        await rmdir(manifestPath);
      }
    } finally {
      await rename(backup, manifestPath);
    }
    expect(JSON.parse(await readFile(manifestPath, 'utf8'))).not.toHaveProperty(
      'lastReadAt',
    );
    expect(await runtime.output.expireArtifacts()).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({
      lastReadAt: advance(0),
    });
  } finally {
    await dispose();
  }
});

it('keeps a held MCP read pin when either the foreign operator or owner tries to release', async () => {
  let releaseRead!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const { receipt, reply, advance, dispose } = await taggedArtifactFixture({
    holdReceiptIo: async () => {
      markEntered();
      await held;
    },
  });
  try {
    advance(10 * 60_000);
    const read = reply(
      'io_artifact_read',
      { receipt: receipt.receiptId, maxBytes: 64, decoder: 'utf-8' },
      'k1',
    );
    try {
      await Promise.race([
        entered,
        read.then((reply) => {
          throw new Error(
            'Read returned before taking its pin: ' + JSON.stringify(reply),
          );
        }),
      ]);
      for (const [key, operator] of [
        ['k2', true],
        ['k1', true],
        ['k1', false],
      ] as const) {
        expect(
          await reply(
            'io_artifact_release',
            { receipt: receipt.receiptId, operator },
            key,
          ),
        ).toMatchObject({
          ok: false,
          error: { code: 'ARTIFACT_PIN_CONFLICT' },
        });
      }
    } finally {
      releaseRead();
      expect(await read).toMatchObject({
        ok: true,
        result: { data: 'tagged\n' },
      });
    }
  } finally {
    await dispose();
  }
});

it('filters MCP artifact receipts by their retention state', async () => {
  const { call, receipt, createReceipt, dispose } =
    await taggedArtifactFixture();
  try {
    const partial = await createReceipt('partial-list-operation', 3);
    const entries = async (args: Record<string, unknown> = {}) =>
      (
        (await call('io_artifact_list', args, 'k1'))[
          'artifacts'
        ] as ArtifactReceipt[]
      ).map(({ receiptId, state }) => ({ receiptId, state }));

    const completeEntry = { receiptId: receipt.receiptId, state: 'complete' };
    const partialEntry = { receiptId: partial.receiptId, state: 'partial' };
    const all = await entries();
    expect(all).toHaveLength(2);
    expect(all).toEqual(expect.arrayContaining([completeEntry, partialEntry]));
    expect(await entries({ state: 'complete' })).toEqual([completeEntry]);
    expect(await entries({ state: 'partial' })).toEqual([partialEntry]);
  } finally {
    await dispose();
  }
});

it('honors the gap cursor independently of the byte cursor in MCP artifact reads', async () => {
  const { call, reply, bytes, createReceipt, dispose } =
    await taggedArtifactFixture();
  try {
    const lostBytes = 3;
    const partial = await createReceipt('gap-read-operation', lostBytes);
    const readArgs = {
      receipt: partial.receiptId,
      cursor: 0,
      maxBytes: 64,
      decoder: 'utf-8',
    };
    const first = await call('io_artifact_read', readArgs, 'k1');
    expect(first).toMatchObject({
      data: bytes.toString('utf8'),
      cursor: bytes.length,
      gaps: {
        retainedRanges: 1,
        ranges: [
          {
            start: bytes.length,
            end: bytes.length + lostBytes,
            cause: 'cancel-discard',
          },
        ],
      },
    });

    expect(
      await call('io_artifact_read', { ...readArgs, gapCursor: '1' }, 'k1'),
    ).toMatchObject({
      data: bytes.toString('utf8'),
      cursor: bytes.length,
      gaps: {
        retainedRanges: 1,
        ranges: [],
        truncated: false,
        nextCursor: null,
      },
    });
    expect(
      await reply('io_artifact_read', { ...readArgs, gapCursor: '2' }, 'k1'),
    ).toMatchObject({
      ok: false,
      error: { code: 'STREAM_CURSOR_OUT_OF_RANGE' },
    });
  } finally {
    await dispose();
  }
});
