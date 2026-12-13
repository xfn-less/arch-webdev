import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { searchKeymap } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { Save } from 'lucide-preact';
import { fileURL } from './api.js';

const editorHighlight = HighlightStyle.define([
  { tag: [tags.comment, tags.meta], color: 'var(--muted)' },
  { tag: [tags.keyword, tags.operatorKeyword], color: 'var(--syntax-keyword)' },
  { tag: [tags.bool, tags.atom, tags.number, tags.regexp, tags.escape], color: 'var(--syntax-literal)' },
  { tag: [tags.string, tags.url, tags.inserted], color: 'var(--syntax-string)' },
  { tag: [tags.typeName, tags.tagName, tags.propertyName, tags.function(tags.variableName)], color: 'var(--syntax-name)' },
  { tag: [tags.deleted, tags.invalid], color: 'var(--danger)' },
  { tag: tags.link, textDecoration: 'underline' },
  { tag: [tags.heading, tags.strong], fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
]);

function languageFor(path, text) {
  const filename = path.split('/').at(-1).toLowerCase();
  const ext = filename.split('.').at(-1);
  if (['sh', 'bash'].includes(ext) || /^#![^\r\n]*\b(?:ba|da|a|k)?sh\b/.test(text)) return StreamLanguage.define(shell);
  if (ext === 'yml' || ext === 'yaml') return StreamLanguage.define(yaml);
  if (ext === 'toml') return StreamLanguage.define(toml);
  if (ext === 'json') return json();
  if (ext === 'md' || ext === 'markdown') return markdown();
  if (ext === 'htm' || ext === 'html') return html();
  if (ext === 'css') return css();
  if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx'].includes(ext)) {
    return javascript({ jsx: ext.endsWith('x'), typescript: ext.startsWith('ts') });
  }
  if (ext === 'conf' && /(?:^|\/)nginx(?:[./]|$)/i.test(path)) return StreamLanguage.define(nginx);
  return [];
}

function lineEndings(text) {
  const pattern = /\r\n|\n|\r/g;
  const separator = pattern.exec(text)?.[0] || '\n';
  let match;
  while ((match = pattern.exec(text))) {
    if (match[0] !== separator) return { separator, mixed: true };
  }
  return { separator, mixed: false };
}

const mac = /Mac|iP(?:ad|hone|od)/.test(navigator.platform);
const saveShortcut = mac ? '⌘S' : 'Ctrl-S';

export function SaveButton({ disabled, canSave, busy, onClick }) {
  return <button type="button" class="save-button primary raised" disabled={disabled} aria-disabled={!canSave}
    aria-busy={busy} aria-label="保存" title={`保存（编辑器内：${saveShortcut}）`} onClick={onClick}>
    <Save aria-hidden="true" /><kbd aria-hidden="true">{saveShortcut}</kbd>
  </button>;
}

export function EditorPane({ file, active, api, onDirty, onSaving, saveSlot, pane, showEditor }) {
  const { path } = file;
  const host = useRef(null);
  const view = useRef(null);
  const baseline = useRef(null);
  const saveAction = useRef(null);
  const reading = useRef(null);
  const saving = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState({});
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState(null);
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [latestError, setLatestError] = useState('');

  function reportDirty(doc) {
    const changed = !doc.eq(baseline.current.doc);
    setDirty(changed);
    onDirty(path, changed);
  }

  useLayoutEffect(() => {
    const state = EditorState.create({
      doc: file.text,
      extensions: [
        lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), history(), indentOnInput(), bracketMatching(),
        syntaxHighlighting(editorHighlight), languageFor(path, file.text),
        EditorView.contentAttributes.of({ 'aria-label': `编辑 ${path}`, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
        keymap.of([{ key: 'Mod-s', run: () => { saveAction.current(); return true; } },
          ...searchKeymap, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) reportDirty(update.state.doc);
        }),
      ],
    });
    baseline.current = { doc: state.doc, revision: file.revision, ...lineEndings(file.text) };
    const editor = new EditorView({ parent: host.current, state });
    view.current = editor;
    return () => {
      reading.current?.abort();
      editor.destroy();
      view.current = null;
    };
  }, []);

  useEffect(() => {
    if (active) view.current?.requestMeasure();
  }, [active, pane]);

  async function save() {
    const doc = view.current?.state.doc;
    if (!doc || conflict || saving.current || doc.eq(baseline.current.doc)) return;
    const { revision, separator, mixed } = baseline.current;
    if (mixed && !window.confirm('此文件使用了混合换行符。保存会统一换行格式，继续吗？')) return;
    saving.current = true;
    onSaving(path, true);
    setStatus({ text: '正在保存…' });
    try {
      const result = await api('/api/fs/write', {
        method: 'PUT', body: { path, text: doc.sliceString(0, doc.length, separator), revision },
      });
      baseline.current = { doc, revision: result.revision, separator };
      if (view.current) reportDirty(view.current.state.doc);
      setStatus({ text: '已保存。' });
    } catch (error) {
      if (error.status === 409) {
        setConflict(true);
        setStatus({});
      } else {
        setStatus({ text: error.message, error: true });
      }
    } finally {
      saving.current = false;
      onSaving(path, false);
    }
  }
  saveAction.current = save;

  async function readLatest() {
    if (reading.current) return;
    const controller = new AbortController();
    reading.current = controller;
    setLatest(null);
    setLatestError('');
    setLoadingLatest(true);
    try {
      const file = await api(fileURL('read', path), { signal: controller.signal });
      if (!controller.signal.aborted) setLatest(file);
    } catch (error) {
      if (!controller.signal.aborted) setLatestError(error.message);
    } finally {
      reading.current = null;
      if (!controller.signal.aborted) setLoadingLatest(false);
    }
  }

  function useLatestRevision() {
    const state = view.current.state;
    baseline.current = { doc: state.toText(latest.text), revision: latest.revision, ...lineEndings(latest.text) };
    reportDirty(state.doc);
    setLatest(null);
    setConflict(false);
    setStatus({ text: '已更新保存基准，编辑区内容未更改。' });
  }

  const canSave = dirty && !conflict && !saving.current;
  return <section class="editor-pane" hidden={!active} aria-label={`文件 ${path}`}>
    {active && saveSlot && createPortal(
      <SaveButton canSave={canSave} busy={saving.current} onClick={() => { if (canSave) { showEditor(); save(); } }} />, saveSlot,
    )}
    <p class="visually-hidden" role="status">{status.error ? '' : status.text}</p>
    {status.error && <p class="notice error" role="alert">{status.text}</p>}
    <div class="editor-host" ref={host} />
    {conflict && <section class="conflict" aria-label="保存冲突">
      <p role="alert">磁盘上的文件已变化，草稿仍在上方。请查看磁盘版本，再手动合并。</p>
      <button type="button" class="raised" onClick={readLatest} disabled={loadingLatest}>{loadingLatest ? '正在读取…' : latest ? '刷新磁盘版本' : '查看磁盘版本'}</button>
      {latestError && <p class="error" role="alert">{latestError}</p>}
      {latest && <>
        <textarea aria-label="磁盘上的文件（只读）" readOnly value={latest.text} />
        <button type="button" class="raised" onClick={useLatestRevision}>用此版本作为下次保存的基准</button>
        <p>这不会替换草稿。下次保存会写入编辑区内容；若磁盘再次变化，保存仍会被拒绝。</p>
      </>}
    </section>}
  </section>;
}
