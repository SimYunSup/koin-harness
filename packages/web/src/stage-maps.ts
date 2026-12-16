import { createDecipheriv, createPrivateKey, privateDecrypt, type KeyObject } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { DEPLOYED_STAGE } from './web-explore-policy.ts';
import type { ErrorReport } from './web-explore-browser.ts';

const MAX_BYTES = 8 * 1024 * 1024;
const BUNDLE = /^(\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.js):([1-9]\d{0,6}):([1-9]\d{0,6})$/;
const SOURCE = /^(?:\.\.\/)*(?:apps\/web\/)?(src\/(?:[A-Za-z0-9_$@.-]+\/)*[A-Za-z0-9_$@.-]+\.[jt]sx?)$/;

interface StageReport {
  environment: string;
  target?: string;
  appSha: string | null;
  candidates: { errors?: ErrorReport[] }[];
}

// A release mismatch must leave the generated frame intact, not silently use the latest map.
async function readMap(asset: string, sha: string, key: KeyObject, signal: AbortSignal, request: typeof fetch) {
  const response = await request(`${DEPLOYED_STAGE}${asset}.kmap`, { redirect: 'error', signal });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error('Stage map unavailable');
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > MAX_BYTES) throw new Error('Stage map too large');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, length);
  const secret = privateDecrypt({ key, oaepHash: 'sha256' }, bytes.subarray(0, 384));
  const decoder = createDecipheriv('aes-256-gcm', secret, bytes.subarray(384, 396));
  decoder.setAAD(Buffer.from(`${sha}\n${asset}`));
  decoder.setAuthTag(bytes.subarray(396, 412));
  const compressed = Buffer.concat([decoder.update(bytes.subarray(412)), decoder.final()]);
  const map = JSON.parse(gunzipSync(compressed, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8'));
  if (
    map.version !== 3 ||
    !Array.isArray(map.sources) ||
    typeof map.mappings !== 'string' ||
    map.sourceRoot ||
    map.sections
  ) {
    throw new Error('Invalid Stage map');
  }
  return new SourceMap({
    version: 3,
    sources: map.sources,
    names: [],
    mappings: map.mappings,
    file: asset,
    sourceRoot: '',
    sourcesContent: [],
  });
}

export async function resolveFrames(report: StageReport, key: KeyObject, request = fetch) {
  const sha = report.appSha;
  if (report.environment !== 'stage' || report.target !== DEPLOYED_STAGE || !sha || !/^[0-9a-f]{40}$/.test(sha))
    return 0;
  const groups = new Map<
    string,
    { frame: NonNullable<ErrorReport['frames']>[number]; line: number; column: number }[]
  >();
  for (const candidate of report.candidates) {
    for (const error of candidate.errors ?? []) {
      for (const frame of error.frames ?? []) {
        const match = BUNDLE.exec(frame.location);
        if (!match || frame.original) continue;
        const [, asset, line, column] = match;
        const frames = groups.get(asset) ?? [];
        frames.push({ frame, line: Number(line) - 1, column: Number(column) - 1 });
        groups.set(asset, frames);
      }
    }
  }
  if (!groups.size) return 0;
  const signal = AbortSignal.timeout(30_000);
  let count = 0;
  let failures = 0;
  for (const [asset, frames] of groups) {
    if (signal.aborted) break;
    try {
      const map = await readMap(asset, sha, key, signal, request);
      for (const { frame, line, column } of frames) {
        const entry = map.findEntry(line, column);
        if (!('originalSource' in entry) || entry.generatedLine !== line || entry.generatedColumn > column) continue;
        const source = SOURCE.exec(entry.originalSource)?.[1];
        if (!source || source.split('/').some((segment) => segment === '.' || segment === '..')) continue;
        frame.original = `apps/web/${source}:${entry.originalLine + 1}:${entry.originalColumn + 1}`;
        count++;
      }
    } catch {
      // Old releases, key rotations and incomplete uploads must not suppress the original evidence.
      failures++;
    }
  }
  if (failures || signal.aborted)
    console.warn(`Stage maps: ${failures} unavailable, deadline exceeded: ${signal.aborted}`);
  return count;
}

if (import.meta.main) {
  const [file, keyFile] = process.argv.slice(2);
  const report: StageReport = JSON.parse(await readFile(file, 'utf8'));
  if (report.candidates.some((candidate) => candidate.errors?.some((error) => error.frames?.length))) {
    const count = await resolveFrames(report, createPrivateKey(await readFile(keyFile)));
    if (count) {
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    }
    console.log(`Stage maps: ${count} app frames resolved`);
  }
}
