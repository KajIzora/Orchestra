'use strict';

/*
 * The menu bar row's hover card, drawn by the host beside the panel (electron/main.cjs; the Linux host
 * scripts/lite-tray.py draws the same card with GTK). Pure helpers so the host part stays small:
 *
 *   trayHoverMessage(value)  the renderer's showHover payload checked and clipped, or null (same limits as lite-tray.py)
 *   trayHoverGeometry(...)   where the card goes: left of the panel, level with the hovered row; right if no room
 *   trayHoverHtml(hover)     the card as a self-contained page (no script; every value escaped)
 */

const HOVER_CARD_WIDTH = 320;
const HOVER_GAP = 8;

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= -10000 && v <= 10000;
const plainObject = (v, keys) => !!v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every((k) => typeof v[k] === 'string');

function trayHoverMessage(value) {
  if (!value || typeof value !== 'object') return null;
  const { top, bottom, dark, todo, autoContext, commands, usage } = value;
  if (!isNumber(top) || !isNumber(bottom) || typeof dark !== 'boolean' || typeof autoContext !== 'string'
    || !Array.isArray(todo) || !todo.every((line) => typeof line === 'string')
    || !Array.isArray(commands) || !commands.every((c) => plainObject(c, ['description', 'command']))
    || !Array.isArray(usage) || !usage.every((r) => plainObject(r, ['label', 'value', 'note']))) return null;
  return {
    top, bottom, dark,
    todo: todo.slice(0, 40).map((line) => line.slice(0, 400)),
    autoContext: autoContext.slice(0, 2000),
    commands: commands.slice(0, 10).map((c) => ({ description: c.description.slice(0, 200), command: c.command.slice(0, 400) })),
    usage: usage.slice(0, 8).map((r) => ({ label: r.label.slice(0, 40), value: r.value.slice(0, 40), note: r.note.slice(0, 40) })),
  };
}

/** `panel` and `workArea` are screen rectangles; `rowTop`/`rowBottom` are the row's offsets inside the panel window. */
function trayHoverGeometry({ panel, workArea, rowTop, height, width = HOVER_CARD_WIDTH, gap = HOVER_GAP }) {
  let x = panel.x - width - gap;
  let side = 'left';
  if (x < workArea.x) {
    x = panel.x + panel.width + gap;
    side = 'right';
  }
  const h = Math.min(Math.ceil(height), workArea.height);
  const y = Math.max(workArea.y, Math.min(Math.round(panel.y + rowTop), workArea.y + workArea.height - h));
  return { x: Math.round(x), y, width, height: h, side };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function trayHoverHtml(hover) {
  const parts = [];
  for (const line of hover.todo) {
    const indent = Math.min(line.length - line.trimStart().length, 16) * 3;
    const body = line.trim();
    const open = body.startsWith('[ ]');
    parts.push(`<div class="todo" style="margin-left:${indent}px">${open ? '<span class="box">○</span>' : ''}<span>${escapeHtml(open ? body.slice(3).trim() : body)}</span></div>`);
  }
  if (hover.autoContext) {
    parts.push('<div class="heading">AUTO CONTEXT</div>');
    for (const line of hover.autoContext.split('\n')) {
      const m = /^([^:]{1,20}):([\s\S]*)$/.exec(line);
      if (m) parts.push(`<div><b>${escapeHtml(m[1])}:</b>${escapeHtml(m[2])}</div>`);
      else if (line.trim()) parts.push(`<div>${escapeHtml(line)}</div>`);
    }
  }
  if (hover.commands.length) {
    parts.push('<div class="heading running"><span class="dot"></span>RUNNING IN BACKGROUND</div>');
    for (const c of hover.commands) {
      if (c.description) parts.push(`<div class="description">${escapeHtml(c.description)}</div>`);
      if (c.command) parts.push(`<div class="command">${escapeHtml(c.command)}</div>`);
    }
  }
  if (hover.usage.length) {
    parts.push('<div class="heading">USAGE</div><div class="usage">');
    for (const r of hover.usage) parts.push(`<span class="box">${escapeHtml(r.label)}</span><span class="value">${escapeHtml(r.value)}</span><span class="box">${escapeHtml(r.note)}</span>`);
    parts.push('</div>');
  }
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;background:${hover.dark ? '#252421' : '#f5f4f1'};color:${hover.dark ? '#ecebe5' : '#23221e'};font:12.5px -apple-system,BlinkMacSystemFont,sans-serif;overflow:hidden}
#card{padding:10px 12px 11px;overflow-wrap:anywhere}
#card>:first-child{margin-top:0}
.todo{display:flex;gap:6px}
.box{color:${hover.dark ? '#a8a49a' : '#7b776f'}}
.heading{display:flex;align-items:center;gap:5px;font-size:10.5px;font-weight:600;color:${hover.dark ? '#a8a49a' : '#7b776f'};margin:9px 0 3px}
.heading.running{color:#2d9d78}
.dot{width:6px;height:6px;border-radius:50%;background:currentColor;animation:fade 1.6s ease-in-out infinite}
@keyframes fade{50%{opacity:.25}}
.description{font-size:12px;margin-bottom:2px}
.command{font:11.5px ui-monospace,Menlo,monospace;padding:3px 6px;border-radius:5px;margin-bottom:4px;background:${hover.dark ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.05)'};white-space:pre-wrap}
.usage{display:grid;grid-template-columns:auto auto auto;column-gap:12px;row-gap:1px}
.value{font:600 12px ui-monospace,Menlo,monospace;text-align:right}
</style></head><body><div id="card">${parts.join('')}</div></body></html>`;
}

module.exports = { HOVER_CARD_WIDTH, trayHoverMessage, trayHoverGeometry, trayHoverHtml };
