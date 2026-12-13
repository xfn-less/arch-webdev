import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ChevronRight, Eye, EyeOff, FileText, FileWarning, Folder, FolderOpen, Upload, X } from 'lucide-preact';
import { fileURL } from './api.js';
import { FileName } from './file-name.jsx';
import { groupFileMatches } from './file-search.js';

const moveType = 'application/x-web-ide-file';
const outcomeUnknown = (error) => !error.status || error.status >= 500;
function dropMode(transfer, movingFile) {
  const types = Array.from(transfer?.types || []);
  if (types.includes('Files')) return 'upload';
  if (movingFile && types.includes(moveType)) return 'move';
}

function Entry({ entry, depth, tree }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const row = useRef(null);
  const { reveal, finishReveal } = tree;
  const { kind, name, path } = entry;
  const folder = kind === 'dir';
  const unsupported = kind === 'unsupported';
  const Icon = folder ? (open ? FolderOpen : Folder) : unsupported ? FileWarning : FileText;
  useLayoutEffect(() => {
    if (!reveal || !path) return;
    if (folder && reveal.path.startsWith(`${path}/`)) {
      // Keep manual disclosure state: only a new reveal request opens the branch.
      setOpen(true);
    } else if (!folder && path === reveal.path) {
      const scroll = row.current.closest('.explorer-scroll');
      const viewport = scroll.getBoundingClientRect();
      if (!viewport.height) return;
      const box = row.current.getBoundingClientRect();
      if (box.top < viewport.top) scroll.scrollTop += box.top - viewport.top;
      else if (box.bottom > viewport.bottom) scroll.scrollTop += box.bottom - viewport.bottom;
      finishReveal(reveal);
    }
  }, [reveal, path, folder, finishReveal]);
  return <li>
    <button type="button" class="file-row ghost" ref={row} style={{ '--depth': Math.min(depth, 8) }}
      disabled={unsupported} title={name} aria-label={`${folder ? '目录' : unsupported ? '不支持' : '文件'} ${name}`}
      aria-expanded={folder ? open : undefined}
      aria-busy={open && loading ? 'true' : undefined}
      aria-current={!folder && tree.active === path ? 'true' : undefined}
      data-pending={!folder && tree.pending === path ? '' : undefined}
      data-drop-dir={folder ? path : undefined} data-drop-target={folder && tree.drop?.directory === path ? '' : undefined}
      draggable={kind === 'file' && !tree.narrow && !tree.searching}
      onDragStart={kind === 'file' && !tree.searching ? (event) => tree.startMove(event, path) : undefined}
      onClick={() => {
        if (!folder) tree.openFile(path);
        else {
          if (open && reveal?.path.startsWith(`${path}/`)) finishReveal(reveal);
          setLoading(!open);
          setOpen(!open);
        }
      }}>
      <ChevronRight class="tree-caret" data-leaf={!folder ? '' : undefined} aria-hidden="true" />
      <Icon aria-hidden="true" />
      <FileName name={name} />
      {folder && <span class="folder-loading" aria-hidden="true">…</span>}
    </button>
    {folder && <span class="visually-hidden" role="status">{open && loading ? `正在读取目录：${name}` : ''}</span>}
    {folder && open && <Directory path={path} depth={depth + 1} tree={tree} onLoading={setLoading} />}
  </li>;
}

function Directory({ path, depth, tree, onLoading }) {
  const [listing, setListing] = useState({});
  const { api, authenticated } = tree;
  const revision = tree.changes.get(path);

  useEffect(() => {
    if (!authenticated) return;
    const controller = new AbortController();
    onLoading?.(true);
    api(fileURL('list', path), { signal: controller.signal }).then(({ entries }) => {
      if (!controller.signal.aborted) setListing({ entries, revision });
    }).catch((error) => {
      if (!controller.signal.aborted) setListing((old) => ({ ...old, revision, error: error.message }));
    }).finally(() => {
      if (!controller.signal.aborted) onLoading?.(false);
    });
    return () => controller.abort();
  }, [api, authenticated, path, revision, onLoading]);

  const style = { '--depth': Math.min(depth, 8) };
  const { showHidden } = tree;
  const entries = listing.entries;
  const visibleEntries = showHidden ? entries : entries?.filter(({ name }) => !name.startsWith('.'));
  const { reveal, finishReveal } = tree;
  useEffect(() => {
    if (!reveal || (path && !reveal.path.startsWith(`${path}/`)) || listing.revision !== revision) return;
    const prefix = path ? `${path}/` : '';
    const child = prefix + reveal.path.slice(prefix.length).split('/')[0];
    const kind = child === reveal.path ? 'file' : 'dir';
    if (listing.error || (!showHidden && child.slice(prefix.length).startsWith('.')) ||
        (entries && !entries.some((entry) => entry.path === child && entry.kind === kind))) finishReveal(reveal);
  }, [reveal, path, listing, revision, entries, showHidden, finishReveal]);
  return <>
    {listing.error && <p class="tree-note error" style={style} role="alert">{listing.error}</p>}
    {!path && !listing.error && !entries && <p class="tree-note" style={style} role="status">正在读取目录…</p>}
    {visibleEntries?.length === 0 && <p class="tree-note" style={style}>{entries.length ? '没有可见文件' : '空目录'}</p>}
    {visibleEntries?.length > 0 && <ul class="file-list">
      {visibleEntries.map((entry) => <Entry key={entry.name} entry={entry} depth={depth} tree={tree} />)}
    </ul>}
  </>;
}

function MatchBranches({ branches, depth = 0, tree }) {
  const nodes = [...branches.values()];
  return <ul class="file-list">
    {[...nodes.filter((node) => node.children), ...nodes.filter((node) => !node.children)].map((node) => node.children
      ? <li key={node.path}>
        <div class="file-row search-branch" style={{ '--depth': Math.min(depth, 8) }} title={node.name}>
          <ChevronRight class="tree-caret" aria-hidden="true" />
          <FolderOpen aria-hidden="true" /><FileName name={node.name} />
        </div>
        <MatchBranches branches={node.children} depth={depth + 1} tree={tree} />
      </li>
      : <Entry key={node.path} entry={node} depth={depth} tree={tree} />)}
  </ul>;
}

const noMatches = [];

export const parentDirectory = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const openBeforeMoving = '请先关闭该文件的标签，再移动；未保存的草稿不会被自动关闭。';

export function Explorer({ api, authenticated, openFile, active, pending, moveFile, canMove,
  narrow, drawerOpen, drawerClose, closeDrawer, onDrawerKey, reveal, finishReveal, obscured }) {
  const sidebar = useRef(null);
  const input = useRef(null);
  const searchInput = useRef(null);
  const matchArea = useRef(null);
  const job = useRef(null);
  const movingFile = useRef(null);
  const [busy, setBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [drop, setDrop] = useState(null);
  const [message, setMessage] = useState(null);
  const [changes, setChanges] = useState(() => new Map());
  const composing = useRef(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState(null);
  const searching = [...query].length >= 2;
  const searchVisible = authenticated && searching && !obscured && (!narrow || drawerOpen);
  const request = useMemo(() => ({ query, showHidden, changes, searchVisible }), [query, showHidden, changes, searchVisible]);
  const current = result?.request === request ? result : null;
  const matches = current?.entries || noMatches;
  const branches = useMemo(() => groupFileMatches(matches), [matches]);
  const searchStatus = !searchVisible || current?.error ? '' : !current ? '正在查找…'
    : current.limited ? (matches.length ? '搜索未完成，仅显示部分结果。' : '搜索未完成，在已搜索的目录中没有匹配。')
    : matches.length ? `找到 ${matches.length} 个文件。` : '没有匹配的文件。';

  useEffect(() => {
    const { query, showHidden, searchVisible } = request;
    if (!searchVisible) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      const parameters = new URLSearchParams({ q: query });
      if (showHidden) parameters.set('hidden', '1');
      try {
        const { entries, limited } = await api(`/api/fs/search?${parameters}`, { signal });
        if (!signal.aborted) setResult({ request, entries, limited });
      } catch (error) {
        if (!signal.aborted) setResult({ request, error: error.message });
      }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, request]);

  function refresh(...directories) {
    if (matchArea.current?.contains(document.activeElement)) {
      (drawerOpen ? drawerClose.current : searchInput.current)?.focus({ preventScroll: true });
    }
    setChanges((old) => {
      const next = new Map(old);
      for (const directory of directories) next.set(directory, (next.get(directory) || 0) + 1);
      return next;
    });
  }

  useEffect(() => {
    if (!authenticated) return;
    return () => job.current?.abort();
  }, [authenticated]);

  useEffect(() => {
    if (!message?.done || message.error) return;
    const timer = setTimeout(() => setMessage(null), 5000);
    return () => clearTimeout(timer);
  }, [message]);

  useEffect(() => {
    if (!authenticated) return;
    function outside(event) {
      if (sidebar.current.contains(event.target)) return;
      if (!dropMode(event.dataTransfer, movingFile.current)) return;
      event.preventDefault(); // Dropping an OS file outside the tree must not navigate away.
      if (event.type === 'dragover') event.dataTransfer.dropEffect = 'none';
      else event.stopPropagation(); // Before CodeMirror can insert a dropped file into a draft.
      setDrop(null);
    }
    function end() {
      movingFile.current = null;
      setDrop(null);
    }
    window.addEventListener('dragover', outside, true);
    window.addEventListener('drop', outside, true);
    window.addEventListener('dragend', end);
    return () => {
      window.removeEventListener('dragover', outside, true);
      window.removeEventListener('drop', outside, true);
      window.removeEventListener('dragend', end);
      end();
    };
  }, [authenticated]);

  async function run(task) {
    if (job.current || !authenticated) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setMessage(null);
    try {
      await task(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setMessage({ error: error.message });
    } finally {
      job.current = null;
      setBusy(false);
    }
  }

  function upload(files, directory, skipped = 0) {
    if (!files.length && !skipped) return;
    return run(async (signal) => {
      const prefix = directory ? `${directory}/` : '';
      const errors = skipped ? [`已忽略 ${skipped} 个目录或不可读取的项目。`] : [];
      let count = 0, failures = 0, unknown = false;
      for (const file of files) {
        if (signal.aborted) break;
        setMessage({ text: `正在上传 ${count + failures + 1}/${files.length}…` });
        try {
          await api(fileURL('upload', prefix + file.name), { method: 'POST', raw: file, signal });
          count++;
        } catch (error) {
          if (outcomeUnknown(error)) {
            unknown = true;
            errors.push(`${file.name}：上传结果未确认，请先检查目标目录。`);
            break;
          }
          failures++;
          if (failures <= 3) errors.push(`${file.name}：${error.message}`);
          if (error.status === 401) break;
        }
      }
      if (count || unknown) refresh(directory);
      const skippedFiles = files.length - count - failures - Number(unknown);
      if (skippedFiles) errors.push(`${skippedFiles} 个文件未尝试。`);
      if (failures > 3) errors.unshift(`共 ${failures} 个文件未上传。`);
      setMessage({ done: true, text: `已上传 ${count} 个文件。`, error: errors.join(' ') });
    });
  }

  function startMove(event, path) {
    if (job.current || !canMove(path)) {
      event.preventDefault();
      if (!job.current) setMessage({ error: openBeforeMoving });
      return;
    }
    movingFile.current = path;
    event.dataTransfer.setData(moveType, path);
    event.dataTransfer.effectAllowed = 'move';
  }

  function targetDirectory(event) {
    return event.target.closest('[data-drop-dir]')?.dataset.dropDir;
  }
  function dragOver(event) {
    const mode = dropMode(event.dataTransfer, movingFile.current);
    if (!mode) return;
    event.preventDefault();
    const directory = targetDirectory(event);
    const accepted = directory !== undefined && !job.current && (mode === 'upload' || parentDirectory(movingFile.current) !== directory);
    event.dataTransfer.dropEffect = accepted ? (mode === 'upload' ? 'copy' : 'move') : 'none';
    const destination = accepted ? directory : undefined;
    setDrop((old) => old?.mode === mode && old.directory === destination ? old : { mode, directory: destination });
  }
  function onDrop(event) {
    const transfer = event.dataTransfer;
    const mode = dropMode(transfer, movingFile.current);
    if (!mode) return;
    event.preventDefault();
    setDrop(null);
    const directory = targetDirectory(event);
    if (directory === undefined) return;
    if (mode === 'upload') {
      const items = Array.from(transfer.items || []).filter((item) => item.kind === 'file');
      if (!items.length) {
        upload(Array.from(transfer.files), directory);
        return;
      }
      const files = items.map((item) => item.webkitGetAsEntry?.()?.isDirectory ? null : item.getAsFile()).filter(Boolean);
      upload(files, directory, items.length - files.length);
      return;
    }
    const path = movingFile.current;
    movingFile.current = null;
    if (transfer.getData(moveType) !== path || parentDirectory(path) === directory) return;
    run(async (signal) => {
      try {
        await moveFile(path, directory, signal);
        refresh(parentDirectory(path), directory);
        setMessage({ done: true, text: `已移动 ${path.split('/').at(-1)}。` });
      } catch (error) {
        if (!outcomeUnknown(error)) throw error;
        refresh(parentDirectory(path), directory);
        setMessage({ error: '移动结果未确认，请先检查来源和目标目录。' });
      }
    });
  }

  function openFromTree(path) {
    if (!job.current) setMessage(null);
    openFile(path);
  }

  const tree = { api, authenticated, active, pending, reveal: searching ? null : reveal, finishReveal,
    openFile: openFromTree, changes, drop, startMove, narrow, showHidden, searching };

  return <aside id="file-explorer" class="explorer" ref={sidebar} data-open={drawerOpen ? '' : undefined} aria-label="文件树"
    role={drawerOpen ? 'dialog' : undefined} aria-modal={drawerOpen ? 'true' : undefined} onKeyDown={onDrawerKey}
    onDragOver={dragOver} onDragLeave={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setDrop(null);
    }} onDrop={onDrop}>
    <header class="explorer-header" data-root-drop={drop?.directory === '' ? '' : undefined}>
      <h2 data-drop-dir="">文件树</h2>
      {drawerOpen && <button type="button" class="drawer-close raised icon-button" ref={drawerClose} aria-label="关闭文件侧栏"
        onClick={() => closeDrawer()}><X aria-hidden="true" /></button>}
      <search class="explorer-search">
        <form onSubmit={(event) => event.preventDefault()}>
          <label class="visually-hidden" for="file-search">搜索文件名（至少两个字符）</label>
          <input id="file-search" type="search" name="q" ref={searchInput} placeholder="搜索文件" autoComplete="off"
            autocapitalize="off" autocorrect="off" spellcheck="false" maxLength={128} enterKeyHint="search"
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={(event) => {
              composing.current = false;
              setQuery(event.currentTarget.value.trim());
            }} onInput={(event) => {
              if (!composing.current && !event.isComposing) setQuery(event.currentTarget.value.trim());
            }} />
        </form>
      </search>
      <div class="explorer-actions">
        <input type="file" ref={input} hidden multiple onChange={(event) => {
          const files = Array.from(event.currentTarget.files);
          event.currentTarget.value = '';
          upload(files, '');
        }} />
        <button type="button" class="icon-button ghost hidden-toggle" aria-label="显示隐藏文件" aria-pressed={showHidden}
          title="显示隐藏文件" onClick={() => setShowHidden((show) => !show)}>
          {showHidden ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
        </button>
        <button type="button" class="icon-button ghost" aria-disabled={busy} aria-label="上传文件到根目录" title="上传文件到根目录"
          onClick={() => { if (!job.current) input.current.click(); }}><Upload aria-hidden="true" /></button>
      </div>
    </header>
    <p class="visually-hidden" role="status">{pending ? `正在打开 ${pending}…` : ''}</p>
    <p class="visually-hidden" role="status">{searchStatus}</p>
    <div class="explorer-scroll" hidden={searching}>
      <Directory path="" depth={0} tree={tree} />
      <div class="explorer-root-space" data-drop-dir="" aria-hidden="true" />
    </div>
    {searching && <div class="explorer-scroll explorer-matches" ref={matchArea} aria-busy={!current}>
      {!current ? <p class="tree-note search-progress" aria-hidden="true">正在查找…</p>
        : current.error ? <p class="tree-note error" role="alert">{current.error}</p>
        : <>
          {(current.limited || !matches.length) && <p class="tree-note" aria-hidden="true">{searchStatus}</p>}
          {!!matches.length && <MatchBranches branches={branches} tree={tree} />}
        </>}
      <div class="explorer-root-space" data-drop-dir="" aria-hidden="true" />
    </div>}
    {drop && <p class="explorer-drop notice" aria-hidden="true">
      {drop.directory === undefined ? (searching ? '拖到列表空白处或「文件树」标题' : '拖到目录行或「文件树」标题') : <>
        {drop.mode === 'upload' ? '松开上传到' : '松开移动到'} <FileName name={drop.directory || '/'} />
      </>}
    </p>}
    {message && <div class="explorer-transfer notice">
      {message.text && <p role="status">{message.text}</p>}
      {message.error && <p class="error" role="alert">{message.error}</p>}
    </div>}
  </aside>;
}
