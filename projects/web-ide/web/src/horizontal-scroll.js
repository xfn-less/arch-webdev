export function watchHorizontalEdges(strip, onResize) {
  function update() {
    const { scrollLeft, clientWidth, scrollWidth } = strip;
    strip.toggleAttribute('data-more-left', clientWidth > 0 && scrollLeft > 1);
    strip.toggleAttribute('data-more-right', clientWidth > 0 && scrollWidth - clientWidth - scrollLeft > 1);
  }
  const observer = new ResizeObserver(() => {
    onResize?.();
    update();
  });
  observer.observe(strip);
  for (const child of strip.children) observer.observe(child);
  strip.addEventListener('scroll', update, { passive: true });
  update();
  return () => {
    observer.disconnect();
    strip.removeEventListener('scroll', update);
  };
}

export function revealHorizontalItem(strip, item, inset) {
  if (!item || !strip.clientWidth) return;
  const viewport = strip.getBoundingClientRect();
  const box = item.getBoundingClientRect();
  const gap = Math.min(inset, Math.max(0, (viewport.width - box.width) / 2));
  if (box.left < viewport.left + gap) strip.scrollLeft += box.left - viewport.left - gap;
  else if (box.right > viewport.right - gap) strip.scrollLeft += box.right - viewport.right + gap;
}
