'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildCompactTrayModel, buildCompactTrayModelWithFeeds } = require('./tray_state');

function findTrayFocusTarget(projects, projectId, taskId) {
  if (typeof projectId !== 'string' || typeof taskId !== 'string' || !projectId || !taskId) {
    return { error: 'A project and task are required.' };
  }
  const visible = buildCompactTrayModel(projects).projects.find((p) => p.id === projectId);
  const entry = visible?.tasks.find((row) => row.id === taskId || row.tasks?.some((child) => child.id === taskId));
  if (!entry) return { error: 'This task is no longer in the menu. Refresh and try again.' };
  const project = projects.find((p) => p.id === projectId);
  const task = project.tasks.find((t) => t.id === taskId);
  const taskHasFocus = Array.isArray(task.focus_commands) && task.focus_commands.some((c) => typeof c === 'string' && c.trim());
  return { project, task, useTaskFocus: taskHasFocus };
}

function registerLiteTrayRoutes(app, { sourceDir, getProjects, runFocus, fetchFeed }) {
  const feedCache = new Map();
  // Serve only these assets, never the rest of Electron's privileged main/preload
  // code. The Mac HTML/CSS/renderer stay the single source of the custom GUI.
  const electronDir = path.join(sourceDir, 'electron');
  const html = fs.readFileSync(path.join(electronDir, 'tray.html'), 'utf8')
    .replace("script-src 'self';", "script-src 'self'; connect-src 'self';")
    .replace('<script defer src="tray_renderer.js"></script>',
      '<script defer src="/lite-tray-bridge.js"></script>\n    <script defer src="tray_renderer.js"></script>');
  app.get('/lite-tray', (req, res) => {
    if (!req.path.endsWith('/')) return res.redirect(302, '/lite-tray/');
    res.set('Cache-Control', 'no-store').type('html').send(html);
  });
  for (const name of ['tray.css', 'tray_renderer.js']) {
    app.get(`/lite-tray/${name}`, (_req, res) => {
      res.set('Cache-Control', 'no-cache').sendFile(path.join(electronDir, name));
    });
  }
  // The same model the Mac menu bar builds: tasks plus each project's live-feed metadata (location,
  // running background work, usage, the hover card's fields).
  app.get('/api/lite/tray/model', async (_req, res) => {
    try {
      const model = fetchFeed ? await buildCompactTrayModelWithFeeds(getProjects(), fetchFeed, feedCache)
        : buildCompactTrayModel(getProjects());
      res.set('Cache-Control', 'no-store').json({ ok: true, model });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Unable to read the task menu.' });
    }
  });
  app.post('/api/lite/tray/focus', async (req, res) => {
    try {
      const target = findTrayFocusTarget(getProjects(), req.body?.projectId, req.body?.taskId);
      if (target.error) return res.status(400).json({ ok: false, error: target.error });
      const result = await runFocus(target);
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Unable to focus this task.' });
    }
  });
}

module.exports = { findTrayFocusTarget, registerLiteTrayRoutes };
