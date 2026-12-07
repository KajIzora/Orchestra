'use strict';

const STREAM_BODY_KEY = 'taskAppChatWatchStreamBody';
const SEND_METADATA_KEY = 'taskAppChatWatchSendMetadata';
const STATUS_MESSAGE_TYPE = 'CHAT_WATCH_GET_STATUS';

const elements = {
  associationNote: document.querySelector('#association-note'),
  chatBadge: document.querySelector('#chat-badge'),
  chatState: document.querySelector('#chat-state-value'),
  connectionBadge: document.querySelector('#connection-badge'),
  connectionDetail: document.querySelector('#connection-detail'),
  connection: document.querySelector('#connection-value'),
  delivery: document.querySelector('#delivery-value'),
  provider: document.querySelector('#provider-value'),
  settingAnnouncement: document.querySelector('#setting-announcement'),
  streamToggle: document.querySelector('#stream-body-toggle'),
  metadataToggle: document.querySelector('#send-metadata-toggle'),
  version: document.querySelector('#version'),
};

const PROVIDER_LABELS = Object.freeze({
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
  grok: 'Grok',
});

const CLAUDE_SURFACE_LABELS = Object.freeze({
  cowork: 'Claude Cowork',
});

function normalizeToken(value) {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : '';
}

function connectionView(state) {
  switch (normalizeToken(state)) {
    case 'connected':
      return {
        badge: 'Connected',
        detail: 'Local Orchestra is available to receive chat state.',
        label: 'Connected',
        tone: 'positive',
      };
    case 'disconnected':
      return {
        badge: 'Not connected',
        detail: 'Open Orchestra on this Mac to receive chat state.',
        label: 'Not connected',
        tone: 'neutral',
      };
    case 'error':
    case 'connection_error':
      return {
        badge: 'Needs attention',
        detail: 'Orchestra could not be reached from this extension.',
        label: 'Connection problem',
        tone: 'negative',
      };
    default:
      return {
        badge: 'Unavailable',
        detail: 'Connection status is not available yet.',
        label: 'Status unavailable',
        tone: 'neutral',
      };
  }
}

function deliveryLabel(state) {
  switch (normalizeToken(state)) {
    case 'delivered':
    case 'sent':
    case 'state_sent':
      return 'State sent';
    case 'pending':
    case 'sending':
      return 'Sending state';
    case 'delivery_error':
    case 'error':
    case 'failed':
      return 'Couldn’t send state';
    case 'not_sent':
    case 'none':
    case 'idle':
      return 'No state sent';
    default:
      return 'Status unavailable';
  }
}

function providerLabel(provider, surface) {
  const providerKey = normalizeToken(provider);
  if (providerKey === 'claude' && CLAUDE_SURFACE_LABELS[normalizeToken(surface)]) {
    return CLAUDE_SURFACE_LABELS[normalizeToken(surface)];
  }
  return PROVIDER_LABELS[providerKey] || 'Not detected';
}

function chatStateView(state) {
  switch (normalizeToken(state)) {
    case 'idle':
      return { badge: 'Idle', label: 'Idle', tone: 'neutral' };
    case 'generating':
      return { badge: 'Generating', label: 'Generating', tone: 'active' };
    case 'needs_input':
      return { badge: 'Needs input', label: 'Needs input', tone: 'warning' };
    case 'watching':
      return { badge: 'Watching', label: 'Watching (state shows in Orchestra)', tone: 'active' };
    case 'complete':
    case 'completed':
    case 'done':
      return { badge: 'Complete', label: 'Complete', tone: 'positive' };
    case 'cancelled':
    case 'canceled':
      return { badge: 'Cancelled', label: 'Cancelled', tone: 'neutral' };
    case 'unsupported':
      return { badge: 'Unsupported', label: 'Unsupported tab', tone: 'neutral' };
    case 'no_chat':
      return { badge: 'No chat', label: 'No chat detected', tone: 'neutral' };
    default:
      return { badge: 'Unavailable', label: 'Status unavailable', tone: 'neutral' };
  }
}

function setBadge(element, label, tone) {
  element.textContent = label;
  element.dataset.tone = tone;
}

function renderStatus(status) {
  const safeStatus = status && typeof status === 'object' ? status : {};
  const connection = connectionView(safeStatus.connectionState);
  const chatState = chatStateView(safeStatus.chatState);

  elements.connection.textContent = connection.label;
  elements.connectionDetail.textContent = connection.detail;
  elements.delivery.textContent = deliveryLabel(safeStatus.deliveryState);
  elements.provider.textContent = providerLabel(safeStatus.provider, safeStatus.surface);
  elements.chatState.textContent = chatState.label;
  elements.associationNote.textContent =
    safeStatus.taskAssociated === true
      ? 'This chat is associated with an Orchestra task.'
      : 'No Orchestra task association is known.';

  setBadge(elements.connectionBadge, connection.badge, connection.tone);
  setBadge(elements.chatBadge, chatState.badge, chatState.tone);
}

async function loadStatus() {
  try {
    const response = await chrome.runtime.sendMessage({ type: STATUS_MESSAGE_TYPE });
    const status =
      response && typeof response.status === 'object' ? response.status : response;
    renderStatus(status);
  } catch {
    renderStatus(null);
  }
}

function bindSetting(key, toggle, label) {
  let saved = false;
  let known = false;
  let saving = false;
  let observation = 0;

  function render() {
    toggle.checked = saved;
    toggle.indeterminate = !known;
    toggle.disabled = !known || saving;
    toggle.title = known ? '' : `${label} is unavailable. Reopen the popup to try again.`;
  }

  async function loadSetting() {
    const before = observation;
    try {
      const stored = await chrome.storage.local.get(key);
      if (before === observation) {
        saved = stored[key] === true;
        known = true;
      }
      // Missing/non-boolean values already mean OFF. Never write a default over a newer grant.
    } catch {
      if (before === observation) known = false;
      elements.settingAnnouncement.textContent = `${label} could not be read.`;
    }
    render();
  }

  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes[key]) return;
    observation++;
    saved = changes[key].newValue === true;
    known = true;
    render();
  });
  render(); // No interaction until the saved setting is known.
  toggle.addEventListener('change', async () => {
    if (!known || saving) { render(); return; }
    const enabled = toggle.checked === true;
    saving = true;
    toggle.disabled = true;
    try {
      await chrome.storage.local.set({ [key]: enabled });
      observation++; // Any still-pending initialization read predates this saved action.
      // Notifications can arrive before or after the write completes. Read back the saved value
      // instead of guessing whether an overlapping notification preceded our write's commit.
      await loadSetting();
      if (known) elements.settingAnnouncement.textContent = `${label} turned ${saved ? 'on' : 'off'}.`;
    } catch {
      // Re-read on failure: guessing the opposite value can disagree with saved consent.
      await loadSetting();
      elements.settingAnnouncement.textContent = `${label} could not be changed.`;
    } finally {
      saving = false;
      render();
    }
  });
  return loadSetting();
}

const manifest = chrome.runtime.getManifest();
elements.version.textContent = `Version ${manifest.version}`;

Promise.all([
  bindSetting(STREAM_BODY_KEY, elements.streamToggle, 'Live reply streaming'),
  bindSetting(SEND_METADATA_KEY, elements.metadataToggle, 'Model, effort and token counts'),
  loadStatus(),
]).catch(() => {
  renderStatus(null);
});
