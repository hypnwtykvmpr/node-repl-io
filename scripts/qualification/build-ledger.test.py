#!/usr/bin/env python3
"""Surgical negative controls for build-ledger.py. Each control builds a
synthetic evidence directory and proves the builder blocks exactly the
defect it is meant to catch, plus one passing baseline proving the controls
are not vacuous. Run: python3 build-ledger.test.py"""
import json, os, subprocess, sys, hashlib, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BUILDER = os.path.join(HERE, 'build-ledger.py')

REQUIRED_LANES = ['typecheck', 'typecheck-io', 'unit', 'cargo-fetch', 'cargo', 'cargo-fixture',
                  'io', 'io-probe', 'check-skips', 'verify-package']
CASES = ['PLT-01.1', 'PLT-04.1', 'PLT-05.1', 'PLT-08.1', 'DED-01.1', 'BYT-01.1']
COUNTS = {
    'windows-x64': {'unit': 2141, 'io': 737, 'io-probe': 51},
    'macos-arm64': {'unit': 2100, 'io': 703, 'io-probe': 48},
}
HOSTS = {'windows-x64': 'win', 'macos-arm64': 'mac'}
JUNIT_BY_LANE = {'unit': 'junit.xml', 'io': 'junit-io.xml', 'io-probe': 'junit-io-probe.xml'}


def sha256f(p):
    return hashlib.sha256(open(p, 'rb').read()).hexdigest()


EXPECTED_SUITES = {
    'PLT-01.1': 'tests/io/upgrade.test.ts',
    'PLT-04.1': 'tests/io/upgrade.test.ts',
    'PLT-05.1': 'tests/io/upgrade.test.ts',
    'PLT-08.1': 'tests/io/upgrade.test.ts',
    'DED-01.1': 'tests/io/operations.test.ts',
    'BYT-01.1': 'tests/io/bytes.test.ts',
}


def junit_xml(count, case_names=(), fail_one=False, collide=False, mention=False):
    cases = [
        f'<testcase classname="{EXPECTED_SUITES[n]}" name="{n} synthetic case"/>'
        for n in case_names
    ]
    if mention:
        # an unrelated green testcase that merely mentions the exact token
        cases.append(
            '<testcase classname="tests/io/unrelated.test.ts" '
            'name="documents DED-01.1 behavior in passing"/>'
        )
    filler_count = count - len(case_names) - (1 if fail_one else 0) - (1 if collide else 0) - (1 if mention else 0)
    filler = [f'<testcase classname="tests/io/f{f % 7}.test.ts" name="filler test {f}"/>'
              for f in range(filler_count)]
    fail = ['<testcase classname="tests/io/x.test.ts" name="broken test"><failure>no</failure></testcase>'] if fail_one else []
    collision = ['<testcase classname="tests/io/upgrade.test.ts" name="PLT-01.10 longer token test"/>'] if collide else []
    body = ''.join(cases + filler + fail + collision)
    return f'<testsuite tests="{count}" skipped="0">{body}</testsuite>'


def build_evidence(root, mutate=None):
    """A passing two-host evidence directory, optionally mutated per host."""
    tree_sha = 'a' * 64
    for target, host_dir in HOSTS.items():
        hd = os.path.join(root, host_dir)
        os.makedirs(hd)
        rows = [{'lane': l, 'rc': 0, 'at': 't'} for l in REQUIRED_LANES]
        rows.append({'lane': 'tree-digest-sha', 'rc': 0, 'treeSha256': tree_sha})
        for lane, jn in JUNIT_BY_LANE.items():
            kwargs = {}
            if lane == 'io':
                kwargs['case_names'] = CASES
            if mutate:
                mutate(target, lane, kwargs)
            xml = junit_xml(COUNTS[target][lane], **kwargs)
            with open(os.path.join(hd, jn), 'w') as f:
                f.write(xml)
            rows.append({'lane': f'junit-digest-{lane}', 'rc': 0,
                         'sha256': sha256f(os.path.join(hd, jn))})
        artifact = os.path.join(root, f'artifact-{target}.tgz')
        with open(artifact, 'wb') as f:
            f.write(f'artifact-bytes-{target}'.encode())
        rows.append({'lane': 'artifact-digest-sha', 'rc': 0, 'sha256': sha256f(artifact)})
        with open(os.path.join(hd, 'receipts.jsonl'), 'w') as f:
            for r in rows:
                f.write(json.dumps(r) + '\n')
    return root


def run_builder(root):
    return subprocess.run(
        [sys.executable, BUILDER, root, 'testset'],
        capture_output=True, text=True,
    )


class LedgerControls(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def go(self, mutate=None):
        build_evidence(self.root, mutate)
        return run_builder(self.root)

    def test_baseline_passes(self):
        r = self.go()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(os.path.join(self.root, 'ledger.json')))

    def test_removed_real_suite_blocks_on_the_floor(self):
        # Deleting a 32-case io file must not pass: the floor is the exact
        # baseline, so any loss fails.
        def mutate(target, lane, kwargs):
            pass  # counts are fixed; the floor is tested by shrinking below
        # shrink io by removing testcases outright
        root = build_evidence(self.root)
        for host_dir in HOSTS.values():
            p = os.path.join(root, host_dir, 'junit-io.xml')
            xml = junit_xml(700, case_names=CASES)
            open(p, 'w').write(xml)
            # repair the digest so only the floor fires
            rows = [json.loads(l) for l in open(os.path.join(root, host_dir, 'receipts.jsonl'))]
            for row in rows:
                if row['lane'] == 'junit-digest-io':
                    row['sha256'] = sha256f(p)
            open(os.path.join(root, host_dir, 'receipts.jsonl'), 'w').write(
                ''.join(json.dumps(r) + '\n' for r in rows))
        r = run_builder(root)
        self.assertEqual(r.returncode, 3)
        self.assertIn('below the pinned floor', r.stdout)

    def test_missing_annotation_blocks(self):
        def mutate(target, lane, kwargs):
            if lane == 'io':
                kwargs['case_names'] = [c for c in CASES if c != 'DED-01.1']
        r = self.go(mutate)
        self.assertEqual(r.returncode, 3)
        self.assertIn('DED-01.1', r.stdout)
        self.assertIn('G2', r.stdout)

    def test_name_collision_does_not_satisfy(self):
        # A passed PLT-01.10 testcase must not satisfy the PLT-01.1 row.
        def mutate(target, lane, kwargs):
            if lane == 'io':
                kwargs['case_names'] = [c for c in CASES if c != 'PLT-01.1']
                kwargs['collide'] = True
        r = self.go(mutate)
        self.assertEqual(r.returncode, 3)
        self.assertIn('PLT-01.1', r.stdout)

    def test_failed_junit_blocks_despite_green_receipts(self):
        def mutate(target, lane, kwargs):
            if lane == 'unit' and target == 'windows-x64':
                kwargs['fail_one'] = True
        r = self.go(mutate)
        self.assertEqual(r.returncode, 3)
        self.assertIn('failed/error testcases', r.stdout)

    def test_unrelated_mention_does_not_satisfy(self):
        # DED-01.1 absent from its owning suite; an unrelated green testcase
        # mentions the exact token with valid counts and digests.
        def mutate(target, lane, kwargs):
            if lane == 'io':
                kwargs['case_names'] = [c for c in CASES if c != 'DED-01.1']
                kwargs['mention'] = True
        r = self.go(mutate)
        self.assertEqual(r.returncode, 3)
        self.assertIn('DED-01.1', r.stdout)
        self.assertIn('G2', r.stdout)

    def test_mismatched_junit_digest_blocks(self):
        root = build_evidence(self.root)
        # substitute the io junit after the runner receipted the original
        p = os.path.join(root, 'win', 'junit-io.xml')
        open(p, 'a').write('<!-- substituted -->')
        r = run_builder(root)
        self.assertEqual(r.returncode, 3)
        self.assertIn('digest mismatch', r.stdout)

    def test_mismatched_artifact_digest_blocks(self):
        root = build_evidence(self.root)
        open(os.path.join(root, 'artifact-windows-x64.tgz'), 'ab').write(b'stale')
        r = run_builder(root)
        self.assertEqual(r.returncode, 3)
        self.assertIn('artifact digest mismatch', r.stdout)


if __name__ == '__main__':
    unittest.main()
