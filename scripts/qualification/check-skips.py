#!/usr/bin/env python3
"""check-skips lane: a skip counts as a failure. Parses every junit file the
lane suite emitted in the package directory and fails if any testcase or
testsuite reports a skip."""
import sys, os, xml.etree.ElementTree as ET

pkgdir = sys.argv[1]
total_skips = 0
total_tests = 0
counts = {}
for name in ('junit.xml', 'junit-io.xml', 'junit-io-probe.xml'):
    p = os.path.join(pkgdir, name)
    if not os.path.exists(p):
        print(f'check-skips: MISSING {name}')
        sys.exit(1)
    tree = ET.parse(p)
    tests = skips = 0
    for ts in tree.iter('testsuite'):
        tests += int(ts.get('tests', 0))
        skips += int(ts.get('skipped', 0))
    for tc in tree.iter('testcase'):
        if tc.find('skipped') is not None:
            skips += 1
    counts[name] = (tests, skips)
    total_tests += tests
    total_skips += skips
for name, (tests, skips) in sorted(counts.items()):
    print(f'check-skips: {name}: {tests} tests, {skips} skips')
if total_tests == 0:
    print('check-skips: FAIL no tests recorded')
    sys.exit(1)
if total_skips:
    print(f'check-skips: FAIL {total_skips} skips')
    sys.exit(1)
print('check-skips: ok')
