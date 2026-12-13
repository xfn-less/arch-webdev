import { useEffect, useState } from 'preact/hooks';
import { ChevronRight, FileText, FileWarning, Folder, FolderOpen } from 'lucide-preact';
import { fileURL } from './api.js';
import { FileName } from './file-name.jsx';

function Entry({ entry, depth, active, pending, openFile, directory }) {
  const [open, setOpen] = useState(false);
  const { kind, name, path } = entry;
  const folder = kind === 'dir';
  const unsupported = kind === 'unsupported';
  const Icon = folder ? (open ? FolderOpen : Folder) : unsupported ? FileWarning : FileText;
  return <li>
    <button type="button" class="file-row ghost" style={{ '--depth': Math.min(depth, 8) }}
      disabled={unsupported} title={name} aria-label={`${folder ? '目录' : unsupported ? '不支持' : '文件'} ${name}`}
      aria-expanded={folder ? open : undefined}
      aria-current={!folder && active === path ? 'true' : undefined}
      data-pending={!folder && pending === path ? '' : undefined}
      onClick={() => folder ? setOpen(!open) : openFile(path)}>
      <ChevronRight class="tree-caret" data-leaf={!folder ? '' : undefined} aria-hidden="true" />
      <Icon aria-hidden="true" />
      <FileName name={name} />
    </button>
    {folder && open && <Directory {...directory} path={path} depth={depth + 1} active={active} pending={pending} openFile={openFile} />}
  </li>;
}

function Directory({ path, depth, api, authenticated, active, pending, openFile }) {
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
  }, [api, authenticated, path]);

  const style = { '--depth': Math.min(depth, 8) };
  const entries = listing.entries;
  return <>
    {listing.error && <p class="tree-note error" style={style} role="alert">{listing.error}</p>}
    {!listing.error && !entries && <p class="tree-note" style={style} role="status">正在读取目录…</p>}
    {entries?.length === 0 && <p class="tree-note" style={style}>空目录</p>}
    {entries?.length > 0 && <ul class="file-list">
      {entries.map((entry, index) => <Entry key={entry.path || index} entry={entry} depth={depth} active={active} pending={pending} openFile={openFile}
        directory={{ api, authenticated }} />)}
    </ul>}
  </>;
}

export function Explorer({ api, authenticated, openFile, active, pending, fileError }) {
  return <>
    <p class="visually-hidden" role="status">{pending ? `正在打开 ${pending}…` : ''}</p>
    <div class="explorer-scroll">
      <Directory api={api} authenticated={authenticated} path="" depth={0} active={active} pending={pending} openFile={openFile} />
    </div>
    {fileError && <p class="explorer-error notice error" role="alert">{fileError}</p>}
  </>;
}
