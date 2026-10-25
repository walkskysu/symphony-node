import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SymphonyError } from './types.js';

export interface ImageSource { source: string; text: string }
export interface IssueImage { path: string; source: string }
const MAX_IMAGES = 10, MAX_BYTES = 10 * 1024 * 1024, MAX_TOTAL = 30 * 1024 * 1024;
const fail = (reason: string): never => { throw new SymphonyError('issue_image_error', reason); };
const decode = (s: string) => s.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");

export function extractImages(sources: ImageSource[]): { url: string; source: string }[] {
  const found = new Map<string, string>();
  for (const { source, text } of sources) {
    const add = (url: string) => { const value = decode(url.trim()); if (!found.has(value)) found.set(value, source); };
    for (const m of text.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi)) add(m[1] ?? m[2] ?? m[3]);
    for (const m of text.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^\n]*?["'])?\s*\)/g)) add(m[1] ?? m[2]);
    const refs = new Map([...text.matchAll(/^\s*\[([^\]]+)\]:\s*<?([^\s>]+)>?/gm)].map(m => [m[1].toLowerCase(), m[2]]));
    for (const m of text.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]/g)) { const url = refs.get((m[2] || m[1]).toLowerCase()); if (url) add(url); }
  }
  if (found.size > MAX_IMAGES) fail(`Too many screenshot attachments; maximum ${MAX_IMAGES}.`);
  return [...found].map(([url, source]) => ({ url, source }));
}

function checkedURL(value: string): URL {
  let u: URL; try { u = new URL(value); } catch { return fail('Screenshot URL is invalid. Upload the image as a GitHub attachment.'); }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) fail('Screenshot URL must use HTTPS without credentials.');
  const githubAsset = u.hostname === 'github.com' && /^\/user-attachments\/assets\/[a-f0-9-]+\/?$/i.test(u.pathname);
  const cdn = ['user-images.githubusercontent.com', 'private-user-images.githubusercontent.com', 'github-production-user-asset-6210df.s3.amazonaws.com'].includes(u.hostname);
  if (!githubAsset && !cdn) fail('Unsupported screenshot host or redirect. Upload the image directly to GitHub.');
  return u;
}

async function download(value: string, token: string, signal: AbortSignal, transport: typeof fetch): Promise<{ bytes: Buffer; ext: string }> {
  let url = checkedURL(value);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  for (let hop = 0; hop <= 4; hop++) {
    // Credentials are sent only to GitHub's attachment endpoint, never to a redirect/CDN.
    const response = await transport(url.href, { redirect: 'manual', signal: deadline,
      headers: { Accept: 'image/png,image/jpeg,image/webp', ...(url.hostname === 'github.com' ? { Authorization: `Bearer ${token}` } : {}) } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel(); const location = response.headers.get('location');
      if (!location) fail('Screenshot redirect has no destination.');
      url = checkedURL(new URL(location!, url).href); continue;
    }
    if (!response.ok) { await response.body?.cancel(); fail(`Screenshot download returned HTTP ${response.status}; check attachment access.`); }
    if (Number(response.headers.get('content-length')) > MAX_BYTES) { await response.body?.cancel(); fail('Screenshot exceeds 10 MiB.'); }
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(type ?? '')) { await response.body?.cancel(); fail('Screenshot must be PNG, JPEG or WebP (not HTML, SVG or GIF).'); }
    if (!response.body) fail('Screenshot response is empty.');
    const reader = response.body!.getReader(), chunks: Buffer[] = []; let length = 0;
    try {
      while (true) { const { done, value: chunk } = await reader.read(); if (done) break; length += chunk.length;
        if (length > MAX_BYTES) fail('Screenshot exceeds 10 MiB.'); chunks.push(Buffer.from(chunk)); }
    } finally { await reader.cancel(); }
    const bytes = Buffer.concat(chunks);
    const ext = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'jpg'
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : '';
    if (!ext || type !== ({ png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as Record<string, string>)[ext]) fail('Screenshot content does not match its image type.');
    return { bytes, ext };
  }
  return fail('Screenshot has too many redirects.');
}

export async function prepareIssueImages(sources: ImageSource[], token: string, signal: AbortSignal, transport: typeof fetch = fetch) {
  const urls = extractImages(sources), images: IssueImage[] = []; let directory: string | undefined, total = 0;
  const dispose = async () => { if (directory) { await rm(directory, { recursive: true, force: true }); directory = undefined; } };
  try {
    for (const [i, item] of urls.entries()) {
      signal.throwIfAborted(); const result = await download(item.url, token, signal, transport); total += result.bytes.length;
      if (total > MAX_TOTAL) fail('Combined screenshots exceed 30 MiB.');
      directory ??= await mkdtemp(path.join(tmpdir(), 'symphony-images-'));
      const file = path.join(directory, `${i + 1}.${result.ext}`); await writeFile(file, result.bytes, { flag: 'wx' });
      images.push({ path: file, source: item.source });
    }
    return { images, dispose };
  } catch (e) {
    await dispose(); signal.throwIfAborted();
    if (e instanceof SymphonyError) throw e;
    throw new SymphonyError('issue_image_error', 'Screenshot download failed or timed out. Check attachment access and network, then retry.');
  }
}
