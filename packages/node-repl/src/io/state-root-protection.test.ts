/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DRAIN_CONTROL_DIRECTORY,
  DRAIN_CONTROL_RECORD,
  openDrainControlTransport,
  readDrainControlEndpoint,
} from './drain-control-transport.js';
import { loadOwnershipBootstrap } from './native-ownership.js';
import {
  currentWindowsUserSid,
  parseWhoamiUserSid,
  protectStateRoot,
  StateRootProtectionError,
  stateRootRepairCommand,
  stateRootRepairNextStep,
  windowsSystemTool,
} from './state-root-protection.js';

interface StateRootHelper {
  stateRootRepairCommand: (root: string, sid: string | null) => string;
  parseWhoamiUserSid: (output: string) => string | null;
  currentWindowsUserSid: (spawn?: unknown, env?: unknown) => string | null;
  windowsSystemTool: (name: string, env?: Record<string, string>) => string;
  inspectStateRootOwner: (
    root: string,
    bootstrap: unknown,
  ) => { state: string };
  ensureStateRoot: (options: {
    root: string;
    bootstrap: unknown;
    elevated: boolean;
    sid: string | null;
    runSetOwner?: (command: string, args: string[]) => unknown;
  }) => {
    state: string;
    command?: string;
    nextStep?: string;
    message?: string;
  };
}

function loadStateRootHelper(): Promise<StateRootHelper> {
  const helperUrl = pathToFileURL(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'scripts',
      'windows-state-root.mjs',
    ),
  ).href;
  return import(helperUrl) as Promise<StateRootHelper>;
}

const roots: string[] = [];

function loadTestBootstrap() {
  const declared = process.env['NATIVE_IO_DEVELOPMENT_ROOT'];
  return loadOwnershipBootstrap(
    declared === undefined ? {} : { root: declared },
  );
}

if (process.platform === 'win32') {
  // Loading the ownership bootstrap normalizes the process token's default
  // owner to TokenUser before test fixtures allocate temporary directories.
  loadTestBootstrap();
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'state-root-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('protectStateRoot', () => {
  it('protects a same-owner tree in place and stays idempotent', () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'child'));
    fs.writeFileSync(path.join(root, 'child', 'data.txt'), 'payload');
    protectStateRoot(root);
    protectStateRoot(root);
    expect(fs.readFileSync(path.join(root, 'child', 'data.txt'), 'utf8')).toBe(
      'payload',
    );
    if (process.platform !== 'win32') {
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    }
  });

  it('creates a missing root with private ownership', () => {
    const base = makeRoot();
    const missing = path.join(base, 'created');
    protectStateRoot(missing);
    expect(fs.statSync(missing).isDirectory()).toBe(true);
  });

  it('classifies elevated vs non-elevated Windows whoami group outputs for setup preflight', async () => {
    const helperUrl = pathToFileURL(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        '..',
        '..',
        'scripts',
        'windows-elevation.mjs',
      ),
    ).href;
    const { classifyWindowsWhoamiGroups, ELEVATED_WINDOWS_NOTICE } =
      (await import(helperUrl)) as {
        classifyWindowsWhoamiGroups: (csv: string) => {
          elevated: boolean;
          highMandatory: boolean;
          adminGroupOwner: boolean;
        };
        ELEVATED_WINDOWS_NOTICE: string;
      };
    const elevatedCsv = [
      '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
      '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner"',
      '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""',
    ].join('\r\n');
    expect(classifyWindowsWhoamiGroups(elevatedCsv)).toEqual({
      elevated: true,
      highMandatory: true,
      adminGroupOwner: true,
    });

    const filteredCsv = [
      '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
      '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
      '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
    ].join('\r\n');
    expect(classifyWindowsWhoamiGroups(filteredCsv)).toEqual({
      elevated: false,
      highMandatory: false,
      adminGroupOwner: false,
    });
    // Elevation is informational: one line, no refusal wording, and setup has
    // no escape-hatch flag because nothing refuses.
    expect(ELEVATED_WINDOWS_NOTICE).not.toMatch(/\n/);
    expect(ELEVATED_WINDOWS_NOTICE).not.toMatch(
      /allow-elevated|refus|re-run|non-elevated terminal/i,
    );
    const setupSource = fs.readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        '..',
        '..',
        'scripts',
        'setup.mjs',
      ),
      'utf8',
    );
    expect(setupSource).not.toMatch(/allow-elevated/);
    expect(setupSource).not.toMatch(/fail\(\s*'windows shell elevation'/);
  });
});

if (process.platform !== 'win32') {
  describe('protectStateRoot posix policy', () => {
    it('refuses a root path that is itself a link to a real directory', () => {
      // POSIX protection secures the root itself: same-owner, 0700, and never
      // a link. Inside the owner-only root only the owner can make links, so
      // the tree needs no scan — the boundary is the root.
      const base = makeRoot();
      const real = path.join(base, 'real-root');
      fs.mkdirSync(real);
      const link = path.join(base, 'linked-root');
      fs.symlinkSync(real, link, 'dir');
      expect(() => protectStateRoot(link)).toThrow(
        /protect|link|private|locked/i,
      );
    });
  });
}

if (process.platform === 'win32') {
  describe('protectStateRoot win32 native policy', () => {
    it('refuses a tree containing a link rather than trusting it', () => {
      const root = makeRoot();
      fs.writeFileSync(path.join(root, 'real.txt'), 'x');
      const link = path.join(root, 'link');
      fs.symlinkSync(path.join(root, 'real.txt'), link, 'junction');
      expect(() => protectStateRoot(root)).toThrow(/protect|link|reparse/i);
    });

    it('exposes secureDirectory through the provisioned bootstrap', () => {
      const loaded = loadTestBootstrap();
      if (!loaded.available) {
        // A development host without the native bundle cannot evaluate the
        // policy; absence is a capability fact, not a test skip.
        expect(loaded.available).toBe(true);
        return;
      }
      expect(typeof loaded.bootstrap.secureDirectory).toBe('function');
      expect(typeof loaded.bootstrap.verifyPrivatePath).toBe('function');
      expect(typeof loaded.bootstrap.createPrivateFile).toBe('function');
    });

    it('creates TokenUser-owned state and drain-control paths that survive re-protection', async () => {
      const loaded = loadTestBootstrap();
      if (!loaded.available) {
        expect(loaded.available).toBe(true);
        return;
      }
      const parent = makeRoot();
      const stateDir = path.join(parent, 'nested', 'state');
      protectStateRoot(stateDir);
      expect(loaded.bootstrap.verifyPrivatePath?.(stateDir)).toMatchObject({
        ok: true,
      });
      const exclusiveFile = path.join(stateDir, 'exclusive.json');
      expect(loaded.bootstrap.createPrivateFile?.(exclusiveFile)).toMatchObject(
        { ok: true },
      );
      expect(loaded.bootstrap.createPrivateFile?.(exclusiveFile)).toMatchObject(
        { ok: false, code: 'NATIVE_ALREADY_EXISTS' },
      );
      expect(loaded.bootstrap.verifyPrivatePath?.(exclusiveFile)).toMatchObject(
        { ok: true },
      );

      const transport = await openDrainControlTransport({
        directory: stateDir,
        installationId: 'inst-s8-witness',
        brokerInstance: 'broker-s8-witness',
        installationLifetimeOwned: true,
        resultMaxBytes: 64 * 1024,
        requestMaxBytes: 16 * 1024,
        dispatch: async () => ({
          content: [{ type: 'text', text: 'ok' }],
        }),
      });
      try {
        const endpoint = await readDrainControlEndpoint(stateDir);
        expect(endpoint.installationId).toBe('inst-s8-witness');
        expect(
          loaded.bootstrap.verifyPrivatePath?.(
            path.join(stateDir, DRAIN_CONTROL_DIRECTORY),
          ),
        ).toMatchObject({ ok: true });
        expect(
          loaded.bootstrap.verifyPrivatePath?.(
            path.join(stateDir, DRAIN_CONTROL_DIRECTORY, DRAIN_CONTROL_RECORD),
          ),
        ).toMatchObject({ ok: true });
        // Simulates a second startup / broker re-check over the populated tree.
        expect(() => protectStateRoot(stateDir)).not.toThrow();
      } finally {
        await transport.close();
      }
    });

    it('normalizes an inherited loose child DACL to the protected root policy', () => {
      const loaded = loadTestBootstrap();
      if (!loaded.available || loaded.bootstrap.secureDirectory === undefined) {
        expect(loaded.available).toBe(true);
        return;
      }
      const root = makeRoot();
      const child = path.join(root, 'loose');
      fs.mkdirSync(child);
      fs.writeFileSync(path.join(child, 'data.txt'), 'payload');
      const result = loaded.bootstrap.secureDirectory(root);
      expect(result).toMatchObject({ ok: true });
      const verify = loaded.bootstrap.verifyPrivatePath;
      expect(verify?.(root)).toMatchObject({ ok: true });
      expect(verify?.(child)).toMatchObject({ ok: true });
      expect(verify?.(path.join(child, 'data.txt'))).toMatchObject({
        ok: true,
      });
    });

    it('refuses a foreign-writer grant on a child after protection', () => {
      const loaded = loadTestBootstrap();
      if (!loaded.available || loaded.bootstrap.secureDirectory === undefined) {
        expect(loaded.available).toBe(true);
        return;
      }
      const root = makeRoot();
      fs.writeFileSync(path.join(root, 'data.txt'), 'payload');
      expect(loaded.bootstrap.secureDirectory(root)).toMatchObject({
        ok: true,
      });
      // Everyone-grant on the child file must be refused by verification.
      const file = path.join(root, 'data.txt');
      // No try/catch: if icacls cannot grant here, the test must fail, not
      // quietly stop asserting.
      execFileSync('icacls', [file, '/grant', 'Everyone:(W)'], {
        stdio: 'pipe',
      });
      expect(loaded.bootstrap.verifyPrivatePath?.(file)).toMatchObject({
        ok: false,
      });
      execFileSync('icacls', [file, '/remove:d', 'Everyone'], {
        stdio: 'pipe',
      });
      execFileSync('icacls', [file, '/reset'], { stdio: 'pipe' });
    });
  });
}

if (process.platform === 'win32') {
  describe('pre-fix Administrators-owned state root', () => {
    const ADMINISTRATORS = '*S-1-5-32-544';

    /** Creates a root a pre-fix elevated run would have left behind. */
    function makeAdministratorsOwnedRoot(withChild: boolean): string {
      const root = path.join(makeRoot(), 'node-repl-io');
      fs.mkdirSync(root);
      if (withChild) fs.writeFileSync(path.join(root, 'installation-id'), 'x');
      // Needs an elevated shell. There is no fallback: an unelevated process
      // cannot hand ownership to Administrators, so this fails loudly there.
      execFileSync(
        'icacls',
        [root, '/setowner', ADMINISTRATORS, '/T', '/C', '/Q'],
        { stdio: 'pipe', windowsHide: true },
      );
      return root;
    }

    function bootstrapOrFail() {
      const loaded = loadTestBootstrap();
      expect(loaded.available).toBe(true);
      if (!loaded.available) throw new Error('native bootstrap unavailable');
      return loaded.bootstrap;
    }

    it('is refused by the server path with the exact repair command as nextStep, and the printed command repairs it', async () => {
      const helper = await loadStateRootHelper();
      const bootstrap = bootstrapOrFail();
      const root = makeAdministratorsOwnedRoot(true);
      expect(helper.inspectStateRootOwner(root, bootstrap)).toMatchObject({
        state: 'foreign-owner',
      });

      let refusal: unknown;
      try {
        protectStateRoot(root);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(StateRootProtectionError);
      const failure = refusal as StateRootProtectionError;
      const sid = helper.currentWindowsUserSid();
      const command = helper.stateRootRepairCommand(root, sid);
      expect(failure.detail).toMatchObject({ code: 'NATIVE_FOREIGN_OWNER' });
      expect(failure.nextStep).toBe(stateRootRepairNextStep(root, sid));
      expect(failure.nextStep).toContain(command);
      expect(failure.message).toContain(command);
      // Setup (mjs) and the server (ts) print the same line.
      expect(stateRootRepairCommand(root, sid)).toBe(command);

      // The witness runs the printed line itself, not a paraphrase of it.
      execSync(command, { stdio: 'pipe', windowsHide: true });
      expect(() => protectStateRoot(root)).not.toThrow();
      expect(helper.inspectStateRootOwner(root, bootstrap)).toMatchObject({
        state: 'ok',
      });
      expect(
        bootstrap.verifyPrivatePath?.(path.join(root, 'installation-id')),
      ).toMatchObject({ ok: true });
    });

    it('is refused when only a child is Administrators-owned, with the same recursive command', async () => {
      const helper = await loadStateRootHelper();
      const root = path.join(makeRoot(), 'node-repl-io');
      protectStateRoot(root);
      const child = path.join(root, 'journal.log');
      fs.writeFileSync(child, 'x');
      execFileSync('icacls', [child, '/setowner', ADMINISTRATORS], {
        stdio: 'pipe',
        windowsHide: true,
      });
      expect(() => protectStateRoot(root)).toThrow(/setowner/);
      const sid = helper.currentWindowsUserSid();
      execSync(helper.stateRootRepairCommand(root, sid), {
        stdio: 'pipe',
        windowsHide: true,
      });
      expect(() => protectStateRoot(root)).not.toThrow();
    });

    it('is repaired by an elevated setup: owner back to the user, private ACL reapplied, then the server accepts it', async () => {
      const helper = await loadStateRootHelper();
      const bootstrap = bootstrapOrFail();
      const root = makeAdministratorsOwnedRoot(true);
      const outcome = helper.ensureStateRoot({
        root,
        bootstrap,
        elevated: true,
        sid: helper.currentWindowsUserSid(),
      });
      expect(outcome).toMatchObject({ state: 'repaired' });
      expect(bootstrap.verifyPrivatePath?.(root)).toMatchObject({ ok: true });
      expect(
        bootstrap.verifyPrivatePath?.(path.join(root, 'installation-id')),
      ).toMatchObject({ ok: true });
      expect(() => protectStateRoot(root)).not.toThrow();
    });

    it('is left untouched by an unelevated setup, which returns the exact command', async () => {
      const helper = await loadStateRootHelper();
      const bootstrap = bootstrapOrFail();
      const root = makeAdministratorsOwnedRoot(true);
      const sid = helper.currentWindowsUserSid();
      const outcome = helper.ensureStateRoot({
        root,
        bootstrap,
        elevated: false,
        sid,
      });
      expect(outcome.state).toBe('needs-elevated-repair');
      expect(outcome.command).toBe(helper.stateRootRepairCommand(root, sid));
      expect(outcome.nextStep).toContain(outcome.command);
      // Nothing changed: still foreign-owned.
      expect(helper.inspectStateRootOwner(root, bootstrap)).toMatchObject({
        state: 'foreign-owner',
      });
    });

    it('reports an absent root and an already-correct root without touching anything', async () => {
      const helper = await loadStateRootHelper();
      const bootstrap = bootstrapOrFail();
      const sid = helper.currentWindowsUserSid();
      const absent = path.join(makeRoot(), 'nope');
      expect(
        helper.ensureStateRoot({
          root: absent,
          bootstrap,
          elevated: true,
          sid,
        }).state,
      ).toBe('absent');
      expect(fs.existsSync(absent)).toBe(false);
      const good = path.join(makeRoot(), 'good');
      protectStateRoot(good);
      expect(
        helper.ensureStateRoot({
          root: good,
          bootstrap,
          elevated: false,
          sid,
        }).state,
      ).toBe('ok');
    });
  });
}

describe('state-root repair names the owner by SID, never by account name', () => {
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

  it('reads the SID from whoami /user csv whatever form the name column takes', async () => {
    const helper = await loadStateRootHelper();
    const outputs = [
      `"workstation\\alex","${SID}"\r\n`,
      // Bare name: the host form that made a composed WORKGROUP\alex fail.
      `"alex","${SID}"\n`,
      `"AzureAD\\Alex Q. Public","${SID}"`,
    ];
    for (const output of outputs) {
      expect(parseWhoamiUserSid(output)).toBe(SID);
      expect(helper.parseWhoamiUserSid(output)).toBe(SID);
    }
    for (const output of ['', 'alex', '"alex","not-a-sid"']) {
      expect(parseWhoamiUserSid(output)).toBeNull();
      expect(helper.parseWhoamiUserSid(output)).toBeNull();
    }
  });

  it('prints the same *SID command from setup and the server', async () => {
    const helper = await loadStateRootHelper();
    const root = 'C:\\Users\\probe\\AppData\\Local\\node-repl-io';
    const expected = `icacls "${root}" /setowner *${SID} /T /C /Q`;
    expect(stateRootRepairCommand(root, SID)).toBe(expected);
    expect(helper.stateRootRepairCommand(root, SID)).toBe(expected);
    expect(stateRootRepairNextStep(root, SID)).toContain(expected);
  });

  it('hands icacls *SID when elevated, and runs nothing without a SID', async () => {
    const helper = await loadStateRootHelper();
    const root = makeRoot();
    let secured = 0;
    const bootstrap = {
      secureDirectory: () =>
        ++secured === 1
          ? { ok: false, code: 'NATIVE_FOREIGN_OWNER', message: 'foreign' }
          : { ok: true },
    };
    const calls: Array<{ command: string; args: string[] }> = [];
    const runSetOwner = (command: string, args: string[]) =>
      calls.push({ command, args });

    expect(
      helper.ensureStateRoot({
        root,
        bootstrap,
        elevated: true,
        sid: SID,
        runSetOwner,
      }),
    ).toMatchObject({ state: 'repaired' });
    expect(calls).toEqual([
      {
        command: helper.windowsSystemTool('icacls.exe'),
        args: [root, '/setowner', `*${SID}`, '/T', '/C', '/Q'],
      },
    ]);

    secured = 0;
    calls.length = 0;
    expect(
      helper.ensureStateRoot({
        root,
        bootstrap,
        elevated: true,
        sid: null,
        runSetOwner,
      }),
    ).toMatchObject({ state: 'failed' });
    expect(calls).toEqual([]);
  });
});

describe('Windows tools are spawned from System32, never found through PATH', () => {
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  const env = { SystemRoot: 'D:\\Win' };
  const csv = `"alex","${SID}"\r\n`;

  /** Records the executable and arguments it is asked to run. */
  function recorder(stdout: string) {
    const calls: Array<{ file: string; args: string[] }> = [];
    const spawn = (file: string, args: string[]) => {
      calls.push({ file, args });
      return { status: 0, stdout };
    };
    return { calls, spawn };
  }

  it('names the tool by its absolute System32 path, the same from setup and the server', async () => {
    const helper = await loadStateRootHelper();
    expect(windowsSystemTool('whoami.exe', env)).toBe(
      'D:\\Win\\System32\\whoami.exe',
    );
    expect(helper.windowsSystemTool('whoami.exe', env)).toBe(
      windowsSystemTool('whoami.exe', env),
    );
    expect(windowsSystemTool('icacls.exe', { windir: 'E:\\W' })).toBe(
      'E:\\W\\System32\\icacls.exe',
    );
    expect(windowsSystemTool('whoami.exe', {})).toBe(
      'C:\\Windows\\System32\\whoami.exe',
    );
    expect(path.win32.isAbsolute(windowsSystemTool('whoami.exe', {}))).toBe(
      true,
    );
  });

  it('reads the token SID through System32 whoami, not a bare whoami.exe that PATH may resolve to Git coreutils', async () => {
    const helper = await loadStateRootHelper();
    const expectedFile = 'D:\\Win\\System32\\whoami.exe';
    const server = recorder(csv);
    expect(currentWindowsUserSid(server.spawn, env)).toBe(SID);
    expect(server.calls).toEqual([
      { file: expectedFile, args: ['/user', '/fo', 'csv', '/nh'] },
    ]);
    const setup = recorder(csv);
    expect(helper.currentWindowsUserSid(setup.spawn, env)).toBe(SID);
    expect(setup.calls).toEqual(server.calls);
  });

  it('asks System32 whoami for the token groups when it detects elevation', async () => {
    const elevationUrl = pathToFileURL(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        '..',
        '..',
        'scripts',
        'windows-elevation.mjs',
      ),
    ).href;
    const { detectWindowsElevation } = (await import(elevationUrl)) as {
      detectWindowsElevation: (
        platform: string,
        spawn: unknown,
        env: unknown,
      ) => { elevated: boolean };
    };
    const probe = recorder(
      '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""',
    );
    expect(detectWindowsElevation('win32', probe.spawn, env)).toMatchObject({
      elevated: true,
    });
    expect(probe.calls).toEqual([
      {
        file: 'D:\\Win\\System32\\whoami.exe',
        args: ['/groups', '/fo', 'csv', '/nh'],
      },
    ]);
  });
});
if (process.platform === 'win32') {
  describe('current user SID on Windows', () => {
    it("reads this process token's SID, the same from setup and the server", async () => {
      const helper = await loadStateRootHelper();
      const sid = currentWindowsUserSid();
      expect(sid).toMatch(/^S-1-5-\d+(?:-\d+)+$/);
      expect(helper.currentWindowsUserSid()).toBe(sid);
      expect(stateRootRepairCommand('C:\\x', sid)).toBe(
        `icacls "C:\\x" /setowner *${sid} /T /C /Q`,
      );
    });
  });
}
