import { render } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Eye, EyeOff, FolderOpen, SquareCode, Terminal, X } from 'lucide-preact';
import { fileURL, request } from './api.js';
import { EditorPane } from './editor.jsx';
import { Explorer } from './explorer.jsx';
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
  const left = tab.offsetLeft - strip.scrollLeft;
  const right = left + tab.offsetWidth;
  if (left < 0) strip.scrollLeft += left;
  else if (right > strip.clientWidth) strip.scrollLeft += right - strip.clientWidth;
  return tab.querySelector('.tab-name');
}

function Workspace({ authenticated, api, checkSession }) {
  const [files, setFiles] = useState([]);
  const [active, setActive] = useState(null);
  const [dirty, setDirty] = useState(() => new Set());
  const [saving, setSaving] = useState(() => new Set());
  const [pending, setPending] = useState(null);
  const [fileError, setFileError] = useState('');
  const [mobilePane, setMobilePane] = useState('terminal');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [terminal, setTerminal] = useState(true);
  const [isNarrow, setIsNarrow] = useState(() => matchMedia(narrowWorkspace).matches);
  const [saveSlot, setSaveSlot] = useState(null);
  const loading = useRef(null);
  const tabs = useRef(null);
  const fileToggle = useRef(null);
  const drawerClose = useRef(null);
  const nameCounts = new Map();
  for (const { path } of files) {
    const name = path.split('/').at(-1);
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }
  const reportDirty = useCallback((path, changed) => updateSet(setDirty, path, changed), []);
  const reportSaving = useCallback((path, changed) => updateSet(setSaving, path, changed), []);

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
          drawerClose.current.parentElement.querySelector('.file-row:not(:disabled)')?.focus({ preventScroll: true });
        }
        setDrawerOpen(false);
      }
    };
    narrow.addEventListener('change', onResize);
    drawerClose.current?.focus({ preventScroll: true });
    return () => narrow.removeEventListener('change', onResize);
  }, [drawerOpen]);
  useEffect(() => () => loading.current?.abort(), []);
  useLayoutEffect(() => { revealActiveTab(tabs.current); }, [active]);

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
      const tab = !cancel && revealActiveTab(tabs.current);
      (tab || fileToggle.current).focus({ preventScroll: true });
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
    setMobilePane('editor');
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
      setMobilePane('editor');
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
    if (saving.has(path)) return;
    if (dirty.has(path) && !window.confirm(`关闭 ${path} 并丢弃未保存的修改？`)) return;
    const index = files.findIndex((file) => file.path === path);
    const rest = files.filter((file) => file.path !== path);
    setFiles(rest);
    reportDirty(path, false);
    if (active === path) setActive(rest[Math.min(index, rest.length - 1)]?.path ?? null);
    requestAnimationFrame(() => {
      (tabs.current?.querySelector('[aria-current]') || tabs.current)?.focus({ preventScroll: true });
    });
  }

  useEffect(() => {
    const media = matchMedia(narrowWorkspace);
    const update = () => setIsNarrow(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const pane = terminal ? mobilePane : 'editor';
  const terminalVisible = terminal && (!isNarrow || pane === 'terminal');
  const terminalLabel = terminalVisible ? '关闭终端' : terminal ? '返回终端' : '打开终端';
  const TerminalIcon = terminalVisible ? X : Terminal;

  function toggleTerminal() {
    if (terminalVisible) {
      setTerminal(false);
      setMobilePane('editor');
    } else {
      setTerminal(true);
      setMobilePane('terminal');
    }
  }
  return <div class="workspace" hidden={!authenticated} data-mobile-pane={pane}>
    <div class="workbench-strip" inert={drawerOpen}>
      <button type="button" class="pane-switch icon-button raised" ref={fileToggle} aria-label="显示文件" title="显示文件"
        aria-haspopup="dialog" aria-expanded={drawerOpen} aria-controls="file-explorer" onClick={() => {
          setFileError('');
          setDrawerOpen(true);
        }}><FolderOpen aria-hidden="true" /></button>
      <div class="file-tabs" ref={tabs} tabIndex={-1} role="group" aria-label="打开的文件">
        {files.map(({ path }) => {
          const name = path.split('/').at(-1);
          const parent = path.slice(0, path.lastIndexOf('/') + 1) || '/';
          return <div class="file-tab" key={path} data-current={active === path ? '' : undefined}>
            <button type="button" class="tab-name ghost" aria-current={active === path ? 'true' : undefined} title={path}
              onClick={() => selectFile(path)}>
              {dirty.has(path) && <><span class="tab-dirty" aria-hidden="true" /><span class="visually-hidden">未保存：</span></>}
              <span>{name}{nameCounts.get(name) > 1 && ` · ${parent}`}</span>
            </button>
            <button type="button" class="tab-close icon-button ghost" disabled={saving.has(path)} aria-label={`关闭 ${path}`}
              title="关闭文件" onClick={() => closeFile(path)}><X aria-hidden="true" /></button>
          </div>;
        })}
      </div>
      <div class="save-slot" ref={setSaveSlot} />
    </div>
    {drawerOpen && <div class="drawer-backdrop" aria-hidden="true" onClick={() => closeDrawer()} />}
    <aside id="file-explorer" class="explorer" data-open={drawerOpen ? '' : undefined} aria-label="文件浏览器"
      role={drawerOpen ? 'dialog' : undefined} aria-modal={drawerOpen ? 'true' : undefined} onKeyDown={onDrawerKey}>
      {drawerOpen && <button type="button" class="drawer-close raised icon-button" ref={drawerClose} aria-label="关闭文件侧栏"
        onClick={() => closeDrawer()}><X aria-hidden="true" /></button>}
      <Explorer api={api} authenticated={authenticated} openFile={openFile} active={active} pending={pending} fileError={fileError} />
    </aside>
    <main class="workbench" inert={drawerOpen}>
      <div class="editor-area">
        {!files.length && <div class="editor-empty">选择一个文件</div>}
        {files.map((file) => <EditorPane key={file.path} file={file} active={active === file.path} api={api}
          onDirty={reportDirty} onSaving={reportSaving} saveSlot={saveSlot} pane={pane} showEditor={() => setMobilePane('editor')} />)}
      </div>
      {authenticated && terminal && <TerminalPane onDisconnect={checkSession} />}
    </main>
    <button type="button" class="terminal-toggle icon-button raised" inert={drawerOpen} data-visible={terminalVisible ? '' : undefined}
      aria-label={terminalLabel} title={terminalLabel} onClick={toggleTerminal}><TerminalIcon aria-hidden="true" /></button>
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
