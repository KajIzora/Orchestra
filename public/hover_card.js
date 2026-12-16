/*
 * Hover card: one floating panel shown under (or above) whatever the pointer rests on.
 *
 *   HoverCard.attach(anchor, build)  — build() returns the card's content node, or null for none.
 *
 * Fixed-positioned on <body>, so a scrolling task list never clips it. Shared by the live feed's
 * "n running" list and the context pill. Informational only: the pointer cannot enter it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HoverCard = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SHOW_DELAY_MS = 120;
  var GAP_PX = 6;
  var card = null;
  var timer = null;

  function hide() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (card) card.hidden = true;
  }

  function show(anchor, build) {
    var content = build();
    if (!content || !anchor.isConnected) return;
    if (!card) {
      card = document.createElement('div');
      card.className = 'hover-card';
      card.setAttribute('role', 'tooltip');
      document.body.appendChild(card);
      window.addEventListener('scroll', hide, true);
      window.addEventListener('blur', hide);
    }
    card.textContent = '';
    card.appendChild(content);
    card.hidden = false;
    var a = anchor.getBoundingClientRect();
    var c = card.getBoundingClientRect();
    var below = a.bottom + GAP_PX + c.height <= window.innerHeight || a.top - GAP_PX - c.height < 0;
    var left = Math.max(8, Math.min(a.left, window.innerWidth - c.width - 8));
    card.style.left = left + 'px';
    card.style.top = (below ? a.bottom + GAP_PX : a.top - GAP_PX - c.height) + 'px';
  }

  function attach(anchor, build) {
    anchor.addEventListener('mouseenter', function () {
      hide();
      timer = setTimeout(function () { show(anchor, build); }, SHOW_DELAY_MS);
    });
    anchor.addEventListener('mouseleave', hide);
    anchor.addEventListener('mousedown', hide);
  }

  return { attach: attach, hide: hide };
});
