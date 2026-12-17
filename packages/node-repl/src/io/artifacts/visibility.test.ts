/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { parseManifest } from './manifest.js';
import { artifactVisibleTo, collectVisible, receiptFor } from './retention.js';
import type { ArtifactManifest } from '../types.js';

const manifest: ArtifactManifest = {
  schemaVersion: 1,
  artifactId: 'a'.repeat(32),
  installationId: 'installation',
  hostId: 'host',
  producer: {
    brokerInstance: 'broker',
    workerIncarnation: null,
    backend: 'rust',
    version: '0.29.1',
  },
  origin: {
    requestId: 'r1.1800000000000.' + 'a'.repeat(32),
    owner: {
      hostId: 'host',
      brokerInstance: 'broker',
      sessionId: 's-fixture',
      generation: 1,
    },
    workerIncarnation: null,
    streamNumber: 1,
    direction: 'out',
    kind: 'operation',
    operationId: 'op',
    name: 'stdout',
  },
  byteRange: { start: 0, end: 8 },
  state: 'complete',
  digest: null,
  mediaType: 'application/octet-stream',
  createdAt: '2026-12-08T00:00:00.000Z',
  operationTerminalAt: null,
  finalizedAt: null,
  reconciledAt: null,
  retentionDeadline: 1_800_000_000_000,
  expiresAt: '2026-12-08T01:00:00.000Z',
  releasedAt: null,
  cleanup: { scope: 'job', complete: true },
  data: { file: `${'a'.repeat(32)}.bin`, reservedBytes: 8 },
  partialFile: null,
};

describe('the owner tag recorded on an artifact', () => {
  it('survives a manifest round trip and reaches the receipt', () => {
    const parsed = parseManifest({ ...manifest, clientKey: 'k1' });
    expect(parsed.clientKey).toBe('k1');
    // The tag stays on the manifest: it must never reach a client reply.
    expect(receiptFor(parsed, '/tmp/data.bin')).not.toHaveProperty('clientKey');
    // A manifest written before tags existed carries none, and stays readable.
    const legacy = parseManifest(manifest);
    expect(legacy.clientKey).toBeUndefined();
  });

  it('refuses a tag that is not a bounded label', () => {
    expect(() =>
      parseManifest({ ...manifest, clientKey: 'x'.repeat(257) }),
    ).toThrow(/client tag/);
    expect(() => parseManifest({ ...manifest, clientKey: 7 })).toThrow(
      /client tag/,
    );
  });

  it('decides ownership from the recorded tag before the live session', () => {
    const recorded = receiptFor(
      parseManifest({ ...manifest, clientKey: 'k1' }),
      '/tmp/data.bin',
    );
    // The persisted tag wins even when the live session says otherwise.
    expect(artifactVisibleTo(recorded, 'k1', 'k1', null)).toBe(true);
    expect(artifactVisibleTo(recorded, 'k2', 'k1', 'k2')).toBe(false);
    // An empty tag is the unstamped single-client case and matches only an
    // unstamped caller: no caller bypasses the gate by arriving without a key.
    expect(artifactVisibleTo(recorded, '', 'k1', '')).toBe(false);
    expect(artifactVisibleTo(recorded, 'k2', '', null)).toBe(false);
    expect(artifactVisibleTo(recorded, '', '', null)).toBe(true);
  });

  it('falls back to the live producing session, and refuses when neither is known', () => {
    const untagged = receiptFor(parseManifest(manifest), '/tmp/data.bin');
    expect(artifactVisibleTo(untagged, 'k1', null, 'k1')).toBe(true);
    expect(artifactVisibleTo(untagged, 'k2', null, 'k1')).toBe(false);
    // No persisted tag and no live session: a legacy or fixture artifact, which
    // belongs to the unstamped single-client case and never to a stamped caller.
    expect(artifactVisibleTo(untagged, 'k1', null, null)).toBe(false);
    expect(artifactVisibleTo(untagged, '', null, null)).toBe(true);
    // An empty tag persisted at capture is a real tag: it matches only an
    // unstamped caller, after the restart that loses the live session.
    expect(artifactVisibleTo(untagged, '', '', null)).toBe(true);
    expect(artifactVisibleTo(untagged, 'k1', '', 'k1')).toBe(false);
  });
});

describe('a page cut short by the visibility filter', () => {
  it('walks to the caller’s artifacts and keeps a continuation cursor', async () => {
    const pages = [
      { items: ['a', 'b'], nextCursor: 'b' },
      { items: ['c'], nextCursor: 'c' },
      { items: ['d'], nextCursor: null },
    ];
    const seen: Array<string | null> = [];
    const result = await collectVisible(
      async (cursor) => {
        seen.push(cursor);
        const index =
          cursor === null
            ? 0
            : pages.findIndex((p) => p.nextCursor === cursor) + 1;
        return pages[index] ?? { items: [], nextCursor: null };
      },
      (item) => item === 'c' || item === 'd',
    );
    expect(result.items).toEqual(['c']);
    // The first page was entirely another client's: the walk continued, and the
    // caller still gets a cursor because the last page ended with more records.
    expect(seen).toEqual([null, 'b']);
    expect(result.nextCursor).toBe('c');
  });

  it('does not spin on a server that repeats a cursor', async () => {
    const result = await collectVisible(
      async () => ({ items: ['x'], nextCursor: 'same' }),
      () => false,
    );
    expect(result.items).toEqual([]);
    expect(result.nextCursor).toBeNull();
  });

  it('stops as soon as a page holds something visible', async () => {
    let calls = 0;
    const result = await collectVisible(
      async () => {
        calls += 1;
        return { items: ['mine'], nextCursor: 'next' };
      },
      () => true,
    );
    expect(calls).toBe(1);
    expect(result.items).toEqual(['mine']);
    expect(result.nextCursor).toBe('next');
  });
});
