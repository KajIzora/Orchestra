'use strict';

const { isLoopbackClient } = require('./hook_tokens');

const DESKTOP_COWORK_EXTENSION_PATH = '/api/browser-chats/desktop-cowork';

function registerDesktopCoworkExtensionRoutes(app, { tracker, verifyToken, onObservation }) {
  function localExtension(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!isLoopbackClient(req)) return res.status(403).json({ error: 'Desktop Cowork tracking is local only' });
    if (!verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    return next();
  }
  app.get(DESKTOP_COWORK_EXTENSION_PATH + '/pending', localExtension, async (_req, res) => {
    try {
      return res.json(await tracker.pending());
    } catch {
      return res.status(503).json({ enabled: false, targets: [] });
    }
  });
  app.post(DESKTOP_COWORK_EXTENSION_PATH + '/authorize', localExtension, (req, res) => {
    res.json(tracker.authorize(req.body || {}));
  });
  app.post(DESKTOP_COWORK_EXTENSION_PATH + '/observation', localExtension, (req, res) => {
    try {
      if (!tracker.observe(req.body || {})) return res.status(409).json({ ok: false });
      onObservation();
      return res.json({ ok: true });
    } catch {
      return res.status(503).json({ ok: false });
    }
  });
}

module.exports = { DESKTOP_COWORK_EXTENSION_PATH, registerDesktopCoworkExtensionRoutes };
