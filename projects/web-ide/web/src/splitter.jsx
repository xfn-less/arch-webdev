import { useRef } from 'preact/hooks';

export function Splitter({ vertical, label, controls, value, min, max, onResize }) {
  const drag = useRef(null);
  const coordinate = vertical ? 'clientX' : 'clientY';
  const backward = vertical ? 'ArrowLeft' : 'ArrowUp';
  const forward = vertical ? 'ArrowRight' : 'ArrowDown';
  const resize = (next) => {
    const bounded = Math.min(max, Math.max(min, Math.round(next)));
    if (bounded !== value) onResize(bounded);
  };
  const sizeOf = (handle) => vertical ? handle.parentElement.clientWidth : handle.parentElement.clientHeight;

  return <div class="splitter" role="separator" tabIndex={0} aria-label={label} aria-controls={controls}
    aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      const handle = event.currentTarget;
      const size = sizeOf(handle);
      if (!size) return;
      event.preventDefault();
      // Keep the phone's soft keyboard (and current input) in place while dragging.
      if (event.pointerType === 'mouse') handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, start: event[coordinate], value, size };
    }} onPointerMove={(event) => {
      const start = drag.current;
      if (start?.id !== event.pointerId) return;
      const size = sizeOf(event.currentTarget);
      if (size !== start.size) {
        drag.current = { ...start, start: event[coordinate], value, size };
      } else if (size) {
        resize(start.value + 100 * (event[coordinate] - start.start) / size);
      }
    }} onLostPointerCapture={() => { drag.current = null; }} onKeyDown={(event) => {
      const step = event.shiftKey ? 10 : 2;
      const next = { [backward]: value - step, [forward]: value + step, Home: min, End: max }[event.key];
      if (typeof next !== 'number') return;
      event.preventDefault();
      resize(next);
    }} />;
}
