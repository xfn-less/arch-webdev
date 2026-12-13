import { useEffect, useState } from 'preact/hooks';
import { ChevronRight, FileText, FileWarning, Folder, FolderOpen, LogOut, RefreshCw } from 'lucide-preact';
import { fileURL } from './api.js';

function Entry({ entry, depth, active, openFile, directory }) {
  const [open, setOpen] = useState(false);
  const { kind, name, path } = entry;
  const folder = kind === 'dir';
  const unsupported = kind === 'unsupported';
  const Icon = folder ? (open ? FolderOpen : Folder) : unsupported ? FileWarning : FileText;
  return <li>
    <button type="button" class="file-row ghost" style={{ '--depth': Math.min(depth, 8) }}
      disabled={unsupported} title={name} aria-expanded={folder ? open : undefined}
      aria-current={!folder && active === path ? 'true' : undefined}
      onClick={() => folder ? setOpen(!open) : openFile(path)}>
      <ChevronRight class="tree-caret" data-leaf={!folder ? '' : undefined} aria-hidden="true" />
      <Icon aria-hidden="true" />
      <span class="visually-hidden">{folder ? '目录' : unsupported ? '不支持' : '文件'} </span><span>{name}</span>
    </button>
    {folder && open && <Directory {...directory} path={path} depth={depth + 1} active={active} openFile={openFile} />}
  </li>;
}

function Directory({ path, depth, api, authenticated, refresh, active, openFile }) {
  const [listing, setListing] = useState({});

  useEffect(() => {
    if (!authenticated) return;
    const controller = new AbortController();
    api(fileURL('list', path), { signal: controller.signal }).then(({ entries }) => {
      if (!controller.signal.aborted) setListing({ entries });
    }).catch((error) => {
      if (!controller.signal.aborted) setListing((old) => ({ ...old, error: error.message }));
    });
    return () => controller.abort();
  }, [api, authenticated, path, refresh]);

  const style = { '--depth': Math.min(depth, 8) };
  const entries = listing.entries;
  return <>
    {listing.error && <p class="tree-note error" style={style} role="alert">{listing.error}</p>}
    {!listing.error && !entries && <p class="tree-note" style={style} role="status">正在读取目录…</p>}
    {entries?.length === 0 && <p class="tree-note" style={style}>空目录</p>}
    {entries?.length > 0 && <ul class="file-list">
      {entries.map((entry, index) => <Entry key={entry.path || index} entry={entry} depth={depth} active={active} openFile={openFile}
        directory={{ api, authenticated, refresh }} />)}
    </ul>}
  </>;
}

export function Explorer({ api, authenticated, openFile, active, pending, fileError, logout, loggingOut, logoutError, saving }) {
  const [refresh, setRefresh] = useState(0);
  return <>
    <div class="explorer-scroll">
      {pending && <p class="notice" role="status">正在打开 {pending}…</p>}
      {fileError && <p class="notice error" role="alert">{fileError}</p>}
      <Directory api={api} authenticated={authenticated} path="" depth={0} refresh={refresh} active={active} openFile={openFile} />
    </div>
    {logoutError && <p class="notice error" role="alert">{logoutError}</p>}
    <div class="explorer-actions">
      <button type="button" class="icon-button ghost" aria-label="刷新目录" title="刷新目录"
        onClick={() => setRefresh((n) => n + 1)}><RefreshCw aria-hidden="true" /></button>
      <button type="button" class="icon-button ghost" aria-label="退出登录" title="退出登录" disabled={saving || loggingOut}
        onClick={logout}><LogOut aria-hidden="true" /></button>
      {loggingOut && <span class="visually-hidden" role="status">正在退出…</span>}
    </div>
  </>;
}
