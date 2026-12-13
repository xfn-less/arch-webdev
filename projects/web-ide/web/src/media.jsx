import { useState } from 'preact/hooks';
import { fileURL } from './api.js';

// Keep in sync with the server's explicit media extension allowlist.
const image = /\.(png|jpe?g|gif|webp|avif|ico|bmp)$/i;
const audio = /\.(mp3|wav|ogg|oga|m4a|flac)$/i;
const video = /\.(mp4|webm|mov|m4v)$/i;

export function mediaKind(path) {
  if (image.test(path)) return 'image';
  if (audio.test(path)) return 'audio';
  if (video.test(path)) return 'video';
}

export function MediaPane({ file: { path, media, openError }, active }) {
  const [error, setError] = useState(false);
  const url = fileURL('media', path);
  const fail = () => setError(true);
  return <section class="editor-pane media-pane" hidden={!active} aria-label={`预览 ${path}`}>
    {active && (openError ? <p class="notice error media-error" role="alert">{openError}</p> : error ? <div class="media-error">
      <p class="notice error" role="alert">无法预览此文件：文件可能已变化，或浏览器不支持此格式或编码。</p>
      <button type="button" onClick={() => setError(false)}>重试预览</button>
    </div>
      : media === 'image' ? <img src={url} alt={path.split('/').at(-1)} draggable={false} onError={fail} />
      : media === 'audio' ? <audio src={url} controls preload="metadata" aria-label={path} onError={fail} />
      : <video src={url} controls playsInline preload="metadata" aria-label={path} onError={fail} />)}
  </section>;
}
