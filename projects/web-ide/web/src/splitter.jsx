import { useRef } from 'preact/hooks';

export function Splitter({ vertical, label, controls, value, min, max, onResize }) {
  const drag = useRef(null);
  const coordinate = vertical ? 'clientX' : 'clientY';
  const backward = vertical ? 'ArrowLeft' : 'ArrowUp';
  const forward = vertical ? 'ArrowRight' : 'ArrowDown';
  const resize = (next) => onResize(Math.min(max, Math.max(min, Math.round(next))));

  return <div class="splitter" role="separator" tabIndex={0} aria-label={label} aria-controls={controls}
    aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      const handle = event.currentTarget;
      const parent = handle.parentElement;
      const size = vertical ? parent.clientWidth : parent.clientHeight;
      if (!size) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, start: event[coordinate], value, size };
    }} onPointerMove={(event) => {
      const start = drag.current;
      if (start?.id === event.pointerId) resize(start.value + 100 * (event[coordinate] - start.start) / start.size);
    }} onLostPointerCapture={() => { drag.current = null; }} onKeyDown={(event) => {
      const step = event.shiftKey ? 10 : 2;
      const next = { [backward]: value - step, [forward]: value + step, Home: min, End: max }[event.key];
      if (typeof next !== 'number') return;
      event.preventDefault();
      resize(next);
    }} />;
}
