'use strict';

function shouldRouteSelectedTaskShortcut(input = {}, selectedTaskActive = false) {
  return !!(
    selectedTaskActive &&
    input.type === 'keyDown' &&
    !input.isAutoRepeat &&
    input.meta &&
    !input.control &&
    !input.alt &&
    !input.shift &&
    String(input.key || '').toLowerCase() === 'h'
  );
}

module.exports = { shouldRouteSelectedTaskShortcut };
