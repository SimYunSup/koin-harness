import { BOT_ID, OPERATOR_ID, type Config, type Family } from './config.ts';

interface User {
  id: number;
  type: string;
}
interface Pull {
  number: number;
  created_at: string;
  draft: boolean;
  user: User | null;
  head: { sha: string };
}
export interface Comment {
  issue_url?: string;
  pull_request_url?: string;
  user: User | null;
  author_association: string;
  body: string | null;
  created_at: string;
}
interface Job {
  attempt: number;
  head: string;
  family: Family;
}
interface Cursor {
  since: string;
  pending: Record<string, Job>;
  awaitingReady?: string[];
}
export type State = Partial<Record<string, Cursor>>;

const mention =
  /(?<![\p{L}\p{N}_@-])@whatever-thinking-ai(?![\p{L}\p{N}_-])(?:\s+review(?![\p{L}\p{N}_-]))?(?:\s+(sol|opus|astra|fable)(?![\p{L}\p{N}_-]))?/giu;
const restricted: Record<Family, boolean> = { astra: true, fable: true, sol: false, opus: false };

export function collect(
  old: Cursor | undefined,
  now: string,
  pulls: Pull[],
  comments: Comment[],
  defaultFamily: Config['defaultFamily'],
): Cursor {
  const pending: Cursor['pending'] = {};
  if (!old) return { since: now, pending };
  const awaitingReady = new Set(old.awaitingReady);
  const heads = new Map<string, string>();
  for (const pr of pulls) {
    if (pr.user?.type !== 'User' || pr.user.id === BOT_ID) continue;
    const n = String(pr.number);
    if (pr.created_at >= old.since && pr.created_at < now) awaitingReady.add(n);
    if (pr.draft) continue;
    heads.set(n, pr.head.sha);
    if (awaitingReady.delete(n)) pending[n] = { attempt: 0, head: pr.head.sha, family: defaultFamily };
    const retry = old.pending[n];
    if (retry?.head === pr.head.sha) pending[n] = retry;
  }
  const jobs = new Map<string, Family>();
  for (const c of comments.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (c.created_at < old.since || c.created_at >= now || c.user?.type !== 'User' || c.user.id === BOT_ID) continue;
    const n = (c.issue_url ?? c.pull_request_url)?.split('/').pop();
    if (!n || !heads.has(n)) continue;
    const operator = c.user.id === OPERATOR_ID;
    if (!operator && !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association)) continue;
    const tags = [...(c.body ?? '').matchAll(mention)];
    if (!tags.length) continue;
    const families = tags.flatMap((m) => (m[1] ? [m[1].toLowerCase() as Family] : []));
    if (!operator && families.some((family) => restricted[family])) continue;
    const family = families.at(-1);
    const selected = jobs.get(n);
    if (!selected || (family && (operator || !restricted[selected]))) jobs.set(n, family ?? defaultFamily);
  }
  for (const [n, family] of jobs) pending[n] = { attempt: 0, family, head: heads.get(n)! };
  return { since: now, pending, awaitingReady: [...awaitingReady] };
}

interface WatchIO extends Config {
  gh: (args: string[]) => Promise<string>;
  save: (state: State) => void;
  dispatch: (repo: string, number: string, job: Job) => Promise<void>;
  log: (line: string) => void;
}

export async function watch(state: State, io: WatchIO) {
  async function pages<T>(path: string): Promise<T[]> {
    const rows: T[][] = JSON.parse(await io.gh(['--paginate', '--slurp', path]));
    return rows.flat();
  }
  for (const repo of Object.keys(state)) {
    if (!io.repos.has(repo)) delete state[repo];
  }
  const ready = new Set<string>();
  for (const repo of io.repos) {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const old = state[repo];
    try {
      const pulls = await pages<Pull>(`repos/${repo}/pulls?state=open&per_page=100`);
      const comments: Comment[] = [];
      if (old && pulls.length) {
        // GitHub since는 수정 시각 기준이며 경계값을 제외한다. 생성 시각 구간은 collect에서 나눈다.
        const start = new Date(Date.parse(old.since) - 1000).toISOString().replace('.000Z', 'Z');
        for (const kind of ['issues', 'pulls']) {
          const page = await pages<Comment>(`repos/${repo}/${kind}/comments?since=${start}&per_page=100`);
          for (const comment of page) comments.push(comment);
        }
      }
      state[repo] = collect(old, now, pulls, comments, io.defaultFamily);
    } catch {
      io.log(`${repo} poll failed`);
      continue;
    }
    io.save(state);
    ready.add(repo);
  }
  for (const repo of ready) {
    const pending = state[repo]!.pending;
    for (const [number, job] of Object.entries(pending)) {
      const label = `${repo}#${number} family=${job.family}`;
      try {
        await io.dispatch(repo, number, job);
        delete pending[number];
        io.log(`${label} completed`);
      } catch {
        job.attempt++;
        if (job.attempt >= 3) delete pending[number];
        io.log(`${label} failed attempt=${job.attempt}`);
      }
      io.save(state);
    }
  }
  if (ready.size !== io.repos.size) throw new Error('Some repositories could not be polled');
}
