/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// npm >= 12 blocked-postinstall evidence. npm prints one install-scripts
// warning block when dependency lifecycle scripts are blocked; the payload
// being absent only proves the block when the warning entry names the SDK
// itself at the installed version, not when some other package was blocked
// or a generic hint line appears. The wording comes from npm 12's own
// output, verified against npm 12.2.1:
//   npm warn install-scripts 1 package had install scripts blocked because
//   they are not covered by allowScripts:
//   npm warn install-scripts   <pkg>@<version> (postinstall: <cmd>)
export function hasBlockedScriptEvidence(installOutput, sdkVersion) {
  if (typeof installOutput !== 'string' || typeof sdkVersion !== 'string') {
    return false;
  }
  const escaped = sdkVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const entry = new RegExp(
    `npm warn install-scripts\\s+@qwen-code/cua-sdk@${escaped}\\s+\\(postinstall`,
  );
  const heading =
    /install scripts blocked because they are not covered by allowScripts/;
  return heading.test(installOutput) && entry.test(installOutput);
}
