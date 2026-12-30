type Line = { start: number; end: number; text: string };
type Row = { start: number; end: number; old: number; new: number };
type Hunk = {
  start: number;
  end: number;
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  suffix: string;
  newline: string;
  rows: Row[];
};
type FileSection = { start: number; end: number; headerEnd: number; hunks: Hunk[] };

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function unsafe(message: string): never {
  throw new Error(`Cannot safely split diff: ${message}`);
}

function linesOf(patch: string): Line[] {
  const lines: Line[] = [];
  for (let start = 0; start < patch.length;) {
    const newline = patch.indexOf('\n', start);
    const end = newline < 0 ? patch.length : newline + 1;
    const contentEnd = newline < 0 ? end : newline;
    let text = patch.slice(start, contentEnd);
    if (text.endsWith('\r')) text = text.slice(0, -1);
    lines.push({ start, end, text });
    start = end;
  }
  return lines;
}

function parseSections(patch: string): FileSection[] {
  const lines = linesOf(patch);
  const sections: FileSection[] = [];
  let i = 0;
  while (i < lines.length) {
    const start = lines[i].start;
    if (!lines[i].text.startsWith('diff --git ')) unsafe('expected a diff --git file header');
    i++;
    let headerEnd = patch.length;
    let destination: string | undefined;
    const hunks: Hunk[] = [];
    while (i < lines.length && !lines[i].text.startsWith('diff --git ')) {
      const header = hunkHeader.exec(lines[i].text);
      if (!header) {
        if (hunks.length) unsafe('unexpected content after a hunk');
        if (destination === undefined && lines[i].text.startsWith('+++ ')) destination = lines[i].text;
        i++;
        continue;
      }
      if (headerEnd === patch.length) headerEnd = lines[i].start;
      if (!destination) unsafe('hunk without a +++ file header');
      const oldStart = Number(header[1]);
      const newStart = Number(header[3]);
      const oldCount = Number(header[2] ?? 1);
      const newCount = Number(header[4] ?? 1);
      if (
        !Number.isSafeInteger(oldStart + oldCount) ||
        !Number.isSafeInteger(newStart + newCount) ||
        (oldStart === 0 && oldCount !== 0) ||
        (newStart === 0 && newCount !== 0) ||
        (oldCount === 0 && newCount === 0)
      )
        unsafe('invalid hunk coordinates');
      const hunkStart = lines[i].start;
      const headerNewline =
        lines[i].end > lines[i].start && patch[lines[i].end - 1] === '\n'
          ? patch[lines[i].end - 2] === '\r'
            ? '\r\n'
            : '\n'
          : '';
      if (!headerNewline) unsafe('unterminated hunk header');
      i++;
      const rows: Row[] = [];
      let consumedOld = 0;
      let consumedNew = 0;
      let lastWasMarker = false;
      while (i < lines.length) {
        const line = lines[i];
        if (line.text === '\\ No newline at end of file') {
          if (!rows.length || lastWasMarker) unsafe('orphaned no-newline marker');
          rows[rows.length - 1].end = line.end;
          lastWasMarker = true;
          i++;
          continue;
        }
        if (consumedOld === oldCount && consumedNew === newCount) break;
        const prefix = line.text[0];
        const old = prefix === ' ' || prefix === '-' ? 1 : 0;
        const next = prefix === ' ' || prefix === '+' ? 1 : 0;
        if ((!old && !next) || consumedOld + old > oldCount || consumedNew + next > newCount)
          unsafe('malformed or inconsistent hunk body');
        if (prefix === '+' && !destination.startsWith('+++ b/'))
          unsafe('added lines have no supported destination path');
        rows.push({ start: line.start, end: line.end, old, new: next });
        consumedOld += old;
        consumedNew += next;
        lastWasMarker = false;
        i++;
      }
      if (consumedOld !== oldCount || consumedNew !== newCount) unsafe('incomplete hunk body');
      hunks.push({
        start: hunkStart,
        end: i < lines.length ? lines[i].start : patch.length,
        oldStart,
        newStart,
        oldCount,
        newCount,
        suffix: header[5],
        newline: headerNewline,
        rows,
      });
    }
    const end = i < lines.length ? lines[i].start : patch.length;
    sections.push({ start, end, headerEnd: headerEnd === patch.length ? end : headerEnd, hunks });
  }
  return sections;
}

function splitHeader(hunk: Hunk, oldOffset: number, newOffset: number, oldCount: number, newCount: number): string {
  // An empty range names the line *before* the next line, except when the
  // original side was empty already (its start is already that boundary).
  const oldStart = hunk.oldStart + oldOffset - (oldCount === 0 && hunk.oldCount !== 0 ? 1 : 0);
  const newStart = hunk.newStart + newOffset - (newCount === 0 && hunk.newCount !== 0 ? 1 : 0);
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunk.suffix}${hunk.newline}`;
}

/** Splits a repository unified diff without changing the coordinates of added lines. */
export function splitPatch(patch: string, limit = 180_000): string[] {
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError('Diff part limit must be a positive safe integer');
  if (patch.length <= limit) return [patch];

  const sections = parseSections(patch);
  const parts: string[] = [];
  let current: string[] = [];
  let size = 0;
  const flush = () => {
    if (size) parts.push(current.join(''));
    current = [];
    size = 0;
  };
  const append = (text: string) => {
    if (size + text.length > limit) flush();
    current.push(text);
    size += text.length;
  };

  for (const section of sections) {
    const length = section.end - section.start;
    if (length <= limit) {
      append(patch.slice(section.start, section.end));
      continue;
    }
    if (!section.hunks.length) unsafe('a header-only file exceeds the part limit');
    const fileHeader = patch.slice(section.start, section.headerEnd);
    if (fileHeader.length >= limit) unsafe('file header leaves no room for a hunk');
    flush();
    let fragments: string[] = [];
    let fileSize = fileHeader.length;
    const flushFile = () => {
      if (fragments.length) parts.push(fileHeader + fragments.join(''));
      fragments = [];
      fileSize = fileHeader.length;
    };
    const addHunk = (text: string) => {
      if (fileSize + text.length > limit) flushFile();
      fragments.push(text);
      fileSize += text.length;
    };
    for (const hunk of section.hunks) {
      const hunkLength = hunk.end - hunk.start;
      if (fileHeader.length + hunkLength <= limit) {
        addHunk(patch.slice(hunk.start, hunk.end));
        continue;
      }
      flushFile();
      let first = 0;
      let oldOffset = 0;
      let newOffset = 0;
      while (first < hunk.rows.length) {
        let end = first;
        let oldCount = 0;
        let newCount = 0;
        while (end < hunk.rows.length) {
          const row = hunk.rows[end];
          const nextOld = oldCount + row.old;
          const nextNew = newCount + row.new;
          const header = splitHeader(hunk, oldOffset, newOffset, nextOld, nextNew);
          if (fileHeader.length + header.length + row.end - hunk.rows[first].start > limit) break;
          oldCount = nextOld;
          newCount = nextNew;
          end++;
        }
        if (end === first) unsafe('a diff line cannot fit with its file and hunk headers');
        const header = splitHeader(hunk, oldOffset, newOffset, oldCount, newCount);
        addHunk(header + patch.slice(hunk.rows[first].start, hunk.rows[end - 1].end));
        oldOffset += oldCount;
        newOffset += newCount;
        first = end;
      }
    }
    if (fragments.length) {
      current = [fileHeader, ...fragments];
      size = fileSize;
    }
  }
  flush();
  return parts;
}
