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

// Match the server's 32 KiB limit, including the one-byte frame tag.
const maxInput = (32 << 10) - 1;

export function batchTerminalInput(send) {
  let parts = [];
  let length = 0;
  let scheduled = false;

  function flush() {
    if (!length) return;
    const bytes = new Uint8Array(length + 1);
    let offset = 1;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    parts = [];
    length = 0;
    send(bytes);
  }

  function append(data) {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    for (let offset = 0; offset < bytes.length;) {
      const end = Math.min(bytes.length, offset + maxInput - length);
      parts.push(bytes.subarray(offset, end));
      length += end - offset;
      offset = end;
      if (length === maxInput) flush();
    }
    if (length && !scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        flush();
      });
    }
  }

  return { append, flush };
}

export function resizeFrame({ cols, rows }) {
  return frame(1, encoder.encode(JSON.stringify({ cols, rows })));
}

export function outputBytes(message) {
  const bytes = new Uint8Array(message);
  return bytes[0] === 0 ? bytes.subarray(1) : null;
}
