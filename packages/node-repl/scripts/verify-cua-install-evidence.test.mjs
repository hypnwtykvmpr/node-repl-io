/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// Fixtures reproduce npm 12.2.1's real blocked-script output shape: the
// correction must distinguish the SDK's own warning entry from an unrelated
// blocked package plus the generic hint, which the old loose matcher could
// not.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { hasBlockedScriptEvidence } from './verify-cua-install-evidence.mjs';

const HEADING =
  'npm warn install-scripts 2 packages had install scripts blocked because they are not covered by allowScripts:';
const SDK_ENTRY =
  'npm warn install-scripts   @qwen-code/cua-sdk@0.29.0 (postinstall: node install.mjs)';
const OTHER_ENTRY =
  'npm warn install-scripts   some-other-package@1.0.0 (postinstall: node build.js)';
const HINT =
  'npm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.';

test('the real warning naming the installed SDK version is evidence', () => {
  const output = [HEADING, OTHER_ENTRY, SDK_ENTRY, HINT].join('\n');
  assert.equal(hasBlockedScriptEvidence(output, '0.29.0'), true);
});

test('an unrelated blocked package plus the generic hint is not evidence', () => {
  // This input passes the old /install-scripts|blocked/i matcher while the
  // CUA payload is missing for some other reason.
  const output = [HEADING, OTHER_ENTRY, HINT].join('\n');
  assert.equal(hasBlockedScriptEvidence(output, '0.29.0'), false);
});

test('a different SDK version is not evidence for the installed one', () => {
  const output = [HEADING, SDK_ENTRY, HINT].join('\n');
  assert.equal(hasBlockedScriptEvidence(output, '0.30.0'), false);
});

test('the heading alone or a zero-blocked notice is not evidence', () => {
  assert.equal(hasBlockedScriptEvidence(HEADING, '0.29.0'), false);
  assert.equal(
    hasBlockedScriptEvidence(
      'npm warn install-scripts 0 packages had install scripts blocked',
      '0.29.0',
    ),
    false,
  );
  assert.equal(hasBlockedScriptEvidence('', '0.29.0'), false);
});
