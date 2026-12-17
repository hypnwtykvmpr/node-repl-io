/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BackendDescriptor,
  CapabilitySet,
  SessionDescriptor,
} from '../io/types.js';

/**
 * Compact session summary returned by session_open and js_reset.
 *
 * A descriptor used to carry the whole capability set and the whole limit
 * table. Both are install-wide: every session on a host reports the same
 * values, io_capabilities exists to report them, and repeating them in a
 * session reply costs several kilobytes per call. The summary keeps what
 * identifies *this* session (its backend and build identity) and the names of
 * what is live, then points at io_capabilities for detail.
 */
export interface SessionSummary {
  /** Broker, kernel and native backend the session runs on, with versions. */
  readonly backend: BackendDescriptor;
  /** Identity of the build serving this session. */
  readonly build: {
    readonly protocolVersion: string;
    readonly configVersion: number;
  };
  /** Names of the capabilities this session reports as supported, sorted. */
  readonly features: readonly string[];
  /** Names of the capabilities this session reports as unavailable, sorted. */
  readonly unavailable: readonly string[];
  /** Where the full feature detail and the limits live. */
  readonly detail: string;
}

/** A descriptor whose capability set and limits are replaced by the summary. */
export type SummarizedSession = Omit<
  SessionDescriptor,
  'capabilities' | 'limits'
> & { readonly summary: SessionSummary };

export const SESSION_SUMMARY_DETAIL =
  'Full capability details and limits are in io_capabilities.';

export function summarizeSession(
  descriptor: SessionDescriptor,
): SummarizedSession {
  const { capabilities, limits: _limits, ...rest } = descriptor;
  // The limit table is deliberately dropped; it stays in io_capabilities.
  void _limits;
  const names = Object.keys(capabilities.features).sort();
  const features: string[] = [];
  const unavailable: string[] = [];
  for (const name of names) {
    const state =
      capabilities.features[name as keyof CapabilitySet['features']];
    (state.supported === true ? features : unavailable).push(name);
  }
  return {
    ...rest,
    summary: {
      backend: descriptor.backend,
      build: {
        protocolVersion: descriptor.protocolVersion,
        configVersion: descriptor.configVersion,
      },
      features,
      unavailable,
      detail: SESSION_SUMMARY_DETAIL,
    },
  };
}
