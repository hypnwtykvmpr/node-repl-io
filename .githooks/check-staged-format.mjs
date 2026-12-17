import { execFileSync } from 'node:child_process';
import { check, getFileInfo, resolveConfig } from 'prettier';

const paths = execFileSync(
  'git',
  ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
  { encoding: 'utf8' },
)
  .split('\0')
  .filter(Boolean);

// UTF-8 punctuation that was decoded as Windows-1252 and re-encoded. Every
// such dash or quote starts with these five bytes.
const doubleEncoded = Buffer.from([0xc3, 0xa2, 0xe2, 0x82, 0xac]);

for (const path of paths) {
  const bytes = execFileSync('git', ['show', `:${path}`], {
    maxBuffer: 16 * 1024 * 1024,
  });
  // A NUL byte marks a binary file; its bytes are not text to check.
  if (!bytes.includes(0) && bytes.includes(doubleEncoded)) {
    console.error(`Replace double-encoded punctuation in ${path}.`);
    process.exitCode = 1;
  }

  const info = await getFileInfo(path, { ignorePath: '.prettierignore' });
  if (info.ignored || !info.inferredParser) continue;

  const staged = execFileSync('git', ['show', `:${path}`], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const config = await resolveConfig(path);
  if (!(await check(staged, { ...config, filepath: path }))) {
    console.error(`Format and restage ${path}.`);
    process.exitCode = 1;
  }
}
