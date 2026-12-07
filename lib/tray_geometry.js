'use strict';

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function validTrayBounds(value) {
  return !!(
    Number.isFinite(value?.x) &&
    Number.isFinite(value?.y) &&
    Number.isFinite(value?.width) &&
    Number.isFinite(value?.height) &&
    value.width > 0 &&
    value.height > 0
  );
}

function resolveTrayAnchor({ platform, bounds, position, fallbackBounds }) {
  if (
    platform !== 'darwin' &&
    Number.isFinite(position?.x) &&
    Number.isFinite(position?.y)
  ) {
    return {
      x: Math.round(position.x),
      y: Math.round(position.y),
      width: 0,
      height: 0,
    };
  }
  if (validTrayBounds(bounds)) return bounds;
  if (validTrayBounds(fallbackBounds)) return fallbackBounds;
  return null;
}

function calculateTrayPanelGeometry({
  anchor,
  workArea,
  naturalHeight,
  panelWidth,
  minHeight,
  maxHeight,
  gap,
  margin,
  fixedContentHeight = 0,
  usefulTaskHeight = 0,
  arrowInset = 20,
}) {
  const safeAnchor = {
    x: finite(anchor?.x),
    y: finite(anchor?.y),
    width: Math.max(0, finite(anchor?.width)),
    height: Math.max(0, finite(anchor?.height)),
  };
  const safeWorkArea = {
    x: finite(workArea?.x),
    y: finite(workArea?.y),
    width: Math.max(1, finite(workArea?.width, 1)),
    height: Math.max(1, finite(workArea?.height, 1)),
  };
  const safeMargin = Math.max(0, finite(margin));
  const safeGap = Math.max(0, finite(gap));
  const workLeft = safeWorkArea.x + safeMargin;
  const workTop = safeWorkArea.y + safeMargin;
  const workRight = safeWorkArea.x + safeWorkArea.width - safeMargin;
  const workBottom = safeWorkArea.y + safeWorkArea.height - safeMargin;

  const width = Math.max(
    1,
    Math.min(Math.ceil(finite(panelWidth, 1)), Math.max(1, Math.floor(workRight - workLeft)))
  );
  const requestedHeight = Math.max(
    finite(minHeight, 1),
    Math.ceil(finite(naturalHeight, finite(minHeight, 1)))
  );
  const desiredHeight = Math.max(
    1,
    Math.min(requestedHeight, Math.max(1, finite(maxHeight, requestedHeight)))
  );

  const belowY = Math.max(workTop, safeAnchor.y + safeAnchor.height + safeGap);
  const aboveBottom = Math.min(workBottom, safeAnchor.y - safeGap);
  const availableBelow = Math.max(0, Math.floor(workBottom - belowY));
  const availableAbove = Math.max(0, Math.floor(aboveBottom - workTop));

  let placement;
  if (availableBelow >= desiredHeight) placement = 'below';
  else if (availableAbove >= desiredHeight) placement = 'above';
  else placement = availableAbove > availableBelow ? 'above' : 'below';

  const availableHeight = placement === 'above' ? availableAbove : availableBelow;
  const height = Math.max(1, Math.min(desiredHeight, Math.max(1, availableHeight)));
  const desiredX = Math.round(safeAnchor.x + safeAnchor.width / 2 - width / 2);
  const maxX = Math.max(workLeft, workRight - width);
  const x = Math.round(clamp(desiredX, workLeft, maxX));
  const y =
    placement === 'above'
      ? Math.round(Math.max(workTop, aboveBottom - height))
      : Math.round(belowY);
  const taskViewportHeight = Math.max(0, height - Math.max(0, finite(fixedContentHeight)));

  // Where the pointer arrow sits, relative to the panel's left edge. It tracks the anchor's
  // center but never rides into the rounded corners, even when x was clamped to a screen edge.
  const anchorCenterX = safeAnchor.x + safeAnchor.width / 2;
  const safeArrowInset = clamp(Math.max(0, finite(arrowInset, 0)), 0, width / 2);
  const arrowX = Math.round(clamp(anchorCenterX - x, safeArrowInset, width - safeArrowInset));

  return {
    x,
    y,
    width,
    height,
    placement,
    arrowX,
    availableAbove,
    availableBelow,
    scrolling: finite(naturalHeight) > height,
    taskViewportHeight,
    hasUsefulTaskHeight: taskViewportHeight >= Math.max(0, finite(usefulTaskHeight)),
  };
}

/**
 * Is the pointer inside Orchestra's own tray icon?
 *
 * Clicking that icon takes key status away from an open panel, so the panel blurs the instant the
 * click lands. If that blur hides the panel, the tray click handler that follows sees a CLOSED
 * panel and reopens what the user meant to close. Rather than guess at the ordering of those two
 * events, or at how long the user holds the button down, the blur handler asks where the pointer
 * is: over our own icon means this blur belongs to a toggle, and closing is the click handler's
 * job. Anywhere else means the user has genuinely moved on and the panel should close.
 */
function pointerOverTrayIcon({ pointer, iconBounds }) {
  if (!Number.isFinite(pointer?.x) || !Number.isFinite(pointer?.y)) return false;
  if (!validTrayBounds(iconBounds)) return false;
  return (
    pointer.x >= iconBounds.x &&
    pointer.x <= iconBounds.x + iconBounds.width &&
    pointer.y >= iconBounds.y &&
    pointer.y <= iconBounds.y + iconBounds.height
  );
}

module.exports = {
  calculateTrayPanelGeometry,
  pointerOverTrayIcon,
  resolveTrayAnchor,
};
