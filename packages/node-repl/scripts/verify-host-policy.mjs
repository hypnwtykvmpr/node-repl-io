/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// Installed-artifact native target policy (D1). The installed package smoke
// deletes the explicit development root, so a target that the ownership
// loader admits only through that root (darwin-x64, linux-arm64) can never
// verify from the installed artifact and must be refused up front with an
// actionable referral, not after a build. Targets admitted from installed
// bundles verify normally, qualified or development-unqualified.
export const QUALIFIED_TARGETS = ['win32-x64', 'darwin-arm64'];
export const INSTALLED_VERIFIABLE_TARGETS = [
  ...QUALIFIED_TARGETS,
  'win32-arm64',
  'linux-x64',
];
export const DEVELOPMENT_ROOT_ONLY_TARGETS = ['darwin-x64', 'linux-arm64'];

export function resolveNativeExpectation(argv, platform, arch) {
  const hostTarget = `${platform}-${arch}`;
  const index = argv.indexOf('--native-expectation');
  const explicit = index >= 0;
  if (explicit && !argv[index + 1]) {
    throw new Error('missing --native-expectation');
  }
  const expectation = explicit ? argv[index + 1] : hostTarget;
  if (DEVELOPMENT_ROOT_ONLY_TARGETS.includes(expectation)) {
    throw new Error(
      `native target ${expectation} loads only through the explicit development root, ` +
        'which the installed package never carries, so the artifact cannot be verified ' +
        'for it here; use the development lane (the package test suites in a checkout ' +
        'with the native development root provisioned) instead',
    );
  }
  if (!INSTALLED_VERIFIABLE_TARGETS.includes(expectation)) {
    throw new Error(
      explicit
        ? `--native-expectation must be a platform-architecture pair, received ${expectation}`
        : `host ${hostTarget} has no native target; the artifact cannot be verified here`,
    );
  }
  if (expectation !== hostTarget) {
    throw new Error(
      `native expectation ${expectation} cannot run on ${hostTarget}`,
    );
  }
  return expectation;
}
