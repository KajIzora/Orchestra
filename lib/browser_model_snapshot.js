'use strict';

// A selected composer label is UI metadata, not proof of the model that answered. Keep literal
// Latest as Latest, and never turn a marketing label into a version/slug the page did not state.
const SOURCE = 'native_composer_label';
// A ChatGPT composer label names a model by its own shape, never by a list of models (the 2026-11-06 record-check rule):
// the page's own automatic selection 'Latest', or 'GPT-' with its version and up to two variant words ('GPT-5.6 Sol', 'GPT-4o mini').
// The control's current text states the reasoning effort instead ('Thinking effort Medium', 2026-10-03): no model. The
// model that answered is the native message metadata (lib/browser_chatgpt_history.js, behind metadata consent).
const CHATGPT_MODEL_LABEL = /^(?:Latest|GPT-\d+(?:\.\d+){0,3}[a-z]?(?: [A-Za-z][A-Za-z0-9.+-]{0,23}){0,2})$/;
const CLAUDE_MODELS = new Set(['Sonnet 5', 'Sonnet 5.5', 'Opus 5', 'Opus 5.5', 'Haiku 4.5']);
const GROK_LABELS = new Set(['Auto', 'Fast', 'Expert', 'Build', 'Heavy']);

function browserModelFromLabel(provider, label) {
  if (typeof label !== 'string' || !label || label.length > 80 || /[\r\n\0]/.test(label)) return null;
  if (provider === 'chatgpt' && CHATGPT_MODEL_LABEL.test(label)) return label;
  // These controls state a selected UI mode, not an executed engine/version or effort.
  if (provider === 'grok' && GROK_LABELS.has(label)) return label;
  if (provider === 'gemini' && ['Open mode picker, currently Flash', 'Open mode picker, currently Pro', 'Open mode picker, currently Neon'].includes(label)) return label.slice('Open mode picker, currently '.length);
  if (provider !== 'claude') return null;
  const match = label.match(/^Model: (.+?)(?: (Low|Medium|High|Max|Extra|Extended|Standard))?$/);
  return match && CLAUDE_MODELS.has(match[1]) ? match[1] : null;
}

function browserModelForSnapshot(body, conversationId) {
  if (!body || body.model_source !== SOURCE || typeof conversationId !== 'string' || !conversationId
    || typeof body.conversation_id !== 'string' || body.conversation_id.toLowerCase() !== conversationId.toLowerCase()) return null;
  const model = browserModelFromLabel(body.provider, body.model_label);
  if (!model || body.model !== model) return null;
  try {
    const url = new URL(body.url);
    if (url.username || url.password) return null;
    const match = body.provider === 'chatgpt'
      && ['https://chatgpt.com', 'https://chat.openai.com'].includes(url.origin)
      ? url.pathname.match(/^\/c\/([^/]+)\/?$/)
      : body.provider === 'claude' && url.origin === 'https://claude.ai'
        ? url.pathname.match(/^\/chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i)
        : body.provider === 'gemini' && url.origin === 'https://gemini.google.com'
          ? url.pathname.match(/^\/app\/([0-9a-f]{16})\/?$/i)
          : body.provider === 'grok' && url.origin === 'https://grok.com'
            ? url.pathname.match(/^\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i) : null;
    if (!match || /^(?:web|local-chatgpt)(?::|%3a)/i.test(match[1]) || match[1].toLowerCase() !== conversationId.toLowerCase()) return null;
    return { model, model_source: SOURCE, model_label: body.model_label };
  } catch { return null; }
}

module.exports = { browserModelFromLabel, browserModelForSnapshot, SOURCE, CHATGPT_MODEL_LABEL };
