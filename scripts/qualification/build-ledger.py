#!/usr/bin/env python3
"""Merge the per-host qualification evidence into the two-target ledger.

Inputs (per host): receipts.jsonl, the junit files, the tree digest and the
verify-package artifact tarball. Rules enforced here, blocking rather than
fabricating rows:
- every required lane rc=0 on both targets
- zero skips in every junit
- exactly one tree digest across both hosts
- test counts measured from the executed testcase elements, never the suite
  counters, pinned to the qualified-baseline floors (G1: a lane that runs
  fewer tests than the baseline fails; update the floors only with an
  intentional scope change)
- any failed or error-bearing testcase fails the build even when every lane
  receipt is green: the junit inventory itself is the evidence, and a stale
  green receipt must never outvote it
- every digest the runner receipted (per-lane junit files, the artifact
  tarball) must match the actual file bytes: a substituted or stale artifact
  beside old green receipts cannot earn a new release claim
- every ledger case must appear as a passed testcase carrying the full case
  annotation token in its own name or class (G2: rows are evidence-linked; a
  different testcase merely mentioning the case does not count, and neither
  does a colliding longer token). Cases are loaded from the tracked manifest
  qualification/required-lanes.json, never hardcoded here.
- the release artifact is the SET of the two per-target tarballs: their
  digests can never match across platforms, so the artifact digest is the
  sha256 of a two-line file "<target> sha256:<digest>", LF-terminated, sorted
  by target.

Usage: build-ledger.py <evidence-dir> <set-id> [--out ledger.json]
evidence-dir layout: <dir>/win/..., <dir>/mac/... plus artifact-windows-x64.tgz
and artifact-macos-arm64.tgz beside them (copied out of each host workdir -
see README.md).
"""
import json, os, re, sys, hashlib, xml.etree.ElementTree as ET

HOSTS = {'windows-x64': 'win', 'macos-arm64': 'mac'}
REQUIRED_LANES = ['typecheck', 'typecheck-io', 'unit', 'cargo-fetch', 'cargo', 'cargo-fixture',
                  'io', 'io-probe', 'check-skips', 'verify-package']
JUNIT_BY_LANE = {'unit': 'junit.xml', 'io': 'junit-io.xml', 'io-probe': 'junit-io-probe.xml'}
# G1: floors pinned to the measured qualified baseline (2d2bf56: Windows
# 2141/737/51, macOS 2100/703/48 testcase elements). Zero loss is tolerated:
# a single test silently dropping out fails the build. Raise a floor only as
# part of an intentional scope change, in the same commit as the scope change.
MIN_COUNTS = {
    'windows-x64': {'unit': 2141, 'io': 737, 'io-probe': 51},
    'macos-arm64': {'unit': 2100, 'io': 703, 'io-probe': 48},
}

# G2 suite binding: a case counts only when the canonical annotation starts
# the testcase name AND the classname is one of the suite files that own the
# case. Measured from the qualified-baseline junit inventories; a case moving
# suites is an intentional change and edits this map in the same commit.
EXPECTED_SUITES = {
    'PLT-01.1': {'tests/io/upgrade.test.ts'},
    'PLT-04.1': {'tests/io/upgrade.test.ts'},
    'PLT-05.1': {'tests/io/upgrade.test.ts'},
    'PLT-08.1': {'tests/io/upgrade.test.ts'},
    'DED-01.1': {'tests/io/operations.test.ts'},
    'BYT-01.1': {'tests/io/bytes.test.ts', 'tests/io/bytes-frames.test.ts'},
}

MANIFEST = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    '..', '..', 'packages', 'node-repl', 'qualification', 'required-lanes.json',
)


def sha256f(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def load_cases():
    """Required cases per release target from the tracked manifest."""
    with open(MANIFEST, encoding='utf-8') as f:
        parsed = json.load(f)
    targets = parsed['release']['targets']
    return {target: list(entry['cases']) for target, entry in targets.items()}


def main():
    base, set_id = sys.argv[1], sys.argv[2]
    out_path = os.path.join(base, 'ledger.json')
    if '--out' in sys.argv:
        out_path = sys.argv[sys.argv.index('--out') + 1]
    problems = []
    per_host = {}
    for target, host_dir in HOSTS.items():
        rows = {}
        rp = os.path.join(base, host_dir, 'receipts.jsonl')
        if os.path.exists(rp):
            for line in open(rp, encoding='utf-8'):
                line = line.strip()
                if line:
                    r = json.loads(line)
                    rows[r['lane']] = r
        else:
            problems.append(f"{target}: receipts.jsonl absent")
        missing = [l for l in REQUIRED_LANES if rows.get(l, {}).get('rc') != 0]
        if missing:
            problems.append(f"{target}: lanes not green/absent: {','.join(missing)}")
        junits = {}
        total_skips = 0
        for lane, jn in JUNIT_BY_LANE.items():
            p = os.path.join(base, host_dir, jn)
            if not os.path.exists(p):
                problems.append(f"{target}: missing {jn}")
                continue
            # The receipted digest must match the file read here, or the
            # junit under analysis is not the one the lane produced.
            receipted = rows.get(f'junit-digest-{lane}', {}).get('sha256')
            actual = sha256f(p)
            if receipted is None:
                problems.append(f"{target}: no junit-digest-{lane} receipt")
            elif receipted != actual:
                problems.append(
                    f"{target}: {jn} digest mismatch (receipt {receipted[:12]}… file {actual[:12]}…)"
                )
            tree = ET.parse(p)
            tests = skips = failures = 0
            passed_token_text = []
            for tc in tree.iter('testcase'):
                tests += 1
                if tc.find('skipped') is not None:
                    skips += 1
                    continue
                if tc.find('failure') is not None or tc.find('error') is not None:
                    failures += 1
                    continue
                passed_token_text.append(
                    (tc.get('name', '') or '', tc.get('classname', '') or '')
                )
            total_skips += skips
            junits[lane] = {
                'tests': tests,
                'skips': skips,
                'failures': failures,
                'passed_token_text': passed_token_text,
            }
            if failures:
                problems.append(
                    f"{target}: {lane} junit carries {failures} failed/error testcases"
                )
            floor = MIN_COUNTS.get(target, {}).get(lane)
            if floor is not None and tests < floor:
                problems.append(
                    f"{target}: {lane} ran {tests} tests, below the pinned floor {floor} (G1)"
                )
        if total_skips:
            problems.append(f"{target}: {total_skips} skips in junit")
        per_host[target] = {'rows': rows, 'junits': junits}

    # G2: every case the manifest requires on a release target must be a
    # passed testcase carrying the full annotation token in that host's io
    # junit.
    try:
        cases_by_target = load_cases()
    except Exception as error:
        problems.append(f"required-lanes manifest unreadable: {error}")
        cases_by_target = {}
    for target in HOSTS:
        passed_text = per_host.get(target, {}).get('junits', {}).get('io', {}).get('passed_token_text', [])
        for case in cases_by_target.get(target, []):
            suites = EXPECTED_SUITES.get(case, set())
            if not suites:
                problems.append(f"{target}: {case} has no expected suite encoded (G2)")
                continue
            found = any(
                classname in suites
                and (name == case or (
                    name.startswith(case)
                    and not name[len(case)].isalnum()
                    and name[len(case)] not in '.'
                ))
                for name, classname in passed_text
            )
            if not found:
                problems.append(
                    f"{target}: no passed testcase in {sorted(suites)} starts with the {case} annotation (G2)"
                )

    tree_digests = set()
    for target in HOSTS:
        td = per_host[target]['rows'].get('tree-digest-sha', {}).get('treeSha256')
        if td:
            tree_digests.add(td)
        else:
            problems.append(f"{target}: tree digest absent")
    if len(tree_digests) != 1:
        problems.append(f"tree digest mismatch: {sorted(tree_digests)}")

    set_lines = []
    meta = {}
    for target in sorted(HOSTS):
        tgz = os.path.join(base, f'artifact-{target}.tgz')
        if not os.path.exists(tgz):
            problems.append(f"{target}: artifact tarball missing (artifact-{target}.tgz)")
            continue
        d = sha256f(tgz)
        # The tarball beside the evidence must be the one verify-package
        # produced on that host, proven by the runner's digest receipt.
        receipted = per_host[target]['rows'].get('artifact-digest-sha', {}).get('sha256')
        if receipted is None:
            problems.append(f"{target}: no artifact-digest-sha receipt")
        elif receipted != d:
            problems.append(
                f"{target}: artifact digest mismatch (receipt {receipted[:12]}… file {d[:12]}…)"
            )
        meta[target] = {'file': f'artifact-{target}.tgz', 'size': os.path.getsize(tgz), 'sha256': d}
        set_lines.append(f"{target} sha256:{d}")

    artifact_digest = None
    if len(set_lines) == 2:
        setfile = os.path.join(base, f'artifact-set-{set_id}.txt')
        with open(setfile, 'w', newline='') as f:
            f.write('\n'.join(set_lines) + '\n')
        artifact_digest = sha256f(setfile)
        json.dump(meta, open(setfile.replace('.txt', '.json'), 'w'), indent=2)

    if problems:
        print('LEDGER-BLOCKED')
        for p in problems:
            print(' -', p)
        return 3

    td = tree_digests.pop()
    all_cases = []
    for target in HOSTS:
        for case in cases_by_target[target]:
            all_cases.append((target, case))
    rows_out = []
    for target, case in all_cases:
        rows_out.append({
            'target': target,
            'caseId': case,
            'criterionId': case.split('.')[0],
            'result': 'PASS',
            'cohort': 'physical',
            'nativeHardwareFlag': True,
            'evidence': f"{HOSTS[target]}/receipts.jsonl + junit (lanes rc=0, zero skips, digest-verified, case-linked)",
        })
    ledger = {
        'setId': set_id,
        'treeDigest': f'sha256:{td}',
        'artifactDigest': f'sha256:{artifact_digest}',
        'rows': rows_out,
    }
    json.dump(ledger, open(out_path, 'w'), indent=2)
    print('ledger-written', out_path, len(rows_out), 'rows')
    print('tree sha256:' + td)
    print('artifact-set sha256:' + artifact_digest)
    return 0


if __name__ == '__main__':
    sys.exit(main())
