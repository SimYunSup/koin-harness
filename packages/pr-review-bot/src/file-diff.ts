import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** GitHub can omit even a text file's patch. Diff its two pinned blobs, never a checkout or a PR-supplied path. */
export async function fileHunks(before: string, after: string) {
  if (before.includes('\0') || after.includes('\0') || before.includes('\uFFFD') || after.includes('\uFFFD')) {
    throw new Error('A missing patch is not lossless UTF-8 text; nothing posted.');
  }
  const cwd = await mkdtemp(join(tmpdir(), 'pr-review-file-'));
  try {
    await writeFile(join(cwd, 'before'), before, { mode: 0o600 });
    await writeFile(join(cwd, 'after'), after, { mode: 0o600 });
    const options: SpawnSyncOptionsWithStringEncoding = {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: tmpdir() },
    };
    const args = ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', 'before', 'after'];
    let result = spawnSync('git', args, options);
    if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
      // The Rocky Desktop watcher has Docker but no host Git. Only the two
      // temporary inputs are mounted; no network, credentials or project code.
      result = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          '--pull=never',
          '--network=none',
          '--read-only',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--user',
          `${process.getuid!()}:${process.getgid!()}`,
          '--memory=512m',
          '--cpus=1',
          '--pids-limit=32',
          '--mount',
          `type=bind,src=${cwd},dst=/input,readonly`,
          '--workdir',
          '/input',
          '--entrypoint',
          'git',
          'koin-autofix-executor:latest',
          ...args,
        ],
        options,
      );
    }
    // `git diff --no-index` exits 1 for differences, not 0.
    if (result.error || result.status !== 1)
      throw new Error('Could not reconstruct the missing file patch; nothing posted.');
    const start = result.stdout.indexOf('\n@@ ');
    if (start < 0) throw new Error('No text hunks in reconstructed patch; nothing posted.');
    return result.stdout.slice(start + 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
