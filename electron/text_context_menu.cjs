'use strict';

// The renderer reports, synchronously from its contextmenu listener, whether the right-clicked
// task-text line asks for Auto TODO. The native menu that follows reads that report once. A report
// is used only for an editable target and only while fresh, so an older right-click never adds it.
const MAX_AGE_MS = 2000;

function autoTodoMenuItem(stored, params = {}, nowMs = Date.now()) {
  const payload = stored && stored.payload;
  if (!params.isEditable || !payload || typeof payload !== 'object') return null;
  if (!Number.isFinite(stored.at) || nowMs < stored.at || nowMs - stored.at > MAX_AGE_MS) return null;
  if (!Number.isSafeInteger(payload.token)) return null;
  const enabled = payload.enabled === true;
  const reason = typeof payload.reason === 'string'
    ? payload.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) : '';
  return { token: payload.token, enabled, label: enabled || !reason ? 'Auto TODO' : `Auto TODO (${reason})` };
}

module.exports = { autoTodoMenuItem, MAX_AGE_MS };
