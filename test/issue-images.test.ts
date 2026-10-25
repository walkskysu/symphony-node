import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { extractImages, prepareIssueImages } from '../src/issue-images.js';
const url = 'https://github.com/user-attachments/assets/6ff38625-6ebc-4913-9e2f-79b8fc97ccc5';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6aoAAAAAASUVORK5CYII=', 'base64');
const signal = () => new AbortController().signal;
const source = (u = url) => [{ source: 'Issue #7', text: `<img width="1659" src="${u}" />\n文字需求` }];

test('extracts HTML, Markdown and reference images, decodes entities and deduplicates', () => {
  const result = extractImages([{ source: 'Issue', text: `<img src='${url}'/>\n![duplicate](${url})\n![other][ref]\n[ref]: https://user-images.githubusercontent.com/a.png?a=1&amp;b=2` }]);
  assert.equal(result.length, 2); assert.equal(result[1].url.endsWith('?a=1&b=2'), true);
  assert.throws(() => extractImages([{ source: 'Issue', text: Array.from({length:11}, (_,i)=>`![x](https://example.com/${i})`).join('\n') }]), {category:'issue_image_error'});
});

test('downloads private GitHub attachment, strips auth on CDN redirect, creates local input and cleans up', async () => {
  const seen: (string | null)[] = [];
  const result = await prepareIssueImages(source(), 'secret', signal(), async (_u, options) => {
    seen.push(new Headers(options?.headers).get('Authorization'));
    if (seen.length === 1) return new Response(null, {status:302, headers:{location:'https://private-user-images.githubusercontent.com/1/test.png?signature=test'}});
    return new Response(png, {headers:{'content-type':'image/png'}});
  });
  assert.deepEqual(seen, ['Bearer secret', null]); assert.equal(result.images[0].source, 'Issue #7');
  assert.deepEqual(await readFile(result.images[0].path), png);
  await result.dispose(); await result.dispose(); await assert.rejects(access(result.images[0].path));
});

test('rejects non-GitHub URLs and unsafe redirects without contacting them', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; return new Response(null, {status:302, headers:{location:'http://127.0.0.1/secrets'}}); };
  await assert.rejects(prepareIssueImages(source('https://evil.example/a.png'), 'secret', signal(), transport), {category:'issue_image_error'});
  assert.equal(calls, 0);
  await assert.rejects(prepareIssueImages(source(), 'secret', signal(), transport), {category:'issue_image_error'}); assert.equal(calls, 1);
});

test('rejects HTML, wrong signatures, oversize streams and private access errors', async () => {
  for (const response of [new Response('<html>Login</html>', {headers:{'content-type':'text/html'}}), new Response('not PNG', {headers:{'content-type':'image/png'}}), new Response(null, {status:403}), new Response(png, {headers:{'content-type':'image/png','content-length':String(11*1024*1024)}}), new Response(new Uint8Array(10*1024*1024+1), {headers:{'content-type':'image/png'}})]) {
    await assert.rejects(prepareIssueImages(source(), 'secret', signal(), async () => response), {category:'issue_image_error'});
  }
});

test('cancellation is propagated instead of becoming a screenshot blocker', async () => {
  const abort = new AbortController(); abort.abort();
  await assert.rejects(prepareIssueImages(source(), 'secret', abort.signal, async () => { throw Error('must not fetch'); }), {name:'AbortError'});
});
