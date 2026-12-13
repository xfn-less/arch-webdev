import { useMemo } from 'preact/hooks';

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

export function FileName({ name }) {
  const [start, end] = useMemo(() => {
    const parts = segmenter ? Array.from(segmenter.segment(name), ({ segment }) => segment) : Array.from(name);
    const dot = parts.lastIndexOf('.');
    const extension = dot > 0 && !name.endsWith('/') && parts.length - dot <= 16 ? parts.length - dot : 0;
    const tail = Math.max(extension, Math.min(12, Math.floor(parts.length / 3)));
    const split = parts.length - tail;
    return [parts.slice(0, split).join(''), parts.slice(split).join('')];
  }, [name]);
  return <span class="file-name"><span class="name-start">{start}</span><span class="name-end">{end}</span></span>;
}
