import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, parseEnv, promisify } from 'node:util';
import { configuration, FAMILIES } from './config.ts';
import { review, type ReviewIO } from './review.ts';
import { watch, type State } from './watch.ts';

const exec = promisify(execFile);
const home = join(homedir(), '.local', 'share', 'pr-review-bot');
const root = join(home, 'watch');
const file = join(root, 'state.json');
const env = { ...process.env };
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_REPO']) delete env[key];
env.GH_CONFIG_DIR = join(home, 'gh');
env.GH_PROMPT_DISABLED = '1';
const commands: Pick<ReviewIO, 'gh' | 'omp'> = {
  async gh(args) {
    const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', ...args], {
      env,
      timeout: 90_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  },
  async omp(args, { cwd, timeout = 90_000 } = {}) {
    const run = exec('omp', args, { env, cwd, timeout, maxBuffer: 4 * 1024 * 1024 });
    // omp는 stdin이 파이프면 EOF까지 입력을 기다린다(readPipedInput). 닫지 않으면 시작 단계에서 멈춰 제한 시간에 끊긴다.
    run.child.stdin?.end();
    const { stdout } = await run;
    return stdout;
  },
};

async function main() {
  const path = join(home, 'review.env');
  const config = configuration({ ...(existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {}), ...process.env });
  const io: ReviewIO = { ...commands, repos: config.repos };
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      family: { type: 'string', default: config.defaultFamily },
      publish: { type: 'boolean', default: false },
    },
  });
  const [target] = positionals;
  if (target === 'watch' && process.argv.length === 3) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const state: State = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    await watch(state, {
      ...config,
      gh: io.gh,
      save(next) {
        writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
      },
      log(line) {
        appendFileSync(join(root, 'watch.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
      },
      async dispatch(repo, number, job) {
        await review({ repo, number, family: job.family, expectedHead: job.head, publish: true }, io);
      },
    });
    return;
  }
  const match = /^(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/|([\w.-]+\/[\w.-]+)#)([1-9]\d{0,8})$/.exec(
    target ?? '',
  );
  const family = FAMILIES.find((name) => name === values.family?.toLowerCase());
  if (positionals.length !== 1 || !match || !family) {
    throw new Error('Usage: pr-review-bot watch | owner/repo#123 [--family sol|opus|astra|fable] [--publish]');
  }
  const result = await review({ repo: match[1] ?? match[2], number: match[3], family, publish: values.publish }, io);
  console.log(JSON.stringify(result));
}

main().catch((error: unknown) => {
  // 외부 명령 오류의 stdout/stderr에는 비공개 데이터가 포함될 수 있다.
  console.error(error instanceof Error && !('cmd' in error) ? error.message : 'Review command failed');
  process.exitCode = 1;
});
