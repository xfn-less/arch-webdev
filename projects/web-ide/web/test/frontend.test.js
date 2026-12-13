import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, fileURL, request } from '../src/api.js';
import { groupFileMatches } from '../src/file-search.js';
import { readOpenTabs, rememberOpenTabs } from '../src/open-tabs.js';
import { batchTerminalInput, inputFrame, outputBytes, resizeFrame, terminalURL } from '../src/terminal-protocol.js';

const decode = new TextDecoder();

test('file API keeps paths in a single encoded query parameter', () => {
  assert.equal(fileURL('list', ''), '/api/fs/list?path=');
  const path = '目录/foo #?&%.sh';
  const url = new URL(fileURL('read', path), 'https://example.test');
  assert.equal(url.pathname, '/api/fs/read');
  assert.deepEqual([...url.searchParams], [['path', path]]);
});

test('matching filenames keep full paths and only the relevant parent branches', () => {
  const entries = ['a/deep/name.txt', 'a/second.txt', '__proto__/name.txt', 'root.md'].map((path) => ({
    path, name: path.split('/').at(-1), kind: 'file',
  }));
  const roots = groupFileMatches(entries);
  assert.deepEqual([...roots.keys()], ['a', '__proto__', 'root.md']);
  const a = roots.get('a').children;
  assert.deepEqual([...a.keys()], ['deep', 'second.txt']);
  assert.equal(a.get('deep').path, 'a/deep');
  assert.equal(a.get('deep').children.get('name.txt'), entries[0]);
  assert.equal(roots.get('__proto__').children.get('name.txt'), entries[2]);
  assert.equal(roots.get('root.md'), entries[3]);
});

test('login uses same-origin JSON and accepts a bodyless success', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal(await request('/api/login', { method: 'POST', body: { password: 'sample' } }), undefined);
  const [[path, options]] = fetch.mock.calls.map((call) => call.arguments);
  assert.equal(path, '/api/login');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.mode, 'cors');
  assert.equal(options.cache, 'no-store');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), { password: 'sample' });
});

test('save sends path, draft and revision and exposes HTTP conflict status', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: '文件已修改' }, { status: 409 }));
  const body = { path: 'example.sh', text: '本地草稿\n', revision: 'old' };
  await assert.rejects(request('/api/fs/write', { method: 'PUT', body }), (error) =>
    error instanceof ApiError && error.status === 409 && error.message === '文件已修改');
  const [path, options] = fetch.mock.calls[0].arguments;
  assert.equal(path, '/api/fs/write');
  assert.equal(options.method, 'PUT');
  assert.deepEqual(JSON.parse(options.body), body);
});

test('upload streams the File unchanged and accepts an empty 201', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 201 }));
  const file = new File([Uint8Array.of(0, 128, 255)], '图.png', { type: 'image/png' });
  assert.equal(await request(fileURL('upload', `a/${file.name}`), { method: 'POST', raw: file }), undefined);
  const [path, options] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(path, 'https://example.test').searchParams.get('path'), 'a/图.png');
  assert.equal(options.body, file);
  assert.equal(options.headers['Content-Type'], 'application/octet-stream');
  assert.equal(options.mode, 'cors');
});

test('media HEAD has no response body', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { headers: { 'Content-Type': 'audio/flac' } }));
  assert.equal(await request(fileURL('media', 'clip.flac'), { method: 'HEAD' }), undefined);
  assert.equal(fetch.mock.calls[0].arguments[1].method, 'HEAD');
});

test('tab snapshots store only ordered, unique paths and the active file', () => {
  let content;
  const storage = { getItem: () => content, setItem: (_, value) => { content = value; } };
  rememberOpenTabs(['a.sh', '嵌套/图.png', 'a.sh', '', { path: 'b', draft: 'secret' }], '嵌套/图.png', storage);
  assert.deepEqual(JSON.parse(content), { paths: ['a.sh', '嵌套/图.png'], active: '嵌套/图.png' });
  assert.deepEqual(readOpenTabs(storage), { paths: ['a.sh', '嵌套/图.png'], active: '嵌套/图.png' });
  const many = Array.from({ length: 40 }, (_, i) => `${i}.txt`);
  rememberOpenTabs(many, many.at(-1), storage);
  assert.deepEqual(readOpenTabs(storage), { paths: [...many.slice(0, 31), many.at(-1)], active: many.at(-1) });
});

test('tab restore tolerates invalid or blocked session storage', () => {
  assert.deepEqual(readOpenTabs({ getItem: () => '{broken' }), { paths: [], active: null });
  const denied = () => { throw new Error('storage denied'); };
  assert.deepEqual(readOpenTabs({ getItem: denied }), { paths: [], active: null });
  assert.doesNotThrow(() => rememberOpenTabs(['a'], 'a', { setItem: denied }));
});

test('terminal URL derives scheme, host and port from the page', () => {
  const size = { cols: 80, rows: 24 };
  assert.equal(terminalURL('https://example.test:8443/?discard=1#ignored', size), 'wss://example.test:8443/api/term?cols=80&rows=24');
  assert.equal(terminalURL('http://127.0.0.1:8080/', size), 'ws://127.0.0.1:8080/api/term?cols=80&rows=24');
});

test('terminal frame tags distinguish UTF-8 input, raw bytes and resize JSON', () => {
  const input = inputFrame('中\x03');
  assert.equal(input[0], 0);
  assert.equal(decode.decode(outputBytes(input.buffer)), '中\x03');
  assert.deepEqual([...inputFrame(Uint8Array.of(255, 0))], [0, 255, 0]);
  const size = { cols: 111, rows: 27 };
  const resize = resizeFrame(size);
  assert.equal(resize[0], 1);
  assert.deepEqual(JSON.parse(decode.decode(resize.subarray(1))), size);
  assert.equal(outputBytes(resize.buffer), null);
  assert.equal(outputBytes(new ArrayBuffer(0)), null);
});

test('terminal coalesces a palette-query burst into one ordered binary frame', async () => {
  const sent = [];
  const pending = batchTerminalInput((frame) => sent.push(frame));
  const replies = Array.from({ length: 20 }, (_, i) => `\x1b]4;${i};rgb:aaaa/bbbb/cccc\x07`);
  for (const reply of replies) pending.append(reply);
  assert.equal(sent.length, 0);
  await Promise.resolve();
  assert.deepEqual(sent, [inputFrame(replies.join(''))]);
});

test('terminal flushes before resize and caps frames without changing bytes', async () => {
  const sent = [];
  const pending = batchTerminalInput((frame) => sent.push(frame));
  pending.append('中');
  pending.append(Uint8Array.of(255));
  pending.flush();
  const resize = resizeFrame({ cols: 80, rows: 2 });
  sent.push(resize);
  const large = Uint8Array.from({ length: 65540 }, (_, i) => i % 256);
  pending.append(large);
  await Promise.resolve();
  assert.deepEqual(sent[0], Uint8Array.of(0, 228, 184, 173, 255));
  assert.equal(sent[1], resize);
  assert.deepEqual(sent.slice(2).map((frame) => frame.length), [32768, 32768, 7]);
  assert.deepEqual(Buffer.concat(sent.slice(2).map((frame) => frame.subarray(1))), Buffer.from(large));
});
