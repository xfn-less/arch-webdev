const key = 'web-ide:open-tabs:v1';
const maxTabs = 32;

function normalize(value) {
  const all = Array.isArray(value?.paths) ? [...new Set(value.paths.filter((path) => typeof path === 'string' && path.length > 0))] : [];
  const active = all.includes(value?.active) ? value.active : null;
  const paths = all.slice(0, maxTabs);
  if (active && !paths.includes(active)) paths[maxTabs - 1] = active;
  return { paths, active };
}

// Session storage survives a refresh without synchronizing separate browser tabs.
export function readOpenTabs(storage) {
  try {
    return normalize(JSON.parse((storage ?? sessionStorage).getItem(key)));
  } catch {
    return { paths: [], active: null };
  }
}

export function rememberOpenTabs(paths, active, storage) {
  try {
    (storage ?? sessionStorage).setItem(key, JSON.stringify(normalize({ paths, active })));
  } catch {
    // Storage may be disabled or full; the current workspace still works.
  }
}
