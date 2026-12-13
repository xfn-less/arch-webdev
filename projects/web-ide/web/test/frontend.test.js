import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, fileURL, request } from '../src/api.js';
import { inputFrame, outputBytes, resizeFrame, terminalURL } from '../src/terminal-protocol.js';

const decode = new TextDecoder();

test('file API keeps paths in a single encoded query parameter', () => {
  assert.equal(fileURL('list', ''), '/api/fs/list?path=');
  const path = '目录/foo #?&%.sh';
  const url = new URL(fileURL('read', path), 'https://example.test');
  assert.equal(url.pathname, '/api/fs/read');
  assert.deepEqual([...url.searchParams], [['path', path]]);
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
