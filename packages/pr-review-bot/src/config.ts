export const BOT_ID = 109158957;
export const OPERATOR_ID = 47362439;
export const FAMILIES = ['sol', 'opus', 'astra', 'fable'] as const;
export type Family = (typeof FAMILIES)[number];

export interface Config {
  repos: ReadonlySet<string>;
  defaultFamily: 'sol' | 'opus';
}

export function configuration(env: Record<string, string | undefined>): Config {
  const repos = new Set((env.PR_REVIEW_REPOS ?? '').split(',').map((value) => value.trim()));
  for (const repo of repos) {
    if (!/^[a-z\d](?:[a-z\d-]*[a-z\d])?\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repo)) {
      throw new Error('PR_REVIEW_REPOS requires a comma-separated list of owner/repo names');
    }
  }
  const defaultFamily = env.PR_REVIEW_DEFAULT_FAMILY?.trim().toLowerCase();
  if (defaultFamily !== 'sol' && defaultFamily !== 'opus') {
    throw new Error('PR_REVIEW_DEFAULT_FAMILY must be sol or opus');
  }
  return { repos, defaultFamily };
}
