/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Node's `net` servers create Windows named pipes with the default named-pipe
 * descriptor, which lets Everyone and Anonymous open them for reading. The
 * native addon replaces that DACL with the one its own pipes get: the current
 * user and SYSTEM only. Remote clients stay possible for anyone holding those
 * credentials, because only the pipe's creator can set
 * PIPE_REJECT_REMOTE_CLIENTS. Call it once a server listens, before its name
 * is handed out.
 */

import {
  loadOwnershipBootstrap,
  type OwnershipBootstrap,
} from './native-ownership.js';

export type NodePipeSecurity =
  | { readonly ok: true; readonly sddl: string }
  | { readonly ok: false; readonly detail: string };

const UNAVAILABLE = 'the native addon cannot restrict named-pipe access';

function loadedBootstrap(): OwnershipBootstrap | undefined {
  const declared = process.env['NATIVE_IO_DEVELOPMENT_ROOT'];
  const loaded = loadOwnershipBootstrap(
    declared === undefined ? {} : { root: declared },
  );
  return loaded.available ? loaded.bootstrap : undefined;
}

function securePipeOf(bootstrap?: OwnershipBootstrap) {
  return bootstrap?.securePipe ?? loadedBootstrap()?.securePipe;
}

/**
 * Why pipes cannot be restricted here (no provisioned addon, or one without
 * the export), or undefined when they can. A caller that has not opened a pipe
 * yet uses this to decline to open it; one that has must refuse, not continue.
 */
export function nodePipeSecurityUnavailable(
  bootstrap?: OwnershipBootstrap,
): string | undefined {
  return securePipeOf(bootstrap) === undefined ? UNAVAILABLE : undefined;
}

/**
 * Restricts a pipe this process serves. `bootstrap` is the caller's addon when
 * it has one that can do this; otherwise the provisioned addon is loaded. An
 * unavailable capability is a refusal, never a pass.
 */
export function secureNodePipe(
  name: string,
  bootstrap?: OwnershipBootstrap,
): NodePipeSecurity {
  const secure = securePipeOf(bootstrap);
  if (secure === undefined) {
    return { ok: false, detail: UNAVAILABLE };
  }
  const result = secure(name);
  return result.ok
    ? { ok: true, sddl: result.sddl }
    : { ok: false, detail: `${result.code}: ${result.message}` };
}
