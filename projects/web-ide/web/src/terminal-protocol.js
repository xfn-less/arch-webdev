const encoder = new TextEncoder();

export function terminalURL(href, { cols, rows }) {
  const url = new URL('/api/term', href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ cols, rows });
  return url.href;
}

function frame(type, payload) {
  const bytes = new Uint8Array(payload.length + 1);
  bytes[0] = type;
  bytes.set(payload, 1);
  return bytes;
}

export function inputFrame(data) {
  return frame(0, typeof data === 'string' ? encoder.encode(data) : data);
}

export function resizeFrame({ cols, rows }) {
  return frame(1, encoder.encode(JSON.stringify({ cols, rows })));
}

export function outputBytes(message) {
  const bytes = new Uint8Array(message);
  return bytes[0] === 0 ? bytes.subarray(1) : null;
}
