import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { revealHorizontalItem, watchHorizontalEdges } from './horizontal-scroll.js';
import { batchTerminalInput, outputBytes, resizeFrame, terminalURL } from './terminal-protocol.js';

// Gruvbox: https://github.com/morhetz/gruvbox/blob/master/colors/gruvbox.vim
const ansiKeys = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
const ansiDark = ['#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984',
  '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2'];
const ansiLight = ['#3c3836', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#7c6f64',
  '#928374', '#9d0006', '#79740e', '#b57614', '#076678', '#8f3f71', '#427b58', '#282828'];

function terminalTheme(host, dark) {
  const style = getComputedStyle(host);
  const background = style.backgroundColor;
  const foreground = style.color;
  return {
    background, foreground, cursor: foreground, cursorAccent: background,
    selectionBackground: style.getPropertyValue('--selection').trim(),
    selectionForeground: foreground,
    scrollbarSliderBackground: style.getPropertyValue('--scroll-thumb').trim(),
    scrollbarSliderHoverBackground: style.getPropertyValue('--scroll-hover').trim(),
    scrollbarSliderActiveBackground: style.getPropertyValue('--scroll-active').trim(),
    ...Object.fromEntries((dark ? ansiDark : ansiLight).map((color, i) => [ansiKeys[i], color])),
  };
}

const arrows = { '←': 'D', '↑': 'A', '↓': 'B', '→': 'C' };
const keyLabels = { '←': '左方向键', '↑': '上方向键', '↓': '下方向键', '→': '右方向键' };

const minFont = 10, maxFont = 22;

export function TerminalPane({ compact, narrow, connection, attempt, setConnection, onDisconnect, onLeaveInput }) {
  const host = useRef(null);
  const keys = useRef(null);
  const term = useRef(null);
  const applyFont = useRef(null);
  const [mobileFont, setMobileFont] = useState(14);
  const fontSize = narrow ? mobileFont : 16;
  const currentFont = useRef(fontSize);
  currentFont.current = fontSize;
  const ctrlLatch = useRef(false);
  const [ctrl, setCtrl] = useState(false);

  function setControl(enabled) {
    ctrlLatch.current = enabled;
    setCtrl(enabled);
  }

  useEffect(() => {
    if (compact && ctrlLatch.current) setControl(false);
  }, [compact]);

  useLayoutEffect(() => {
    if (compact || !narrow) return;
    return watchHorizontalEdges(keys.current);
  }, [compact, connection, narrow]);

  useLayoutEffect(() => { applyFont.current?.(fontSize); }, [fontSize]);

  useEffect(() => {
    setConnection('connecting');
    const hostElement = host.current;
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const terminal = new Terminal({
      disableStdin: true,
      fontSize: currentFont.current,
      fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
      scrollback: 1500,
      minimumContrastRatio: 4.5,
      theme: terminalTheme(hostElement, scheme.matches),
    });
    term.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(hostElement);
    terminal.textarea?.setAttribute('aria-label', '终端输入');
    terminal.textarea?.setAttribute('aria-describedby', 'terminal-keyboard-hint');
    terminal.textarea?.setAttribute('aria-keyshortcuts', 'Control+` Control+Shift+`');
    let escapeAt = -Infinity;
    let unidentifiedKey = false;
    const textarea = terminal.textarea;
    const clearKey = () => { unidentifiedKey = false; };
    terminal.attachCustomKeyEventHandler((event) => {
      unidentifiedKey = event.type === 'keydown' && event.key === 'Unidentified' && event.keyCode === 0 && !event.isComposing;
      if (event.type !== 'keydown') return true;
      const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing;
      const leave = plain && event.key === 'Tab' && event.timeStamp - escapeAt < 2000;
      escapeAt = plain && event.key === 'Escape' ? event.timeStamp : -Infinity;
      if (!leave) return true;
      event.preventDefault();
      if (ctrlLatch.current) setControl(false);
      onLeaveInput();
      return false;
    });
    function acceptSoftText(event) {
      // xterm 6.0 drops composed DOM input events after an unidentified keydown, even for plain text.
      // Do not mirror normal keys or IME commits: xterm already handles those.
      const fallback = unidentifiedKey && event.composed && event.inputType === 'insertText' && !event.isComposing;
      clearKey();
      if (fallback && matchMedia('(pointer: coarse)').matches && event.data && !/[\x00-\x1f\x7f-\x9f]/.test(event.data)) {
        terminal.input(event.data, true);
      }
    }
    textarea?.addEventListener('input', acceptSoftText);
    for (const type of ['blur', 'compositionstart', 'compositionend']) textarea?.addEventListener(type, clearKey);
    const updateTheme = () => { terminal.options.theme = terminalTheme(hostElement, scheme.matches); };
    scheme.addEventListener('change', updateTheme);
    let socket;
    let sizeSent;
    let frame;
    let stopped = false;
    let wasCompact = false;

    function send(bytes) {
      if (!stopped && socket?.readyState === WebSocket.OPEN) socket.send(bytes);
    }

    // xterm answers a TUI's palette and device queries in a burst, not one key at a time.
    const pendingInput = batchTerminalInput(send);

    function updateSize() {
      const size = { cols: terminal.cols, rows: terminal.rows };
      const key = `${size.cols}x${size.rows}`;
      if (socket?.readyState === WebSocket.OPEN && key !== sizeSent) {
        sizeSent = key;
        pendingInput.flush();
        send(resizeFrame(size));
      }
    }

    function stop() {
      if (stopped) return false;
      stopped = true;
      socket?.close();
      terminal.options.disableStdin = true;
      setControl(false);
      setConnection('closed');
      return true;
    }

    function disconnected() {
      const hadFocus = hostElement.parentElement.contains(document.activeElement);
      if (stop()) {
        if (hadFocus) onLeaveInput();
        onDisconnect();
      }
    }

    function fitCompactHeight() {
      if (!hostElement.hasAttribute('data-compact')) return;
      const screen = hostElement.querySelector('.xterm-screen');
      if (terminal.rows === 2 && screen?.offsetHeight) {
        hostElement.style.setProperty('--compact-height', `${Math.max(44, screen.offsetHeight)}px`);
      }
    }

    function measure() {
      frame = undefined;
      if (!hostElement.clientWidth || !hostElement.clientHeight) return;
      const compact = hostElement.hasAttribute('data-compact');
      const dimensions = fit.proposeDimensions();
      if (!dimensions) return;
      // Compact mode is still the same interactive PTY, not a transcript preview.
      terminal.resize(dimensions.cols, compact ? 2 : dimensions.rows);
      if (compact) fitCompactHeight();
      if (compact && !wasCompact) terminal.scrollToBottom();
      wasCompact = compact;
      if (stopped) return;
      if (!socket) {
        const size = { cols: terminal.cols, rows: terminal.rows };
        socket = new WebSocket(terminalURL(location.href, size));
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => {
          if (stopped) return;
          terminal.options.disableStdin = false;
          setConnection('open');
          updateSize();
        };
        socket.onmessage = ({ data }) => {
          if (!(data instanceof ArrayBuffer)) return;
          const output = outputBytes(data);
          if (output?.length) terminal.write(output);
        };
        socket.onclose = disconnected;
        socket.onerror = disconnected;
      } else {
        updateSize();
      }
    }

    function scheduleFit() {
      if (frame === undefined) frame = requestAnimationFrame(measure);
    }

    applyFont.current = (size) => {
      terminal.options.fontSize = size;
      scheduleFit();
    };
    const input = terminal.onData((data) => {
      clearKey();
      if (ctrlLatch.current) {
        setControl(false);
        if (/^[a-z]$/i.test(data)) data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
      }
      pendingInput.append(data);
    });
    const binary = terminal.onBinary((data) => pendingInput.append(Uint8Array.from(data, (char) => char.charCodeAt(0))));
    const render = terminal.onRender(fitCompactHeight);
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(hostElement);
    scheduleFit();
    window.addEventListener('pagehide', stop);

    return () => {
      stopped = true;
      applyFont.current = null;
      window.removeEventListener('pagehide', stop);
      scheme.removeEventListener('change', updateTheme);
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (socket) {
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        socket.close();
      }
      textarea?.removeEventListener('input', acceptSoftText);
      for (const type of ['blur', 'compositionstart', 'compositionend']) textarea?.removeEventListener(type, clearKey);
      input.dispose();
      binary.dispose();
      render.dispose();
      terminal.dispose();
      term.current = null;
    };
  }, [attempt, setConnection, onDisconnect, onLeaveInput]);

  function keyPress(key) {
    const terminal = term.current;
    if (!terminal || connection !== 'open') return;
    terminal.focus();
    if (key === 'Ctrl') {
      setControl(!ctrlLatch.current);
    } else if (arrows[key]) {
      const prefix = terminal.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
      terminal.input(prefix + arrows[key]);
    } else {
      terminal.input(key === 'Esc' ? '\x1b' : key === 'Tab' ? '\t' : key);
    }
  }

  return <section id="terminal-panel" class="terminal-panel" aria-label="终端" data-compact={compact ? '' : undefined}>
    <p class="visually-hidden" role="status">{{ open: '已连接', closed: '终端已断开。', connecting: '正在连接…' }[connection]}</p>
    <p id="terminal-keyboard-hint" class="visually-hidden">Ctrl 加反引号切换编辑器和终端，Ctrl 加 Shift 加反引号切换铺满。按 Esc 后再按 Tab 可返回终端按钮。</p>
    <div class="terminal-host" ref={host} data-compact={compact ? '' : undefined} onClick={(event) => {
      // Focus in the tap gesture itself, not in a timer after WebKit has lost user activation.
      if ((narrow || matchMedia('(pointer: coarse)').matches) && connection === 'open' && event.target.closest('.xterm-screen') &&
          document.activeElement !== term.current?.textarea && !term.current?.hasSelection()) term.current?.focus();
    }} />
    <div class="terminal-controls" hidden={compact}>
      <div class="aux-keys" ref={keys} role="group" aria-label="终端辅助键" onFocusIn={(event) => {
        if (event.target.matches(':focus-visible')) revealHorizontalItem(keys.current, event.target, 18);
      }}>
        {connection === 'open' && ['Esc', 'Tab', 'Ctrl', '←', '↑', '↓', '→', '|', '/'].map((key) =>
          <button key={key} type="button" class="raised" aria-label={keyLabels[key] || key} aria-pressed={key === 'Ctrl' ? ctrl : undefined}
            onMouseDown={(event) => event.preventDefault()} onClick={() => keyPress(key)}>{key}</button>)}
        <button type="button" class="raised" aria-label="缩小终端字号" title="缩小终端字号" disabled={mobileFont <= minFont}
          onMouseDown={(event) => event.preventDefault()} onClick={() => setMobileFont((size) => Math.max(minFont, size - 1))}>−</button>
        <button type="button" class="raised" aria-label="放大终端字号" title="放大终端字号" disabled={mobileFont >= maxFont}
          onMouseDown={(event) => event.preventDefault()} onClick={() => setMobileFont((size) => Math.min(maxFont, size + 1))}>+</button>
      </div>
    </div>
  </section>;
}
