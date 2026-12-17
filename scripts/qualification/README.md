# Release qualification harness

The two-target release qualification runs this lane sequence on real hardware:
install, build, build-native, typecheck, typecheck-io, unit, cargo,
cargo-fixture, io, io-probe, check-skips, verify-package, artifact-digest.
Every lane runs; a failure stops the run; a skip counts as a failure.
The tree digest must be identical on both hosts. The artifact digest is the
sha256 of the artifact-set file, because the per-target tarballs embed
different native binaries and can never match across platforms.

## Usage

```
QUAL_COMMIT=<full sha> QUAL_WORKDIR=<empty dir> bash scripts/qualification/win-qual.sh   # on the Windows x64 host
QUAL_COMMIT=<full sha> QUAL_WORKDIR=<empty dir> bash scripts/qualification/mac-qual.sh   # on the macOS arm64 host
```

Each runner refuses a workdir that already holds anything, so a relaunch can
never truncate evidence in place: copy or move the old workdir aside first.
The runner leaves in the workdir exactly what the ledger consumes:
`receipts.jsonl` (lane receipts plus the sha256 of every junit file and of
the artifact tarball), `junit.xml`, `junit-io.xml`, `junit-io-probe.xml`, the
per-lane logs, the summary, and `artifact-<target>.tgz`.

## Assembly and verdict

On the host that runs the ledger, after both runners print HOSTDONE:

```
mkdir -p evidence/win evidence/mac
# copy the lean evidence out of each host workdir (tree/ stays behind):
cp <win workdir>/{receipts.jsonl,summary.txt,junit.xml,junit-io.xml,junit-io-probe.xml} evidence/win/
cp <win workdir>/*.log evidence/win/
cp <win workdir>/artifact-windows-x64.tgz evidence/
cp <mac workdir>/{receipts.jsonl,summary.txt,junit.xml,junit-io.xml,junit-io-probe.xml} evidence/mac/
cp <mac workdir>/*.log evidence/mac/
cp <mac workdir>/artifact-macos-arm64.tgz evidence/
python3 scripts/qualification/build-ledger.py evidence <set-id>
node packages/node-repl/scripts/qualify-release.mjs --ledger evidence/ledger.json \
  --tree-digest sha256:<tree> --artifact-digest sha256:<set>
```

Digest verification is not a manual step: the builder compares every
receipted junit and artifact sha256 against the bytes on disk, so a file
swapped or truncated in transit blocks the ledger with the mismatch named.

## Hard-won rules (each cost a failure to learn)

- Windows lanes run through a scheduled task registered at priority 4, never
  the default 7: below-normal priority inflates timing-sensitive admission
  tests into false failures. Register with a task XML whose `<Priority>` is 4.
- verify-package runs with `--native-expectation <host target>` and
  `--skip-registry-check` exactly as CI does. The expectation is now the host
  default; the flag keeps CI explicit. Without the registry bypass a
  pre-release version collides with upstream's published integrity.
- macOS checkouts must be LF-only (`core.autocrlf false`) and pnpm is the
  version pinned in `packageManager` via the corepack shim.
- No other workload shares a qualification host while lanes run.
- The harness is parameterized by QUAL_COMMIT only; it never edits the tree
  it qualifies.

## Files

- `win-qual.sh`, `mac-qual.sh`: the lane runners (identical lanes; only the
  native expectation and target naming differ).
- `check-skips.py`: the zero-skip gate over the junit files.
- `build-ledger.py`: merges per-host evidence into the two-target ledger with
  the artifact-set digest, digest agreement checks, baseline-pinned test
  counts, and case-token linkage loaded from the tracked manifest
  `packages/node-repl/qualification/required-lanes.json`. Blocks with reasons
  rather than fabricating rows.
- `build-ledger.test.py`: the surgical negative controls for the builder
  (removed suite, missing annotation, token collision, failed junit,
  substituted junit or artifact). Run it after any builder edit.
