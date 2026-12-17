/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Retention anchors, receipt projection and readable-state rules.
 *
 * The retention deadline is the resolved anchor
 * `max(known of operationTerminalAt, finalizedAt, reconciledAt)` plus the
 * configured retention period, computed exactly once. While the owning terminal
 * instant or finalization is unknown the deadline stays null and the artifact is
 * pinned; cleanup completion is never substituted for either fact.
 */

import type {
  ArtifactManifest,
  ArtifactReceipt,
  ArtifactState,
  Iso8601,
  RetryTimestamp,
} from '../types.js';

export function isoFromRetry(timestamp: RetryTimestamp): Iso8601 {
  return new Date(timestamp).toISOString();
}

export function resolveRetentionDeadline(
  manifest: Pick<
    ArtifactManifest,
    'operationTerminalAt' | 'finalizedAt' | 'reconciledAt'
  >,
  retentionMs: number,
): RetryTimestamp | null {
  const { operationTerminalAt, finalizedAt, reconciledAt } = manifest;
  if (operationTerminalAt !== null) {
    // A live owner keeps its output pinned until the terminal instant is known
    // and the manifest is finalized or reconciled.
    const finalization = finalizedAt !== null ? finalizedAt : reconciledAt;
    if (finalization === null) {
      return null;
    }
    return Math.max(operationTerminalAt, finalization) + retentionMs;
  }
  // Reconciliation proves the owner is gone, so its own anchor resolves the
  // deadline instead of pinning a never-finalized orphan indefinitely.
  if (reconciledAt !== null) {
    return Math.max(reconciledAt, finalizedAt ?? 0) + retentionMs;
  }
  return null;
}

export function isReadableArtifactState(state: ArtifactState): boolean {
  return state === 'complete' || state === 'partial' || state === 'uncertain';
}

/**
 * May a caller carrying this tag see the artifact? The tag recorded on the
 * manifest at creation wins, so a restart cannot launder ownership. Without one
 * the live producing session decides, and when neither is known only the
 * explicit operator action or operator listing reaches it. An unstamped caller is the
 * single-client case and keeps the pre-tag behaviour.
 */
/**
 * Follow a page cursor while the visibility filter leaves a page empty and the
 * server says more records exist, so a caller never mistakes an all-foreign
 * page for the end of the list. Bounded: a server that keeps returning empty
 * pages with the same cursor cannot spin here.
 */
export async function collectVisible<T>(
  fetch: (cursor: string | null) => Promise<{
    items: T[];
    nextCursor: string | null;
  }>,
  visible: (item: T) => boolean,
  maxHops = 8,
): Promise<{ items: T[]; nextCursor: string | null }> {
  let cursor: string | null = null;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const page = await fetch(cursor);
    const items = page.items.filter(visible);
    if (items.length > 0 || page.nextCursor === null)
      return { items, nextCursor: page.nextCursor };
    if (page.nextCursor === cursor) return { items, nextCursor: null };
    cursor = page.nextCursor;
  }
  const last = await fetch(cursor);
  return { items: last.items.filter(visible), nextCursor: last.nextCursor };
}

export function artifactVisibleTo(
  receipt: { origin: { owner: { sessionId: string } } },
  clientKey: string,
  persistedTag: string | null,
  liveTag: string | null,
): boolean {
  // The recorded tag wins; the live session is the fallback. An empty tag is
  // the unstamped single-client case and matches only an unstamped caller, so
  // no caller bypasses the gate by arriving without a key.
  const tag = persistedTag ?? liveTag;
  // No shortcut for an empty key: it matches only another empty tag. A missing
  // tag is a legacy or fixture artifact whose owner cannot be proved, so it
  // belongs to the unstamped single-client case alone.
  if (tag === undefined || tag === null) return clientKey === '';
  return tag === clientKey;
}

export function receiptFor(
  manifest: ArtifactManifest,
  localPath: string,
  pinnedUntil: Iso8601 | null = null,
): ArtifactReceipt {
  return {
    receiptId: manifest.artifactId,
    artifactId: manifest.artifactId,
    hostId: manifest.hostId,
    installationId: manifest.installationId,
    origin: manifest.origin,
    byteRange: { start: 0, end: manifest.byteRange.end },
    state: manifest.state,
    digest: manifest.digest,
    mediaType: manifest.mediaType,
    localPath,
    pinnedUntil,
    expiresAt: manifest.expiresAt,
    retentionDeadline: manifest.retentionDeadline,
    releasedAt: manifest.releasedAt,
  };
}
