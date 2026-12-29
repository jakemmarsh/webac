// The how-to video. The page ships our own copy of the thumbnail; a click swaps in YouTube's
// no-cookie player, so nothing is requested from YouTube before the visitor asks for it.
// Without this script (or with a modified click) the link opens the video on YouTube.
(() => {
  for (const a of document.querySelectorAll('a.yt[data-yt]')) {
    a.addEventListener('click', (e) => {
      if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      const f = document.createElement('iframe');
      f.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(a.dataset.yt)}?autoplay=1&rel=0`;
      f.title = a.dataset.title || 'Video';
      f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      f.referrerPolicy = 'strict-origin-when-cross-origin';
      a.replaceWith(f);
      f.focus();
    });
  }
})();
