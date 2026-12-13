export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function request(path, { method = 'GET', body, raw, signal } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      // Fetch's CORS mode preserves Origin on writes under Referrer-Policy: no-referrer.
      mode: 'cors',
      cache: 'no-store',
      headers: raw !== undefined ? { 'Content-Type': 'application/octet-stream' }
        : body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('无法连接服务，请检查网络后重试。');
  }
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new ApiError(response.status, problem?.error || `请求失败（${response.status}）。`);
  }
  if (method === 'HEAD' || response.status === 204 || raw !== undefined) return;
  return response.json();
}

export function fileURL(action, path) {
  return `/api/fs/${action}?${new URLSearchParams({ path })}`;
}
