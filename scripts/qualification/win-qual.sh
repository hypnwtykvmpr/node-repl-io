#!/usr/bin/env bash
# Windows x64 release-qualification lane runner.
# Runs every lane in order against a fresh extraction of QUAL_COMMIT and stops
# at the first failure. Nothing is skipped; a skip counts as a failure.
# Required env: QUAL_COMMIT (full sha), QUAL_WORKDIR (an empty directory).
# Windows-specific: launch through a priority-4 scheduled task (see README.md);
# a default-priority (7) task inflates timing-sensitive tests into false
# failures.
#
# Output layout inside QUAL_WORKDIR, exactly what build-ledger.py consumes:
#   receipts.jsonl            lane receipts plus junit and artifact sha256 digests
#   summary.txt, <lane>.log   human log and per-lane output
#   junit.xml, junit-io.xml, junit-io-probe.xml
#   artifact-windows-x64.tgz  the tarball verify-package packed
#   tree/                     the extracted qualification tree (transient)
set -u
set -o pipefail
: "${QUAL_COMMIT:?QUAL_COMMIT is required}"
: "${QUAL_WORKDIR:?QUAL_WORKDIR is required}"
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
W="$QUAL_WORKDIR"
TARGET="windows-x64"
NATIVE_EXPECTATION="win32-x64"

# Freshness enforcement: never truncate evidence from a previous run. The
# workdir must be empty (or absent) before anything is written.
mkdir -p "$W"
if [ -n "$(ls -A "$W" 2>/dev/null)" ]; then
  echo "QUAL_WORKDIR is not empty: $W - refusing to overwrite existing evidence" >&2
  exit 2
fi
RECEIPTS="$W/receipts.jsonl"
SUMMARY="$W/summary.txt"
: >"$RECEIPTS"
: >"$SUMMARY"

note() { echo "=== $1 $(date -u +%Y-%m-%dT%H:%M:%SZ)" | tee -a "$SUMMARY"; }
receipt() {
  printf '{"lane":"%s","rc":%s,"at":"%s"}\n' "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"$RECEIPTS"
}
digest_receipt() {
  printf '{"lane":"%s","rc":0,"sha256":"%s"}\n' "$1" "$2" >>"$RECEIPTS"
}
# Host-available hashing: sha256sum where it exists (git-bash, Linux),
# shasum -a 256 on macOS. pipefail makes a missing tool fail the pipeline,
# and no digest is ever recorded unless it is exactly 64 lowercase hex.
hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}
valid_digest() {
  printf '%s' "$1" | grep -Eq '^[0-9a-f]{64}$'
}
export -f hash_file valid_digest
run_lane() {
  lane="$1"; shift
  note "$lane start"
  "$@" >"$W/$lane.log" 2>&1
  rc=$?
  receipt "$lane" "$rc"
  if [ "$rc" -ne 0 ]; then
    note "$lane FAILED rc=$rc"
    exit "$rc"
  fi
  note "$lane ok"
}

# tree-digest: the archive bytes are the qualification input; every host must
# extract the identical tree.
ARCHIVE="$W/archive.tar.gz"
note "tree-digest start"
git -C "$REPO_ROOT" archive --format=tar.gz -o "$ARCHIVE" "$QUAL_COMMIT" >>"$W/tree-digest.log" 2>&1 \
  && hash_file "$ARCHIVE" > "$W/tree-digest.txt"
rc=$?
receipt tree-digest "$rc"
[ "$rc" -ne 0 ] && { note "tree-digest FAILED rc=$rc"; exit "$rc"; }
TD="$(cat "$W/tree-digest.txt")"
if ! valid_digest "$TD"; then
  echo "tree digest is not 64 lowercase hex: '$TD'" >&2
  receipt tree-digest 1
  note "tree-digest FAILED: not a sha256"
  exit 1
fi
printf '{"lane":"tree-digest-sha","rc":0,"treeSha256":"%s"}\n' "$TD" >>"$RECEIPTS"
note "tree-digest ok"

run_lane install bash -c "
  mkdir -p '$W/tree' && tar -xzf '$ARCHIVE' -C '$W/tree' &&
  cd '$W/tree' && corepack pnpm install --frozen-lockfile
"
run_lane build bash -c "cd '$W/tree' && npm run build"
# The native provisioning compiles offline; the two locked fetches CI runs
# must populate the Cargo cache first or a clean host fails here.
run_lane cargo-fetch bash -c "cd '$W/tree/packages/node-repl/native-io' && cargo fetch --locked && cargo fetch --locked --manifest-path crates/worker-fixture/Cargo.toml"
run_lane build-native bash -c "cd '$W/tree/packages/node-repl' && npm run build:native"
run_lane typecheck bash -c "cd '$W/tree/packages/node-repl' && npm run typecheck"
run_lane typecheck-io bash -c "cd '$W/tree/packages/node-repl' && npm run typecheck:io"
run_lane unit bash -c "cd '$W/tree/packages/node-repl' && npm run test:ci"
run_lane cargo bash -c "cd '$W/tree/packages/node-repl/native-io' && cargo test"
run_lane cargo-fixture bash -c "cd '$W/tree/packages/node-repl' && npm run test:native:fixture"
run_lane io bash -c "cd '$W/tree/packages/node-repl' && npm run test:io"
run_lane io-probe bash -c "cd '$W/tree/packages/node-repl' && npm run test:io:probe"
run_lane check-skips python3 "$REPO_ROOT/scripts/qualification/check-skips.py" "$W/tree/packages/node-repl"
run_lane verify-package bash -c "cd '$W/tree/packages/node-repl' && npm run verify:package -- --output-dir '$W/package-output' --native-expectation $NATIVE_EXPECTATION --skip-registry-check"

# collect: the junit files move beside the receipts with their digests, so
# the ledger can prove the files it reads are the files the lanes produced.
note "collect start"
PKG="$W/tree/packages/node-repl"
rc=0
for pair in "unit:junit.xml" "io:junit-io.xml" "io-probe:junit-io-probe.xml"; do
  lane="${pair%%:*}"; file="${pair##*:}"
  if [ ! -f "$PKG/$file" ]; then
    echo "collect: missing $file" >&2
    rc=1
    break
  fi
  if ! cp "$PKG/$file" "$W/$file"; then
    echo "collect: copy of $file failed" >&2
    rc=1
    break
  fi
  JD=
  if ! JD="$(hash_file "$W/$file")"; then
    echo "collect: hashing $file failed" >&2
    rc=1
    break
  fi
  if ! valid_digest "$JD"; then
    echo "collect: $file digest is not 64 lowercase hex: '$JD'" >&2
    rc=1
    break
  fi
  digest_receipt "junit-digest-$lane" "$JD"
done
receipt collect "$rc"
[ "$rc" -ne 0 ] && { note "collect FAILED rc=$rc"; exit "$rc"; }
note "collect ok"

# artifact-of-record: the tarball verify-package packed inside its own output
# directory (the log line 'verify output directory:' carries the path). It is
# stored under the target-specific name the ledger assembles.
run_lane artifact-digest bash -euo pipefail -c "
  VDIR=\$(sed -n 's/^verify output directory: //p' '$W/verify-package.log' | head -1 | tr -d '\r')
  [ -n \"\$VDIR\" ] && cp \"\$VDIR\"/*.tgz '$W/artifact-$TARGET.tgz' &&
  hash_file '$W/artifact-$TARGET.tgz' > '$W/artifact-digest.txt'
"
if [ -f "$W/artifact-digest.txt" ]; then
  AD="$(cat "$W/artifact-digest.txt")"
  if ! valid_digest "$AD"; then
    echo "artifact digest is not 64 lowercase hex: '$AD'" >&2
    receipt artifact-digest 1
    note "artifact-digest FAILED: not a sha256"
    exit 1
  fi
  digest_receipt artifact-digest-sha "$AD"
fi
note HOSTDONE
