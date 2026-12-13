import { render } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ChevronDown, ChevronLeft, ChevronRight, Eye, EyeOff, Files, FolderOpen, Save, SquareCode, Terminal, X } from 'lucide-preact';
import { fileURL, request } from './api.js';
import { EditorPane } from './editor.jsx';
import { Explorer } from './explorer.jsx';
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
    const narrow = matchMedia(narrowWorkspace);
    const root = document.documentElement;
    function update() {
      // A shrinking visual viewport at scale 1 may indicate a soft keyboard.
      // Do not resize the layout to follow pinch zoom.
      if (narrow.matches && Math.abs(viewport.scale - 1) < 0.01 && root.clientHeight - viewport.height > 100) {
        root.style.setProperty('--keyboard-height', `${viewport.height}px`);
      } else {
        root.style.removeProperty('--keyboard-height');
      }
    }
    update();
    viewport.addEventListener('resize', update);
    window.addEventListener('resize', update);
    return () => {
      viewport.removeEventListener('resize', update);
      window.removeEventListener('resize', update);
      root.style.removeProperty('--keyboard-height');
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

function revealActiveTab(strip) {
  const tab = strip?.querySelector('[data-current]');
  if (!tab) return null;
  const gap = 16; // Keep the selected tab clear of the overflow fades.
  const left = tab.offsetLeft - strip.scrollLeft;
  const right = left + tab.offsetWidth;
  if (left < gap) strip.scrollLeft += left - gap;
  else if (right > strip.clientWidth - gap) strip.scrollLeft += right - strip.clientWidth + gap;
  return tab.querySelector('.tab-name');
}

function TabRow({ path, label, active, dirty, saving, select, close, mobile }) {
  return <div class={mobile ? 'open-file-row' : 'file-tab'} data-current={active ? '' : undefined}>
    <button type="button" class="tab-name ghost" aria-current={active ? 'true' : undefined} title={path} onClick={select}>
      {dirty && <><span class="tab-dirty" aria-hidden="true" /><span class="visually-hidden">未保存：</span></>}
      <span>{label}</span>
    </button>
    <button type="button" class="tab-close icon-button ghost" disabled={saving} aria-label={`关闭 ${path}`} title="关闭文件" onClick={close}>
      <X aria-hidden="true" />
    </button>
  </div>;
}

const nativePopover = 'showPopover' in HTMLElement.prototype;

function Workspace({ authenticated, api, checkSession }) {
  const [files, setFiles] = useState([]);
  const [active, setActive] = useState(null);
  const [dirty, setDirty] = useState(() => new Set());
  const [saving, setSaving] = useState(() => new Set());
  const [pending, setPending] = useState(null);
  const [fileError, setFileError] = useState('');
  const [terminalExpanded, setTerminalExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() => matchMedia(narrowWorkspace).matches);
  const [saveSlot, setSaveSlot] = useState(null);
  const [treeWidth, setTreeWidth] = useState(21);
  const [editorHeight, setEditorHeight] = useState(58);
  const [fallbackList, setFallbackList] = useState(false);
  const loading = useRef(null);
  const tabs = useRef(null);
  const filesList = useRef(null);
  const listToggle = useRef(null);
  const fileToggle = useRef(null);
  const drawerClose = useRef(null);
  const editorArea = useRef(null);
  const expandTerminal = useRef(null);
  const collapseTerminal = useRef(null);
  const nameCounts = new Map();
  for (const { path } of files) {
    const name = path.split('/').at(-1);
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }
  const reportDirty = useCallback((path, changed) => updateSet(setDirty, path, changed), []);
  const reportSaving = useCallback((path, changed) => updateSet(setSaving, path, changed), []);
  const focusTerminalToggle = useCallback(() => {
    (expandTerminal.current || collapseTerminal.current)?.focus({ preventScroll: true });
  }, []);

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
    if (!drawerOpen) return;
    const narrow = matchMedia(narrowWorkspace);
    const onResize = () => {
      if (!narrow.matches) {
        if (document.activeElement === drawerClose.current) {
          drawerClose.current.closest('.explorer')?.querySelector('.file-row:not(:disabled)')?.focus({ preventScroll: true });
        }
        setDrawerOpen(false);
      }
    };
    narrow.addEventListener('change', onResize);
    drawerClose.current?.focus({ preventScroll: true });
    return () => narrow.removeEventListener('change', onResize);
  }, [drawerOpen]);
  useEffect(() => () => loading.current?.abort(), []);
  useLayoutEffect(() => {
    const strip = tabs.current;
    const frame = strip.parentElement;
    function update() {
      // Compare content to the full strip, not the narrower strip with arrow gutters.
      frame.toggleAttribute('data-overflow', frame.clientWidth > 0 && strip.scrollWidth > frame.clientWidth + 1);
      const left = strip.scrollLeft > 1;
      const right = strip.clientWidth > 0 && strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1;
      const focused = document.activeElement;
      if ((!left && focused?.matches('.tabs-back')) || (!right && focused?.matches('.tabs-forward'))) {
        strip.focus({ preventScroll: true });
      }
      frame.toggleAttribute('data-more-left', left);
      frame.toggleAttribute('data-more-right', right);
    }
    function wheel(event) {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) > 0 || !event.deltaY) return;
      const start = strip.scrollLeft;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
      strip.scrollLeft += event.deltaY * unit;
      if (strip.scrollLeft !== start) event.preventDefault();
    }
    update();
    const observer = new ResizeObserver(() => {
      if (strip.clientWidth) revealActiveTab(strip);
      update();
    });
    observer.observe(strip);
    strip.addEventListener('scroll', update, { passive: true });
    strip.addEventListener('wheel', wheel, { passive: false });
    return () => {
      observer.disconnect();
      strip.removeEventListener('scroll', update);
      strip.removeEventListener('wheel', wheel);
    };
  }, [files.length]);
  useLayoutEffect(() => { if (!isNarrow) revealActiveTab(tabs.current); }, [active, isNarrow]);

  function hideFilesList(returnFocus = false) {
    if (nativePopover) {
      if (filesList.current?.matches(':popover-open')) filesList.current.hidePopover();
    } else setFallbackList(false);
    if (returnFocus) listToggle.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!authenticated || !isNarrow || drawerOpen) hideFilesList();
  }, [authenticated, isNarrow, drawerOpen]);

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
    loading.current?.abort();
    loading.current = null;
    setPending(null);
  }

  function closeDrawer(cancel = true) {
    // A file read can finish after the viewport switches to the desktop sidebar.
    if (fileToggle.current?.getAttribute('aria-expanded') !== 'true') return;
    if (cancel) cancelRead();
    setDrawerOpen(false);
    requestAnimationFrame(() => {
      if (!fileToggle.current?.getClientRects().length) return;
      (cancel ? fileToggle.current : listToggle.current)?.focus({ preventScroll: true });
    });
  }

  function onDrawerKey(event) {
    if (!drawerOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDrawer();
    } else if (event.key === 'Tab') {
      const buttons = event.currentTarget.querySelectorAll('button:not(:disabled)');
      const first = buttons[0], last = buttons[buttons.length - 1];
      const from = event.shiftKey ? first : last;
      if (document.activeElement === from) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  }

  function selectFile(path) {
    cancelRead();
    setFileError('');
    setActive(path);
    showEditor();
    closeDrawer(false);
  }

  async function openFile(path) {
    if (files.some((file) => file.path === path)) {
      selectFile(path);
      return;
    }
    if (pending === path) return;
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    setFileError('');
    setPending(path);
    try {
      const file = await api(fileURL('read', path), { signal: controller.signal });
      if (controller.signal.aborted) return;
      setFiles((old) => [...old, { ...file, path }]);
      setActive(path);
      showEditor();
      closeDrawer(false);
    } catch (error) {
      if (!controller.signal.aborted) setFileError(error.message);
    } finally {
      if (loading.current === controller) {
        loading.current = null;
        setPending(null);
      }
    }
  }

  function closeFile(path) {
    if (saving.has(path)) return false;
    if (dirty.has(path) && !window.confirm(`关闭 ${path} 并丢弃未保存的修改？`)) return false;
    const index = files.findIndex((file) => file.path === path);
    const rest = files.filter((file) => file.path !== path);
    setFiles(rest);
    reportDirty(path, false);
    if (active === path) setActive(rest[Math.min(index, rest.length - 1)]?.path ?? null);
    return true;
  }

  function renderTabs(mobile) {
    return files.map(({ path }) => {
      const name = path.split('/').at(-1);
      const parent = path.slice(0, path.lastIndexOf('/') + 1) || '/';
      return <TabRow key={path} path={path} label={nameCounts.get(name) > 1 ? `${name} · ${parent}` : name}
        active={active === path} dirty={dirty.has(path)} saving={saving.has(path)} mobile={mobile}
        select={() => {
          selectFile(path);
          if (mobile) hideFilesList(true);
        }} close={() => {
          if (!closeFile(path)) return;
          requestAnimationFrame(() => {
            const group = mobile ? filesList.current : tabs.current;
            const target = mobile ? group?.querySelector('[aria-current]') || group?.querySelector('.open-files-title') : revealActiveTab(group) || group;
            target?.focus({ preventScroll: true });
          });
        }} />;
    });
  }

  useEffect(() => {
    const media = matchMedia(narrowWorkspace);
    const update = () => {
      const focused = document.activeElement;
      if (media.matches && editorArea.current?.contains(focused)) setTerminalExpanded(false);
      if (!media.matches && (focused === listToggle.current || filesList.current?.contains(focused))) {
        requestAnimationFrame(() => {
          (revealActiveTab(tabs.current) || tabs.current)?.focus({ preventScroll: true });
        });
      } else if (media.matches && tabs.current?.parentElement.contains(focused)) {
        requestAnimationFrame(() => listToggle.current?.focus({ preventScroll: true }));
      }
      setIsNarrow(media.matches);
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const pane = isNarrow && terminalExpanded ? 'terminal' : 'editor';

  function showEditor() {
    if (isNarrow) setTerminalExpanded(false);
  }

  function toggleTerminal(expanded) {
    setTerminalExpanded(expanded);
    const target = expanded ? collapseTerminal : expandTerminal;
    requestAnimationFrame(() => target.current?.focus({ preventScroll: true }));
  }

  function scrollTabs(direction) {
    const strip = tabs.current;
    strip.scrollLeft += direction * Math.max(140, strip.clientWidth * .75);
  }

  return <div class="workspace" hidden={!authenticated}
    style={{ '--tree-width': `${treeWidth}%`, '--editor-height': `${editorHeight}%` }}>
    <div class="workbench-strip" inert={drawerOpen}>
      <button type="button" class="pane-switch icon-button raised" ref={fileToggle} aria-label="显示文件" title="显示文件"
        aria-haspopup="dialog" aria-expanded={drawerOpen} aria-controls="file-explorer" onClick={() => {
          setFileError('');
          setDrawerOpen(true);
        }}><FolderOpen aria-hidden="true" /></button>
      <div class="tab-strip">
        <div id="file-tabs" class="file-tabs" ref={tabs} tabIndex={-1} role="group" aria-label="打开的文件">{!isNarrow && renderTabs(false)}</div>
        <button type="button" class="tabs-edge tabs-back icon-button" aria-label="向左滚动标签" aria-controls="file-tabs"
          onClick={() => scrollTabs(-1)}><ChevronLeft aria-hidden="true" /></button>
        <button type="button" class="tabs-edge tabs-forward icon-button" aria-label="向右滚动标签" aria-controls="file-tabs"
          onClick={() => scrollTabs(1)}><ChevronRight aria-hidden="true" /></button>
      </div>
      <div class="mobile-file-name" title={active ?? undefined}>{active?.split('/').at(-1)}</div>
      <div class="save-slot" ref={setSaveSlot}>
        {isNarrow && !active && <button type="button" class="primary raised" disabled><Save aria-hidden="true" />保存</button>}
      </div>
      <button type="button" class="open-files-toggle raised icon-button" ref={listToggle} aria-label="打开的文件" title="打开的文件"
        popovertarget={nativePopover ? 'open-files' : undefined} aria-controls="open-files"
        aria-expanded={nativePopover ? undefined : fallbackList}
        onClick={nativePopover ? undefined : () => setFallbackList(!fallbackList)}><Files aria-hidden="true" /></button>
      <section id="open-files" ref={filesList} class="open-files" aria-labelledby="open-files-title"
        popover={nativePopover ? 'auto' : undefined} hidden={!nativePopover && !fallbackList}>
        <h2 id="open-files-title" class="open-files-title" tabIndex={-1}>打开的文件</h2>
        {isNarrow && (files.length ? renderTabs(true) : <p class="notice">没有打开的文件</p>)}
      </section>
    </div>
    {drawerOpen && <div class="drawer-backdrop" aria-hidden="true" onClick={() => closeDrawer()} />}
    <aside id="file-explorer" class="explorer" data-open={drawerOpen ? '' : undefined} aria-label="文件浏览器"
      role={drawerOpen ? 'dialog' : undefined} aria-modal={drawerOpen ? 'true' : undefined} onKeyDown={onDrawerKey}>
      <header class="explorer-header">
        <h2>文件</h2>
        {drawerOpen && <button type="button" class="drawer-close raised icon-button" ref={drawerClose} aria-label="关闭文件侧栏"
          onClick={() => closeDrawer()}><X aria-hidden="true" /></button>}
      </header>
      <Explorer api={api} authenticated={authenticated} openFile={openFile} active={active} pending={pending} fileError={fileError} />
    </aside>
    {!isNarrow && <Splitter vertical label="文件栏宽度" controls="file-explorer" value={treeWidth} min={15} max={44} onResize={setTreeWidth} />}
    <main class="workbench" inert={drawerOpen} data-expanded={terminalExpanded ? '' : undefined}>
      <div class="editor-area" id="editor-area" ref={editorArea} hidden={pane === 'terminal'}>
        {!files.length && <div class="editor-empty">选择一个文件</div>}
        {files.map((file) => <EditorPane key={file.path} file={file} active={active === file.path} api={api}
          onDirty={reportDirty} onSaving={reportSaving} saveSlot={saveSlot} pane={pane} showEditor={showEditor} />)}
        {!terminalExpanded && <div class="terminal-notch">
          <button type="button" class="terminal-expand icon-button ghost" ref={expandTerminal} aria-label="展开终端" title="展开终端"
            aria-expanded="false" aria-controls="terminal-panel" onClick={() => toggleTerminal(true)}><Terminal aria-hidden="true" /></button>
        </div>}
      </div>
      {terminalExpanded && !isNarrow && <Splitter label="编辑区高度" controls="editor-area" value={editorHeight} min={25} max={72} onResize={setEditorHeight} />}
      {authenticated && <TerminalPane compact={!terminalExpanded} onDisconnect={checkSession} onLeaveInput={focusTerminalToggle} collapseButton={terminalExpanded &&
        <button type="button" class="terminal-collapse icon-button ghost" ref={collapseTerminal} aria-label="收起终端" title="收起终端"
          aria-expanded="true" aria-controls="terminal-panel" onClick={() => toggleTerminal(false)}><ChevronDown aria-hidden="true" /></button>} />}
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
