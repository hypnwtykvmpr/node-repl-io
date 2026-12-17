#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveExperimentalStateDirectory } from './experimental.js';
import {
  DurableAdmissionService,
  INSTALLATION_ID_FILE,
} from './io/admission.js';
import type { AdmissionRecord } from './io/admission-types.js';
import { JOURNAL_FILE_NAME } from './io/journal.js';
import { loadOwnershipBootstrap } from './io/native-ownership.js';
import {
  createProcessTreeService,
  sessionKernelExitObserver,
} from './io/process-tree.js';
import { windowsSystemTool } from './io/state-root-protection.js';
import { isOwner } from './io/validation.js';

const capacityKey = 'sessions.admitted';
const journalLimit = 268_435_456;
const sessionPattern = /^s-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const usage =
  'npm run recover-slots -- --backup <copy> --hub-port <port> [--state-dir <dir>] [--session <session-id> ...] [--apply]';

class RecoveryRefusal extends Error {
  constructor(
    message: string,
    readonly nextStep: string,
  ) {
    super(message);
  }
}

function canonical(target: string, directory: boolean, label: string) {
  const path = resolve(target);
  const stats = lstatSync(path);
  const real = realpathSync.native(path);
  const samePath =
    process.platform === 'win32'
      ? real.toLowerCase() === path.toLowerCase()
      : real === path;
  if (
    !samePath ||
    stats.isSymbolicLink() ||
    (directory ? !stats.isDirectory() : !stats.isFile() || stats.nlink !== 1)
  ) {
    throw new RecoveryRefusal(
      'The ' +
        label +
        ' must be a canonical ' +
        (directory ? 'directory' : 'regular file') +
        '.',
      'Use its real path and replace any links with the expected directory or a separate journal copy.',
    );
  }
  return { path, stats };
}

function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readBackup(path: string, journal: string): string {
  const backup = canonical(path, false, 'backup');
  const live = lstatSync(journal);
  const fd = openSync(
    backup.path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = fstatSync(fd);
    if (
      opened.dev !== backup.stats.dev ||
      opened.ino !== backup.stats.ino ||
      opened.nlink !== 1 ||
      !opened.isFile() ||
      (opened.dev === live.dev && opened.ino === live.ino) ||
      opened.size > journalLimit
    ) {
      throw new RecoveryRefusal(
        'The backup is not a separate journal copy within the size limit.',
        'Copy the stopped broker journal to a new file outside the state root.',
      );
    }
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (
      after.mtimeMs !== opened.mtimeMs ||
      after.size !== opened.size ||
      offset !== bytes.length
    ) {
      throw new RecoveryRefusal(
        'The backup changed while it was read.',
        'Make a fresh copy while the hub is stopped.',
      );
    }
    return sha(bytes);
  } finally {
    closeSync(fd);
  }
}

function assertLoopbackOffline(
  port: number,
  host: '127.0.0.1' | '::1',
): Promise<void> {
  return new Promise((accept, reject) => {
    const socket = createConnection({ host, port, timeout: 1500 });
    const refuse = (reason: string) => {
      socket.destroy();
      reject(
        new RecoveryRefusal(
          'The hub port ' +
            port +
            ' on ' +
            host +
            ' is not proved offline (' +
            reason +
            ').',
          'Stop the hub and its broker, verify the port number, and retry.',
        ),
      );
    };
    socket.once('connect', () => refuse('a listener answered'));
    socket.once('timeout', () => refuse('the local probe timed out'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (
        error.code === 'ECONNREFUSED' ||
        (host === '::1' &&
          (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL'))
      ) {
        accept();
      } else {
        refuse(error.code ?? error.message);
      }
    });
  });
}

function assertWindowsPortOffline(port: number): void {
  if (process.platform !== 'win32') return;
  // A wildcard bind can overlap a listener on a specific Windows address.
  // Read the numeric local TCP endpoints without contacting those addresses.
  const output = execFileSync(
    windowsSystemTool('netstat.exe'),
    ['-a', '-n', '-o'],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  const occupied = output.split(/\r?\n/).some((line) => {
    const endpoint = /^\s*TCP\s+\S+:(\d+)\s+.*\s+(\d+)\s*$/i.exec(line);
    return (
      endpoint !== null &&
      Number(endpoint[1]) === port &&
      Number(endpoint[2]) !== process.pid
    );
  });
  if (occupied) {
    throw new RecoveryRefusal(
      'The hub port ' + port + ' still has a local TCP endpoint.',
      'Stop the hub and its broker, wait for remaining connections to close, and retry.',
    );
  }
}

function holdPort(
  port: number,
  host: string,
  ipv6Only: boolean,
): Promise<Server | null> {
  const server = createServer((socket) => socket.destroy());
  return new Promise((accept, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (
        ipv6Only &&
        (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL')
      ) {
        accept(null);
        return;
      }
      reject(
        new RecoveryRefusal(
          'Cannot reserve the hub port ' +
            port +
            ' on ' +
            host +
            ' (' +
            error.code +
            ').',
          'Stop the hub and its broker, verify the port number, and retry.',
        ),
      );
    });
    server.listen({ port, host, ipv6Only, exclusive: true }, () =>
      accept(server),
    );
  });
}

function closePort(server: Server | null): Promise<void> {
  return new Promise((done) => {
    if (server === null) done();
    else server.close(() => done());
  });
}

function parse(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      backup: { type: 'string' },
      'hub-port': { type: 'string' },
      'state-dir': { type: 'string' },
      session: { type: 'string', multiple: true },
      apply: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return null;
  const port = Number(values['hub-port']);
  const sessions = values.session ?? [];
  if (
    !values.backup ||
    !/^[0-9]{1,5}$/.test(values['hub-port'] ?? '') ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    values['state-dir'] === '' ||
    sessions.some((id) => !sessionPattern.test(id)) ||
    new Set(sessions).size !== sessions.length
  ) {
    throw new RecoveryRefusal(
      'Supply an exact --backup, the hub --hub-port, and any distinct --session IDs.',
      usage,
    );
  }
  if (values.apply && sessions.length === 0) {
    throw new RecoveryRefusal(
      '--apply requires an explicit --session for each release.',
      'Run the preview, independently verify cleanup for the chosen IDs, then pass those IDs with --apply.',
    );
  }
  const invokedFrom = process.env['INIT_CWD'] || process.cwd();
  return {
    backup: resolve(invokedFrom, values.backup),
    port,
    sessions,
    apply: values.apply ?? false,
    stateDir:
      values['state-dir'] === undefined
        ? resolveExperimentalStateDirectory()
        : resolve(invokedFrom, values['state-dir']),
  };
}

function matchingRows(
  records: readonly AdmissionRecord[],
  installationId: string,
  selected: readonly string[],
) {
  const matched = new Map<
    string,
    AdmissionRecord & {
      lookup: Extract<AdmissionRecord['lookup'], { lookupKind: 'session' }>;
    }
  >();
  for (const record of records) {
    if (
      record.kind !== 'session' ||
      record.phase !== 'lost' ||
      record.lostReason !== 'broker-restart' ||
      record.reservationsReleased ||
      record.lifecycleResolvedAt !== null ||
      record.workerIncarnation !== null ||
      record.lookup.lookupKind !== 'session' ||
      Object.keys(record.reservations).length !== 1 ||
      record.reservations[capacityKey] !== 1
    )
      continue;
    const session = record.lookup.session;
    if (
      !isOwner(session) ||
      session.hostId !== installationId ||
      session.state !== 'closed' ||
      !sessionPattern.test(session.sessionId) ||
      (selected.length !== 0 && !selected.includes(session.sessionId))
    )
      continue;
    if (matched.has(session.sessionId)) {
      throw new RecoveryRefusal(
        'Several held records claim session ' + session.sessionId + '.',
        'Preserve the journal and resolve the conflicting records before applying recovery.',
      );
    }
    matched.set(session.sessionId, { ...record, lookup: record.lookup });
  }
  for (const id of selected) {
    if (!matched.has(id)) {
      throw new RecoveryRefusal(
        'Session ' + id + ' is not eligible for restart-slot recovery.',
        'Review the dry-run rows and pass only eligible, independently verified session IDs.',
      );
    }
  }
  return [...matched.values()];
}

async function recoverSlots(options: NonNullable<ReturnType<typeof parse>>) {
  await Promise.all([
    assertLoopbackOffline(options.port, '127.0.0.1'),
    assertLoopbackOffline(options.port, '::1'),
  ]);
  assertWindowsPortOffline(options.port);
  const ipv4 = await holdPort(options.port, '0.0.0.0', false);
  let ipv6: Server | null = null;
  try {
    ipv6 = await holdPort(options.port, '::', true);
    const declared = process.env['NATIVE_IO_DEVELOPMENT_ROOT'];
    const loaded = loadOwnershipBootstrap(
      declared === undefined ? {} : { root: declared },
    );
    const bootstrap = loaded.available ? loaded.bootstrap : undefined;
    function privatePath(target: string, directory: boolean, label: string) {
      const checked = canonical(target, directory, label);
      const verified =
        process.platform === 'win32'
          ? bootstrap?.verifyPrivatePath?.(checked.path).ok === true
          : checked.stats.uid === process.geteuid?.() &&
            (directory
              ? (checked.stats.mode & 0o7777) === 0o700
              : (checked.stats.mode & 0o7022) === 0);
      if (!verified) {
        throw new RecoveryRefusal(
          'The ' +
            label +
            ' could not be verified as an owned private ' +
            (directory ? 'directory' : 'file') +
            '.',
          'Use the account and native build that own the stopped broker, and verify the state path and permissions.',
        );
      }
      return checked;
    }
    const state = privatePath(options.stateDir, true, 'state root');
    const journal = join(state.path, JOURNAL_FILE_NAME);
    const installation = join(state.path, INSTALLATION_ID_FILE);
    privatePath(journal, false, 'journal');
    privatePath(installation, false, 'installation identity');
    const service = await DurableAdmissionService.open({
      directory: state.path,
      capacity: {},
      maxJournalBytes: journalLimit,
      offlineRecovery: (directory, bytes) => {
        assertWindowsPortOffline(options.port);
        const current = privatePath(directory, true, 'state root');
        if (
          current.stats.dev !== state.stats.dev ||
          current.stats.ino !== state.stats.ino
        ) {
          throw new RecoveryRefusal(
            'The state root changed while acquiring the journal lock.',
            'Verify the stopped broker state path and make a fresh backup.',
          );
        }
        privatePath(journal, false, 'journal');
        privatePath(installation, false, 'installation identity');
        if (sha(bytes) !== readBackup(options.backup, journal)) {
          throw new RecoveryRefusal(
            'The live journal digest differs from the backup.',
            'Leave the hub stopped and take a fresh, separate exact copy of the journal.',
          );
        }
      },
    });
    try {
      const records = service.offlineRecords();
      const rows = matchingRows(
        records,
        service.installationId,
        options.sessions,
      );
      const scopesWithWork = new Set(
        records.flatMap((record) =>
          record.kind !== 'session' &&
          record.owner !== null &&
          (!record.reservationsReleased || record.lifecycleResolvedAt === null)
            ? [
                JSON.stringify([
                  record.owner.hostId,
                  record.owner.brokerInstance,
                  record.owner.sessionId,
                ]),
              ]
            : [],
        ),
      );
      const kernelExited = rows.some(
        (row) => (row.sessionKernels?.length ?? 0) > 0,
      )
        ? sessionKernelExitObserver(
            createProcessTreeService(bootstrap?.processTreeSnapshot),
          )
        : () => false;
      const matched = rows.map((row) => {
        const { hostId, brokerInstance, sessionId } = row.lookup.session;
        if (
          scopesWithWork.has(
            JSON.stringify([hostId, brokerInstance, sessionId]),
          )
        ) {
          throw new RecoveryRefusal(
            'Session ' + sessionId + ' has unresolved child work.',
            'Prove cleanup and resolve the outstanding child records through the broker before attempting offline recovery.',
          );
        }
        if (row.sessionKernels?.some((identity) => !kernelExited(identity))) {
          throw new RecoveryRefusal(
            'Session ' + sessionId + ' has a kernel whose exit is unproved.',
            'Wait for all kernels and their owned process groups to exit and verify cleanup before retrying.',
          );
        }
        return {
          sessionId,
          requestId: row.requestId,
          kernelInventory:
            row.sessionKernels === undefined
              ? 'unrecorded'
              : row.sessionKernels.length === 0
                ? 'no kernels recorded'
                : 'proved-exited',
        };
      });
      const capacityBefore =
        (await service.recover()).reservations[capacityKey] ?? 0;
      const released: typeof matched = [];
      try {
        if (options.apply) {
          for (const [index, row] of rows.entries()) {
            const result = await service.transition(
              {
                requestId: row.requestId,
                version: row.version,
                owner: row.owner,
                workerIncarnation: row.workerIncarnation,
              },
              { kind: 'resolve', lookup: row.lookup },
            );
            if (
              result.kind !== 'committed' ||
              !result.record.reservationsReleased
            ) {
              throw new RecoveryRefusal(
                'Could not commit the release for ' +
                  row.lookup.session.sessionId +
                  ' (' +
                  result.kind +
                  ').',
                'Keep the hub stopped, inspect the reported releases and journal state, then take a fresh backup before retrying.',
              );
            }
            released.push(matched[index]!);
          }
        }
      } finally {
        console.log(
          JSON.stringify(
            {
              mode: options.apply ? 'apply' : 'dry-run',
              capacityBefore,
              capacityAfter: options.apply
                ? ((await service.recover()).reservations[capacityKey] ?? 0)
                : capacityBefore - matched.length,
              matched,
              released,
            },
            null,
            2,
          ),
        );
      }
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all([closePort(ipv6), closePort(ipv4)]);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  try {
    const options = parse(argv);
    if (options === null) {
      console.log(usage);
      return;
    }
    await recoverSlots(options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(
      'Next step: ' +
        (error instanceof RecoveryRefusal
          ? error.nextStep
          : 'Keep the hub stopped, check the journal and the command arguments, and run --help for usage.'),
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
