import { execFileSync } from 'node:child_process';

const skill = '.agents/skills/harness-security/';
// Harness packages under review; autofix keeps its own security.test.mjs gate.
const reviewed = ['packages/web/', 'packages/mobile/', 'packages/workflow/'];
// Inventory of the product harness, not a vulnerability verdict on the apps it runs.
const surfaces = [
  [
    'child-process',
    /^src\/(runner|ios-scenario|ios-devices|web-scenario|web-screen-auth|design-qa)\.mjs$|^src\/web-explore.*\.mjs$|^ops\/|^examples\//,
    'Which executable, checkout, credential and destination can the child reach?',
  ],
  [
    'remote-read',
    /^src\/(board|connect-api|github-run|android-suite|design-qa|feedback)\.mjs$|^src\/web-explore.*\.mjs$/,
    'Are repository, origin and revision bound before sending credentials or accepting results?',
  ],
  [
    'evidence',
    /^src\/(runner|web-screen-evidence|web-screen-auth|web-scenario|web-suite|verify-matrix|visual-diff|github-run|android-suite|feedback)\.mjs$|^src\/web-explore.*\.mjs$|^src\/(screens|evals)\//,
    'Can stale, private or unverified data become a passing report?',
  ],
  [
    'publication',
    /^ops\/(publish-issues|fix-findings|test_publish_issues)\.py$/,
    'Are write permissions isolated and both observations validated before publication?',
  ],
  [
    'local-contract',
    /^src\/(cli|model|docs-check|tokens)\.mjs$|^examples\//,
    'Can input select an unexpected path, state transition or command?',
  ],
  [
    'review-policy',
    /^src\/security-review\.mjs$|^\.agents\/skills\/harness-security\/|\.test\.mjs$/,
    'Does the change remove a boundary or weaken its regression coverage?',
  ],
];

export function prepareReview(files) {
  const groups = new Map();
  const uncovered = [];
  for (const file of files) {
    const prefix = reviewed.find((root) => file.startsWith(root));
    if (!prefix && !file.startsWith(skill)) continue;
    const local = prefix ? file.slice(prefix.length) : file;
    const matched = surfaces.filter(([, rule]) => rule.test(local));
    if (!matched.length) uncovered.push(file);
    for (const [id, , question] of matched) {
      if (!groups.has(id)) groups.set(id, { surface: id, question, files: [] });
      groups.get(id).files.push(file);
    }
  }
  return { review: [...groups.values()], uncovered };
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  const sha = /^[a-f0-9]{40}$/;
  if (!sha.test(base ?? '') || !sha.test(head ?? '')) throw new Error('Expected base and head commit SHAs');
  // --no-renames retains the old AND new paths; never inspect or print a diff's contents.
  const paths = execFileSync(
    'git',
    ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', `${base}...${head}`, '--', ...reviewed, skill],
    { encoding: 'utf8' },
  );
  const report = prepareReview(paths.split('\0').filter(Boolean));
  console.log(JSON.stringify(report, null, 2));
  if (report.uncovered.length) process.exitCode = 1;
}
