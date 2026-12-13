import { render } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ChevronDown, Eye, EyeOff, FolderOpen, RotateCw, SquareCode, Terminal, X } from 'lucide-preact';
import { ApiError, fileURL, request } from './api.js';
import { EditorPane, SaveButton } from './editor.jsx';
import { Explorer, openBeforeMoving } from './explorer.jsx';
import { FileName } from './file-name.jsx';
import { revealHorizontalItem, watchHorizontalEdges } from './horizontal-scroll.js';
import { mediaKind, MediaPane } from './media.jsx';
import { readOpenTabs, rememberOpenTabs } from './open-tabs.js';
import { Splitter } from './splitter.jsx';
import { TerminalPane } from './terminal.jsx';
import './style.css';

function Login({ expired, onLogin }) {
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const password = new FormData(form).get('password');
    setBusy(true);
    setError('');
    try {
      await request('/api/login', { method: 'POST', body: { password } });
      form.reset();
      onLogin();
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  const PasswordIcon = visible ? EyeOff : Eye;
  return <main class="login-page">
    <form class="login" data-material="raised" method="post" action="/api/login" onSubmit={submit}>
      <h1 class="brand"><SquareCode aria-hidden="true" /> Web IDE</h1>
      {expired && <p role="status">会话已失效。请重新登录；打开的文件和草稿仍保留在此页。</p>}
      <label for="password">访问密码</label>
      <div class="password-row">
        <input id="password" name="password" type={visible ? 'text' : 'password'} autoComplete="current-password"
          autocapitalize="off" autocorrect="off" spellcheck="false" enterKeyHint="go" required />
        <button type="button" class="icon-button" aria-label={visible ? '隐藏密码' : '显示密码'}
          title={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(!visible)}>
          <PasswordIcon aria-hidden="true" />
        </button>
      </div>
      <button type="submit" class="primary" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
      {error && <p class="error" role="alert">{error}</p>}
    </form>
  </main>;
}

const narrowWorkspace = '(max-width: 48rem)';

function useKeyboardViewport() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const mobile = matchMedia(`(pointer: coarse), ${narrowWorkspace}`);
    const root = document.documentElement;
    function clear() {
      root.style.removeProperty('--keyboard-height');
      root.style.removeProperty('--keyboard-top');
      root.removeAttribute('data-short-keyboard');
    }
    function update() {
      // A phone in landscape can use the desktop layout but still has a soft keyboard.
      if (mobile.matches && Math.abs(viewport.scale - 1) < 0.01 && root.clientHeight - viewport.height > 100) {
        root.style.setProperty('--keyboard-height', `${viewport.height}px`);
        root.style.setProperty('--keyboard-top', `${Math.max(0, viewport.offsetTop)}px`);
        root.toggleAttribute('data-short-keyboard', viewport.height < 180);
      } else clear();
    }
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      clear();
    };
  }, []);
}

function updateSet(setter, path, present) {
  setter((old) => {
    if (old.has(path) === present) return old;
    const next = new Set(old);
    if (present) next.add(path);
    else next.delete(path);
    return next;
  });
}

function revealTab(strip, tab) {
  revealHorizontalItem(strip, tab, 32);
}

function revealActiveTab(strip) {
  revealTab(strip, strip.querySelector('[data-current]'));
}

function TabRow({ path, name, parent, active, dirty, saving, select, close, inList }) {
  const suffix = parent ? ` · ${parent}` : '';
  const label = `${name}${suffix}`;
  return <div class={inList ? 'open-file-row' : 'file-tab'} data-current={active ? '' : undefined}>
    <button type="button" class="tab-name ghost" aria-current={active ? 'true' : undefined}
      aria-label={dirty ? `未保存：${label}` : label} title={path} onClick={select}>
      {dirty && <span class="tab-dirty" aria-hidden="true" />}
      <span class="tab-label"><FileName name={name} />{suffix && <span class="tab-parent"><FileName name={suffix} /></span>}</span>
    </button>
    <button type="button" class="tab-close icon-button ghost" disabled={saving} aria-label={`关闭 ${path}`} title="关闭文件" onClick={close}>
      <X aria-hidden="true" />
    </button>
  </div>;
}

const nativePopover = 'showPopover' in HTMLElement.prototype;

async function readFileDetails(api, path, signal) {
  const media = mediaKind(path);
  if (!media) return { ...await api(fileURL('read', path), { signal }), path };
  await api(fileURL('media', path), { method: 'HEAD', signal });
  return { media, path };
}

function Workspace({ authenticated, api, checkSession }) {
  const [files, setFiles] = useState([]);
  const [active, setActive] = useState(null);
  const [snapshot] = useState(readOpenTabs);
  const [restored, setRestored] = useState(() => !snapshot.paths.length);
  const [reveal, setReveal] = useState(null);
  const [dirty, setDirty] = useState(() => new Set());
  const [saving, setSaving] = useState(() => new Set());
  const [pending, setPending] = useState(null);
  const [terminalExpanded, setTerminalExpanded] = useState(true);
  const [terminalOnly, setTerminalOnly] = useState(false);
  const [connection, setConnection] = useState('connecting');
  const [attempt, setAttempt] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() => matchMedia(narrowWorkspace).matches);
  const [saveSlot, setSaveSlot] = useState(null);
  const [treeWidth, setTreeWidth] = useState(21);
  const [editorHeight, setEditorHeight] = useState(58);
  const [workHeight, setWorkHeight] = useState(0);
  const [fallbackList, setFallbackList] = useState(false);
  const loading = useRef(null);
  const restoreClosed = useRef(new Set());
  const restoreRetry = useRef(new Set());
  const choseFile = useRef(false);
  const lastRestorable = useRef(snapshot.active);
  const moving = useRef(null);
  const tabs = useRef(null);
  const filesList = useRef(null);
  const listToggle = useRef(null);
  const fileToggle = useRef(null);
  const drawerClose = useRef(null);
  const workbench = useRef(null);
  const editorArea = useRef(null);
  const terminalToggle = useRef(null);
  const focusAfterLayout = useRef(null);
  const nameCounts = new Map();
  for (const { path } of files) {
    const name = path.split('/').at(-1);
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }
  const reportDirty = useCallback((path, changed) => updateSet(setDirty, path, changed), []);
  const reportSaving = useCallback((path, changed) => updateSet(setSaving, path, changed), []);
  const focusTerminalToggle = useCallback(() => {
    if (!terminalToggle.current?.getClientRects().length) {
      focusAfterLayout.current = 'toggle';
      setTerminalOnly(false);
    } else terminalToggle.current.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!authenticated || connection === 'closed') {
      if (!authenticated) focusAfterLayout.current = null;
      if (terminalOnly) {
        if (authenticated && workbench.current.contains(document.activeElement)) focusAfterLayout.current = 'toggle';
        setTerminalOnly(false);
        return;
      }
    }
    const target = focusAfterLayout.current;
    focusAfterLayout.current = null;
    if (target === 'toggle') focusTerminalToggle();
    if (target === 'editor') {
      const area = editorArea.current;
      (area.querySelector('.editor-pane:not([hidden]) .cm-content') || area).focus({ preventScroll: true });
    }
  }, [authenticated, connection, terminalOnly, terminalExpanded, focusTerminalToggle]);

  useEffect(() => {
    if (!dirty.size && !saving.size) return;
    function warn(event) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty.size, saving.size]);

  useEffect(() => {
    if (!authenticated) setDrawerOpen(false);
  }, [authenticated]);
  useLayoutEffect(() => {
    if (drawerOpen && active) setReveal({ path: active });
  }, [drawerOpen, active]);
  useLayoutEffect(() => {
    if (!drawerOpen) return;
    const narrow = matchMedia(narrowWorkspace);
    const onResize = () => {
      if (!narrow.matches) {
        if (document.activeElement === drawerClose.current) {
          drawerClose.current.closest('.explorer')?.querySelector('input[type="search"]')?.focus({ preventScroll: true });
        }
        setDrawerOpen(false);
      }
    };
    narrow.addEventListener('change', onResize);
    drawerClose.current?.focus({ preventScroll: true });
    return () => narrow.removeEventListener('change', onResize);
  }, [drawerOpen]);
  useEffect(() => () => loading.current?.controller.abort(), []);

  useEffect(() => {
    if (restored || !authenticated) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function restore() {
      const recovered = [];
      const retry = new Set();
      for (const path of snapshot.paths) {
        if (restoreClosed.current.has(path)) continue;
        try {
          recovered.push(await readFileDetails(api, path, signal));
        } catch (error) {
          if (signal.aborted || error.status === 401) return;
          if (!error.status || error.status === 408 || error.status === 429 || error.status >= 500) retry.add(path);
        }
        if (signal.aborted) return;
      }
      // A pending restore must not replace editors the user has already opened or resurrect a closed one.
      const foregroundPath = loading.current?.path;
      if (foregroundPath && snapshot.paths.includes(foregroundPath)) retry.add(foregroundPath);
      const available = recovered.filter(({ path }) => path !== foregroundPath && !restoreClosed.current.has(path));
      restoreRetry.current = retry;
      setFiles((current) => {
        const byPath = new Map(current.map((file) => [file.path, file]));
        const paths = new Set([...available.map((file) => file.path), ...byPath.keys()]);
        for (const file of available) if (!byPath.has(file.path)) byPath.set(file.path, file);
        return [...paths].map((path) => byPath.get(path));
      });
      if (!choseFile.current) {
        setActive(available.find(({ path }) => path === snapshot.active)?.path ?? available[0]?.path ?? null);
      }
      setRestored(true);
    }
    restore();
    return () => controller.abort();
  }, [api, authenticated, restored, snapshot]);

  useLayoutEffect(() => {
    if (!authenticated) return;
    const paths = files.filter((file) => !file.openError).map((file) => file.path);
    if (paths.includes(active)) lastRestorable.current = active;
    if (restored) {
      const retry = [...restoreRetry.current].filter((path) => !restoreClosed.current.has(path) && !files.some((file) => file.path === path));
      rememberOpenTabs([...paths, ...retry], lastRestorable.current);
    } else if (choseFile.current) {
      const unresolved = snapshot.paths.filter((path) => !restoreClosed.current.has(path));
      rememberOpenTabs([...unresolved, ...paths], lastRestorable.current);
    }
  }, [authenticated, restored, files, active, snapshot]);

  const finishReveal = useCallback((request) => {
    setReveal((current) => current === request ? null : current);
  }, []);

  useLayoutEffect(() => {
    const node = workbench.current;
    const measure = () => setWorkHeight(node.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const strip = tabs.current;
    function wheel(event) {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) > 0 || !event.deltaY) return;
      const start = strip.scrollLeft;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
      strip.scrollLeft += event.deltaY * unit;
      if (strip.scrollLeft !== start) event.preventDefault();
    }
    const unwatch = watchHorizontalEdges(strip, () => revealActiveTab(strip));
    strip.addEventListener('wheel', wheel, { passive: false });
    return () => {
      unwatch();
      strip.removeEventListener('wheel', wheel);
    };
  }, [files.length, isNarrow]);
  useLayoutEffect(() => { if (!isNarrow) revealActiveTab(tabs.current); }, [active, isNarrow]);

  function hideFilesList(returnFocus = false) {
    if (nativePopover) {
      if (filesList.current?.matches(':popover-open')) filesList.current.hidePopover();
    } else setFallbackList(false);
    if (returnFocus) listToggle.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!authenticated || drawerOpen) hideFilesList();
  }, [authenticated, drawerOpen]);

  useLayoutEffect(() => {
    if (!authenticated || drawerOpen) return;
    function terminalShortcut(event) {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229 ||
          (event.code !== 'Backquote' && (event.code || !['`', '~'].includes(event.key)))) return;
      // Capture before xterm and CodeMirror handle the same key.
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      hideFilesList();
      if (connection === 'closed') {
        focusTerminalToggle();
        return;
      }
      if (!event.shiftKey && (terminalOnly || (terminalExpanded && event.target.closest?.('.terminal-panel')))) {
        focusAfterLayout.current = 'editor';
        setTerminalOnly(false);
        setTerminalExpanded(false);
      } else {
        if (event.shiftKey) setTerminalOnly(!terminalOnly);
        else setTerminalExpanded(true);
        workbench.current.querySelector('.terminal-host .xterm-helper-textarea')?.focus({ preventScroll: true });
      }
    }
    document.addEventListener('keydown', terminalShortcut, true);
    return () => document.removeEventListener('keydown', terminalShortcut, true);
  });

  useEffect(() => {
    if (!fallbackList) return;
    function outside(event) {
      if (!filesList.current?.contains(event.target) && !listToggle.current?.contains(event.target)) hideFilesList();
    }
    function escape(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        hideFilesList(true);
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [fallbackList]);

  function cancelRead() {
    loading.current?.controller.abort();
    loading.current = null;
    setPending(null);
  }

  function closeDrawer(cancel = true) {
    // A file read can finish after the viewport switches to the desktop sidebar.
    if (fileToggle.current?.getAttribute('aria-expanded') !== 'true') return;
    if (cancel) cancelRead();
    setReveal(null);
    setDrawerOpen(false);
    requestAnimationFrame(() => {
      if (!fileToggle.current?.getClientRects().length) return;
      (cancel ? fileToggle.current : listToggle.current)?.focus({ preventScroll: true });
    });
  }

  function onDrawerKey(event) {
    if (!drawerOpen || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDrawer();
    } else if (event.key === 'Tab') {
      const controls = [...event.currentTarget.querySelectorAll('button:not(:disabled), input[type="search"]')]
        .filter((element) => element.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      const from = event.shiftKey ? first : last;
      if (document.activeElement === from) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  }

  function selectFile(path, fromTab = false) {
    cancelRead();
    choseFile.current = true;
    setActive(path);
    closeDrawer(false);
    setReveal(fromTab ? { path } : null);
  }

  function canMove(path) {
    return (restored || !snapshot.paths.includes(path)) && path !== pending && !files.some((file) => file.path === path);
  }

  async function moveFile(path, directory, signal) {
    if (!canMove(path)) throw new ApiError(409, openBeforeMoving);
    moving.current = path;
    try {
      await api('/api/fs/move', { method: 'POST', body: { path, directory }, signal });
    } finally {
      moving.current = null;
    }
  }

  function showOpenedFile(file) {
    const { path } = file;
    choseFile.current = true;
    restoreRetry.current.delete(path);
    setFiles((old) => {
      const previous = old.find((entry) => entry.path === path);
      if (!previous) return [...old, file];
      return previous.openError ? old.map((entry) => entry === previous ? file : entry) : old;
    });
    setActive(path);
    setReveal(null);
    closeDrawer(false);
  }

  async function openFile(path) {
    if (files.some((file) => file.path === path && !file.openError)) {
      selectFile(path);
      return;
    }
    if (pending === path) return;
    if (moving.current === path) {
      cancelRead();
      showOpenedFile({ path, openError: '此文件正在移动。' });
      return;
    }
    loading.current?.controller.abort();
    const controller = new AbortController();
    const request = { path, controller };
    loading.current = request;
    setPending(path);
    try {
      const file = await readFileDetails(api, path, controller.signal);
      if (!controller.signal.aborted) showOpenedFile(file);
    } catch (error) {
      if (!controller.signal.aborted && error.status !== 401) {
        const message = error.status === 413 && error.message === 'text exceeds the 5 MiB limit'
          ? '文件超过 5 MiB，无法在编辑器中打开。' : error.message;
        showOpenedFile({ path, openError: message });
      }
    } finally {
      if (loading.current === request) {
        loading.current = null;
        setPending(null);
      }
    }
  }

  function closeFile(path) {
    if (saving.has(path)) return false;
    if (dirty.has(path) && !window.confirm(`关闭 ${path} 并丢弃未保存的修改？`)) return false;
    if (pending === path) cancelRead();
    const index = files.findIndex((file) => file.path === path);
    const rest = files.filter((file) => file.path !== path);
    if (!restored) restoreClosed.current.add(path);
    restoreRetry.current.delete(path);
    if (reveal?.path === path) setReveal(null);
    setFiles(rest);
    reportDirty(path, false);
    if (active === path) setActive(rest[Math.min(index, rest.length - 1)]?.path ?? null);
    return true;
  }

  function renderTabs(inList) {
    return files.map(({ path }, index) => {
      const name = path.split('/').at(-1);
      const parent = path.slice(0, path.lastIndexOf('/') + 1) || '/';
      return <TabRow key={path} path={path} name={name} parent={nameCounts.get(name) > 1 ? parent : undefined}
        active={active === path} dirty={dirty.has(path)} saving={saving.has(path)} inList={inList}
        select={() => {
          selectFile(path, true);
          if (inList) hideFilesList(true);
        }} close={() => {
          if (!closeFile(path)) return;
          requestAnimationFrame(() => {
            const group = inList ? filesList.current : tabs.current;
            if (!group?.getClientRects().length || document.activeElement !== document.body) return;
            const names = group.querySelectorAll('.tab-name');
            const target = names[Math.min(index, names.length - 1)] || (inList ? group.querySelector('.open-files-title') : group);
            target?.focus();
          });
        }} />;
    });
  }

  useEffect(() => {
    const media = matchMedia(narrowWorkspace);
    const update = () => {
      if (media.matches && tabs.current?.contains(document.activeElement)) {
        requestAnimationFrame(() => listToggle.current?.focus({ preventScroll: true }));
      }
      setIsNarrow(media.matches);
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const terminalClosed = connection === 'closed';
  const TerminalIcon = terminalClosed ? RotateCw : terminalExpanded ? ChevronDown : Terminal;
  const terminalAction = terminalClosed ? '新建终端' : terminalExpanded ? '收起终端' : '展开终端';
  const activeFile = files.find((file) => file.path === active);
  // Leave space for controls and output even when a soft keyboard shrinks the workbench.
  const terminalMinimum = Math.min(isNarrow ? 160 : 128, workHeight * .6);
  const maxEditor = workHeight ? Math.min(72, Math.floor(100 * (workHeight - terminalMinimum) / workHeight)) : 72;
  const visibleEditor = Math.min(editorHeight, maxEditor);
  const saveControl = <div key="save" class="save-slot" ref={setSaveSlot}>
    {(!activeFile || activeFile.media || activeFile.openError) && <SaveButton disabled />}
  </div>;

  return <div class="workspace" hidden={!authenticated} data-terminal-only={terminalOnly ? '' : undefined}
    style={{ '--tree-width': `${treeWidth}%`, '--editor-height': `${visibleEditor}%` }}>
    <div class="workbench-strip" inert={drawerOpen}>
      <button type="button" class="pane-switch icon-button raised" ref={fileToggle} aria-label="显示文件" title="显示文件"
        aria-haspopup="dialog" aria-expanded={drawerOpen} aria-controls="file-explorer" onClick={() => setDrawerOpen(true)}><FolderOpen aria-hidden="true" /></button>
      <div class="tab-strip">
        <div class="file-tabs" ref={tabs} tabIndex={-1} role="group" aria-label="文件标签" onFocusIn={(event) => {
          if (event.target.matches(':focus-visible')) revealTab(tabs.current, event.target.closest('.file-tab'));
        }}>{!isNarrow && renderTabs(false)}</div>
      </div>
      <div class="mobile-file-name" title={active ?? undefined}>{active && <FileName name={active.split('/').at(-1)} />}</div>
      {isNarrow && saveControl}
      <button type="button" class="open-files-toggle icon-button" ref={listToggle} aria-label="打开的文件" title="打开的文件"
        popovertarget={nativePopover ? 'open-files' : undefined} aria-controls="open-files"
        aria-expanded={nativePopover ? undefined : fallbackList}
        onClick={nativePopover ? undefined : () => setFallbackList((open) => !open)}><ChevronDown aria-hidden="true" /></button>
      <section id="open-files" ref={filesList} class="open-files" aria-labelledby="open-files-title"
        popover={nativePopover ? 'auto' : undefined} hidden={!nativePopover && !fallbackList}>
        <h2 id="open-files-title" class="open-files-title" tabIndex={-1}>打开的文件</h2>
        {files.length ? renderTabs(true) : <p class="notice">没有打开的文件</p>}
      </section>
      {!isNarrow && saveControl}
    </div>
    {drawerOpen && <div class="drawer-backdrop" aria-hidden="true" onClick={() => closeDrawer()} />}
    <Explorer api={api} authenticated={authenticated} openFile={openFile} active={active} pending={pending} obscured={terminalOnly}
      reveal={authenticated && !terminalOnly && (!isNarrow || drawerOpen) ? reveal : null} finishReveal={finishReveal}
      moveFile={moveFile} canMove={canMove} narrow={isNarrow} drawerOpen={drawerOpen} drawerClose={drawerClose}
      closeDrawer={closeDrawer} onDrawerKey={onDrawerKey} />
    {!isNarrow && <Splitter vertical label="文件栏宽度" controls="file-explorer" value={treeWidth} min={15} max={44} onResize={setTreeWidth} />}
    <main class="workbench" ref={workbench} inert={drawerOpen} data-expanded={terminalExpanded ? '' : undefined}>
      <div class="editor-area" id="editor-area" ref={editorArea} tabIndex={-1} role="region" aria-label="编辑与预览" hidden={terminalOnly}>
        {!files.length && <div class="editor-empty" role="status">{restored ? '选择一个文件' : '正在恢复文件标签…'}</div>}
        {files.map((file) => file.media || file.openError ? <MediaPane key={file.path} file={file} active={authenticated && active === file.path} />
          : <EditorPane key={file.path} file={file} active={active === file.path} api={api}
            onDirty={reportDirty} onSaving={reportSaving} saveSlot={saveSlot} />)}
      </div>
      <div class="terminal-toggle-slot" hidden={terminalOnly}>
        <button type="button" class="terminal-toggle icon-button" ref={terminalToggle}
          aria-label={terminalAction} title={`${terminalAction} · Ctrl+反引号聚焦/收起 · Ctrl+Shift+反引号铺满/还原`}
          aria-expanded={terminalClosed ? undefined : terminalExpanded} aria-controls="terminal-panel" onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            if (terminalClosed) {
              setConnection('connecting');
              setAttempt((previous) => previous + 1);
            } else setTerminalExpanded((open) => !open);
          }}>
          <span class="terminal-toggle-hit" aria-hidden="true"><TerminalIcon /></span>
        </button>
      </div>
      {terminalExpanded && !terminalOnly && <Splitter label="编辑区高度" controls="editor-area" value={visibleEditor} min={25} max={maxEditor} onResize={setEditorHeight} />}
      {authenticated && <TerminalPane compact={!terminalExpanded && !terminalOnly} narrow={isNarrow} connection={connection} attempt={attempt}
        setConnection={setConnection} onDisconnect={checkSession} onLeaveInput={focusTerminalToggle} />}
    </main>
  </div>;
}

function App() {
  const [session, setSession] = useState('checking');
  const [error, setError] = useState('');
  const [keepWorkspace, setKeepWorkspace] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const authGeneration = useRef(0);
  useKeyboardViewport();

  useEffect(() => {
    const controller = new AbortController();
    request('/api/session', { signal: controller.signal }).then(({ authenticated }) => {
      if (controller.signal.aborted) return;
      setKeepWorkspace(authenticated);
      setSession(authenticated ? 'active' : 'login');
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setError(error.message);
      setSession('error');
    });
    return () => controller.abort();
  }, [attempt]);

  const api = useCallback(async (path, options) => {
    const generation = authGeneration.current;
    try {
      return await request(path, options);
    } catch (error) {
      if (error.status === 401 && generation === authGeneration.current && !options?.signal?.aborted) setSession('login');
      throw error;
    }
  }, []);

  const checkSession = useCallback(async () => {
    const generation = authGeneration.current;
    try {
      const { authenticated } = await request('/api/session');
      if (!authenticated && generation === authGeneration.current) setSession('login');
    } catch {
      // A network interruption alone does not invalidate the login.
    }
  }, []);

  function login() {
    authGeneration.current++;
    setKeepWorkspace(true);
    setSession('active');
  }

  return <>
    {session === 'checking' && <p class="notice" role="status">正在检查登录状态…</p>}
    {session === 'error' && <main class="login-page">
      <p class="error" role="alert">{error}</p>
      <button type="button" onClick={() => { setSession('checking'); setAttempt((n) => n + 1); }}>重试</button>
    </main>}
    {session === 'login' && <Login expired={keepWorkspace} onLogin={login} />}
    {keepWorkspace && <Workspace authenticated={session === 'active'} api={api} checkSession={checkSession} />}
  </>;
}

render(<App />, document.getElementById('app'));
