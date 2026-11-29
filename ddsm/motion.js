/* DDSM presentation-only motion. Never intercept delivery actions. */
(() => {
  'use strict';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reduced.matches || !window.MutationObserver) return;

  // Pin the release; failure must not prevent scanning or delivery.
  import('https://cdn.jsdelivr.net/npm/animejs@4.5.0/+esm').then(({ animate }) => {
    if (typeof animate !== 'function' || reduced.matches) return;
    const active = new Map();
    const visible = el => el && el.isConnected && el.getClientRects().length > 0;
    const play = (el, properties, duration = 180, delay = 0) => {
      if (reduced.matches || document.hidden || !visible(el)) return;
      active.get(el)?.revert();
      try {
        let animation;
        animation = animate(el, {
          ...properties, duration, delay, ease: 'outQuad',
          onComplete: () => {
            if (active.get(el) === animation) {
              active.delete(el);
              animation.revert();
            }
          }
        });
        active.set(el, animation);
      } catch (_) { active.delete(el); }
    };
    const stopAll = () => {
      for (const animation of active.values()) animation.revert();
      active.clear();
    };
    reduced.addEventListener?.('change', event => { if (event.matches) stopAll(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopAll(); });
    const byId = id => document.getElementById(id);
    const observe = (el, options, callback) => {
      if (el) new MutationObserver(callback).observe(el, options);
    };
    const lift = (el, delay = 0) => play(el, { opacity: [0.82, 1], y: [6, 0] }, 210, delay);

    // Animate only when the active tab changes, never on ordinary data refreshes.
    let page = document.body.dataset.page;
    observe(document.body, { attributes: true, attributeFilter: ['data-page'] }, () => {
      const next = document.body.dataset.page;
      if (next === page) return;
      page = next;
      const tab = byId(({ scan: 'scanTab', map: 'mapTab', list: 'listTab' })[next]);
      play(tab?.querySelector('svg'), { y: [3, 0], scale: [0.88, 1] }, 180);
      if (next === 'list') {
        lift(document.querySelector('#listPanel .progress-wrap'));
        Array.from(document.querySelectorAll('#stopList .stop-card')).slice(0, 5)
          .forEach((card, i) => lift(card, i * 25));
      } else if (next === 'scan') {
        lift(document.querySelector('.context-row'));
      }
      // No animation on map canvas, pins, wheel, video or input.
    });

    const result = byId('scanResult');
    let previousResult = result?.textContent;
    observe(result, { childList: true, characterData: true, subtree: true }, () => {
      const text = result.textContent;
      if (text === previousResult) return;
      previousResult = text;
      if (text.startsWith('등록 · ')) {
        play(result, { opacity: [0.72, 1] }, 220);
        play(byId('roundScanCount'), { scale: [0.9, 1] }, 210);
      }
    });

    const progress = byId('progressTrack');
    let previousProgress = progress?.getAttribute('aria-valuenow');
    observe(progress, { attributes: true, attributeFilter: ['aria-valuenow'] }, () => {
      const value = progress.getAttribute('aria-valuenow');
      if (value === previousProgress) return;
      previousProgress = value;
      // Existing CSS owns bar width; animate its label without changing the value.
      play(byId('progressLabel'), { scale: [0.94, 1] }, 200);
    });

    document.querySelectorAll('dialog.sheet-dialog').forEach(dialog => {
      observe(dialog, { attributes: true, attributeFilter: ['open'] }, () => {
        if (dialog.open) lift(dialog.querySelector('.dialog-head'));
      });
    });
    const stats = byId('statsContent');
    observe(stats, { childList: true }, () => {
      if (!byId('statsDialog')?.open) return;
      stats.querySelectorAll('.stats-metric').forEach((card, i) => lift(card, i * 35));
      const fill = stats.querySelector('.stats-fill');
      // The real width and displayed percentage remain owned by app.js.
      play(fill, { opacity: [0.45, 1] }, 300);
    });
  }).catch(() => { /* Optional enhancement: keep the original UI. */ });
})();
