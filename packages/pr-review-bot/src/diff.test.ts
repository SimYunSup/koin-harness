import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitPatch } from './diff.ts';

function file(path: string, body: string, newline = '\n'): string {
  return `diff --git a/${path} b/${path}${newline}--- a/${path}${newline}+++ b/${path}${newline}${body}`;
}

// Read the resulting patches as a consumer would: a repeated header and a
// rewritten hunk must still identify the original path and RIGHT line.
function records(patches: string[]): string[] {
  const result: string[] = [];
  for (const patch of patches) {
    let path = '';
    let line = 0;
    let old = 0;
    let remainingOld = 0;
    let remainingNew = 0;
    for (const row of patch.split(/\r?\n/)) {
      if (row.startsWith('diff --git ')) path = '';
      else if (row.startsWith('+++ b/') && !path) path = row.slice(6).split('\t', 1)[0];
      else {
        const hunk = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(row) ?? /^@@ -(\d+) \+(\d+) @@/.exec(row);
        if (hunk) {
          old = Number(hunk[1]);
          remainingOld = hunk[3] === undefined ? 1 : Number(hunk[2]);
          line = Number(hunk[3] ?? hunk[2]);
          remainingNew = hunk[3] === undefined ? 1 : Number(hunk[4]);
        } else if (row.startsWith('\\ No newline at end of file')) {
          result.push(`${path}:marker`);
        } else if (remainingNew && row.startsWith('+')) {
          result.push(`${path}:${line}:${row}`);
          line++;
          remainingNew--;
        } else if (remainingOld && row.startsWith('-')) {
          result.push(`${path}:old${old}:${row}`);
          old++;
          remainingOld--;
        } else if (remainingOld && remainingNew && row.startsWith(' ')) {
          old++;
          line++;
          remainingOld--;
          remainingNew--;
        }
      }
    }
  }
  return result;
}

function assertParts(patch: string, limit: number): string[] {
  const parts = splitPatch(patch, limit);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.length <= limit, `${part.length} exceeds ${limit}`);
    assert.match(part, /^diff --git /);
    assert.ok(!part.endsWith('+++ b/a\n'), 'a repeated header must include its hunk');
  }
  assert.deepEqual(records(parts), records([patch]));
  return parts;
}

test('small patches are returned verbatim, including empty input and CRLF', () => {
  const patch = file('a', '@@ -1 +1 @@\r\n-old\r\n+새 값\r\n', '\r\n');
  assert.deepEqual(splitPatch(patch), [patch]);
  assert.deepEqual(splitPatch(''), ['']);
});

test('packs whole file sections without rewriting their headers or hunks', () => {
  const files = Array.from({ length: 9 }, (_, i) => file(`file-${i}.ts`, `@@ -1 +1 @@\n-before${i}\n+after${i}\n`));
  const patch = files.join('');
  const parts = assertParts(patch, 176);
  assert.equal(parts.join(''), patch);
  for (const part of parts) assert.ok(files.some((filePatch) => part.includes(filePatch)));
});

test('repeats a single oversized file header only alongside complete hunks', () => {
  const hunks = Array.from({ length: 8 }, (_, i) => `@@ -${i + 1} +${i + 1} @@ method\n-old${i}\n+new${i}\n`);
  const patch = file('a', hunks.join(''));
  const parts = assertParts(patch, 116);
  for (const part of parts) {
    assert.match(part, /^diff --git a\/a b\/a\n--- a\/a\n\+\+\+ b\/a\n@@ /);
    assert.doesNotMatch(part, /@@ -\d+,/); // whole hunks retain their exact original headers
  }
});

test('splits a giant hunk on complete lines with correct RIGHT coordinates and +++ content', () => {
  const rows = [
    ' context',
    '-before',
    '+after',
    '++++ literal +++ content',
    ' more context',
    '-obsolete',
    '+replacement',
    '+last',
  ];
  const patch = file('a', `@@ -10,4 +20,6 @@ nearby\n${rows.join('\n')}\n`);
  const parts = assertParts(patch, 114);
  assert.ok(parts.length >= 2);
  assert.ok(parts.every((part) => part.includes('+++ b/a\n@@ ')));
  assert.ok(records(parts).includes('a:22:++++ literal +++ content'));
  assert.ok(records(parts).includes('a:25:+last'));
});

test('recomputes zero-count old and new ranges for insertion-only and deletion-only fragments', () => {
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => `-deleted original line ${i}`),
    ...Array.from({ length: 5 }, (_, i) => `+inserted replacement ${i}`),
  ];
  const patch = file('a', `@@ -10,5 +20,5 @@\n${rows.join('\n')}\n`);
  const parts = assertParts(patch, 104);
  assert.ok(parts.some((part) => /@@ -\d+,\d+ \+\d+,0 @@/.test(part)));
  assert.ok(parts.some((part) => /@@ -\d+,0 \+\d+,\d+ @@/.test(part)));
});

test('preserves CRLF, Unicode code-unit limits, and attached no-newline markers', () => {
  const newline = '\r\n';
  const rows = [
    ' line',
    '-원본',
    '+𠮷 새 줄',
    '++++ header-looking content',
    '-other',
    '+마지막',
    '\\ No newline at end of file',
  ];
  const patch = file('a', `@@ -30,3 +40,4 @@ context${newline}${rows.join(newline)}${newline}`, newline);
  const parts = assertParts(patch, 109);
  assert.equal(parts.filter((part) => part.includes('\\ No newline at end of file')).length, 1);
  assert.ok(parts.some((part) => part.includes('+마지막\r\n\\ No newline at end of file\r\n')));
  assert.ok(records(parts).includes('a:42:++++ header-looking content'));
});

test('fails closed for an unrepresentable line or file header', () => {
  const patch = file('a', `@@ -1,0 +1 @@\n+${'𠮷'.repeat(120)}\n`);
  assert.throws(() => splitPatch(patch, 100), /diff line cannot fit/);
  const longHeader = file('very-long-path'.repeat(15), '@@ -1 +1 @@\n-old\n+new\n');
  assert.throws(() => splitPatch(longHeader, 100), /file header leaves no room/);
  assert.throws(() => splitPatch(patch, 0), RangeError);
});

test('rejects inconsistent oversized hunks rather than assigning false anchors', () => {
  const patch = file('a', `@@ -1,5 +1,5 @@\n-old\n+new\n${'+extra\n'.repeat(50)}`);
  assert.throws(() => splitPatch(patch, 100), /malformed or inconsistent hunk body/);
});
