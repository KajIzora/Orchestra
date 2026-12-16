(() => {
  'use strict';

  // Keep the upstream tray document/renderer unchanged. Only transport and the
  // handful of window operations differ between Electron and the Linux host.
  const REQUEST_TIMEOUT_MS = 10_000;
  const arrowListeners = new Set();
  let lastArrow = null;
  let hostVisible = true;
  let lastModelResult = null;

  function nativeHandler() {
    const handler = window.webkit?.messageHandlers?.orchestra;
    return handler && typeof handler.postMessage === 'function' ? handler : null;
  }

  function showNativeError(message) {
    const error = document.getElementById('tray-error');
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
  }

  function postNative(message) {
    const handler = nativeHandler();
    if (!handler) {
      const error = new Error('This action requires the Orchestra Lite menu bar host.');
      showNativeError(error.message);
      throw error;
    }
    try {
      handler.postMessage(JSON.stringify(message));
    } catch {
      const error = new Error('Could not contact the Orchestra Lite menu bar host.');
      showNativeError(error.message);
      throw error;
    }
  }

  async function requestJson(route, body) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await window.fetch(route, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        ...(body === undefined ? {} : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
      let result;
      try { result = await response.json(); } catch {
        return { ok: false, error: 'Orchestra returned an invalid response.' };
      }
      if (!response.ok || result?.ok !== true) {
        return {
          ok: false,
          error: typeof result?.error === 'string' && result.error
            ? result.error
            : `Orchestra request failed${response.status ? ` (${response.status})` : ''}.`,
        };
      }
      return result;
    } catch {
      return {
        ok: false,
        error: controller.signal.aborted
          ? 'Orchestra did not respond in time.'
          : 'Could not connect to Orchestra. Check that Orchestra Lite is running.',
      };
    } finally {
      window.clearTimeout(timer);
    }
  }

  window.orchestraTray = Object.freeze({
    async getModel() {
      // WebKit does not consistently mark a hidden GTK window's document as
      // hidden. The host supplies that missing signal without replacing DOM
      // visibility properties or changing the upstream renderer's poll loop.
      if (!hostVisible) {
        return lastModelResult || { ok: false, error: 'The task panel is hidden.' };
      }
      const result = await requestJson('/api/lite/tray/model');
      if (result.ok && !Array.isArray(result.model?.projects)) {
        return { ok: false, error: 'Orchestra returned an invalid task list.' };
      }
      if (result.ok) lastModelResult = result;
      return result;
    },

    async focusTask(projectId, taskId) {
      if (typeof projectId !== 'string' || !projectId || typeof taskId !== 'string' || !taskId) {
        return { ok: false, error: 'Invalid task.' };
      }
      const result = await requestJson('/api/lite/tray/focus', { projectId, taskId });
      // The renderer relies on Electron's main process to dismiss after focus.
      // In a standalone browser preview there is no native panel to dismiss.
      if (result.ok && nativeHandler()) {
        try { postNative({ action: 'hide' }); } catch {
          return { ok: false, error: 'The task was focused, but the menu bar panel could not close.' };
        }
      }
      return result;
    },

    async openMain() {
      postNative({ action: 'open-main' });
    },

    hide() {
      postNative({ action: 'hide' });
    },

    // Hover cards are drawn by the host; a standalone browser preview has none, so these are no-ops there.
    showHover(rect, hover) {
      if (!nativeHandler()) return;
      postNative({
        action: 'hover',
        top: Number(rect?.top) || 0,
        bottom: Number(rect?.bottom) || 0,
        dark: !!window.matchMedia?.('(prefers-color-scheme: dark)').matches,
        todo: hover.todo,
        autoContext: hover.autoContext,
        commands: hover.commands,
        usage: hover.usage || [],
      });
    },

    hideHover() {
      if (nativeHandler()) postNative({ action: 'hover-hide' });
    },

    reportContentHeight(height) {
      if (!Number.isFinite(height) || height <= 0 || height > 10_000) {
        throw new TypeError('Invalid menu bar panel height.');
      }
      postNative({ action: 'height', height: Math.ceil(height) });
    },

    onArrow(callback) {
      if (typeof callback !== 'function') throw new TypeError('Arrow listener must be a function.');
      arrowListeners.add(callback);
      if (lastArrow) callback(lastArrow);
      return () => arrowListeners.delete(callback);
    },
  });

  window.OrchestraLiteTrayHost = Object.freeze({
    setArrow(arrow) {
      const x = Number(arrow?.x);
      if (!Number.isFinite(x) || x < 0 || x > 10_000) return;
      lastArrow = Object.freeze({ x, placement: arrow?.placement === 'above' ? 'above' : 'below' });
      for (const callback of arrowListeners) callback(lastArrow);
    },

    setVisible(visible) {
      if (typeof visible !== 'boolean' || hostVisible === visible) return;
      hostVisible = visible;
      document.dispatchEvent(new Event('visibilitychange'));
    },
  });
})();
