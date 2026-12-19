// iPadOS can pan and shrink the visible area without resizing the layout viewport.
// Keep fixed dialogs above the keyboard and leave pinch zoom up to the browser.
(() => {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const style = document.documentElement.style;

  function syncViewport() {
    if (viewport.scale !== 1) return;
    style.setProperty('--workshop-vh', Math.round(viewport.height) + 'px');
    style.setProperty('--workshop-top', Math.max(0, Math.round(viewport.offsetTop)) + 'px');
  }

  syncViewport();
  viewport.addEventListener('resize', syncViewport);
  viewport.addEventListener('scroll', syncViewport);
})();
