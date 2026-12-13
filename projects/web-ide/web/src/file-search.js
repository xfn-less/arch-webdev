export function groupFileMatches(entries) {
  const roots = new Map();
  for (const entry of entries) {
    const parts = entry.path.split('/');
    let level = roots;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i];
      if (!level.get(name)?.children) {
        level.set(name, { name, path: parts.slice(0, i + 1).join('/'), children: new Map() });
      }
      level = level.get(name).children;
    }
    const name = parts.at(-1);
    if (!level.get(name)?.children) level.set(name, entry);
  }
  return roots;
}
