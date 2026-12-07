'use strict';

// Generation admission uses the source's current consent identity, rather than
// the presence of text retained from an earlier observation.
function createGeneratedSourceConsent({ browserStore, settings, cloudCode, cloudCowork, hub, coworkHook,
  settingsEpoch = () => 0 } = {}) {
  return (_task, watch) => {
    if (!watch || typeof watch !== 'object') return { allowed: false };
    if (watch.kind === 'browser_chat') {
      if (watch.stream_optin !== true) return { allowed: false };
      return browserStore()?.sourceConsent?.(watch.provider, watch.conversation_id, watch.tab_id)
        || { allowed: false };
    }
    const key = JSON.stringify([watch.kind || '', watch.provider || '', watch.surface || '',
      watch.source || 'local', watch.host || '', watch.remote_host || '', watch.session_id || '',
      watch.conversation_id || '', watch.thread_id || '', watch.transcript_path || '',
      watch.run_id || '', watch.pid ?? '', watch.projects_root || '',
      watch.workspace_path || '', watch.repository || '', watch.linked_at || '']);
    if(watch.source_kind==='claude-cowork-cloud-hook-bridge'){
      if(settings()?.desktop_cloud_text_optin!==true||watch.stream_optin!==true)return{allowed:false};
      const store=typeof coworkHook==='function'?coworkHook():coworkHook;
      const consent=store?.sourceConsent?.(String(_task?.id||''),watch);
      return consent?.allowed===true&&typeof consent.source_key==='string'&&consent.source_key
        &&typeof consent.epoch==='string'&&consent.epoch?{allowed:true,source_key:consent.source_key,
          epoch:JSON.stringify([settingsEpoch(),consent.epoch])}:{allowed:false};
    }
    if (watch.source_kind === 'claude-hub-native-disk-tree') {
      if (!require('./claude_hub_tracker').isClaudeHubTracking(watch)
        || settings()?.desktop_cloud_text_optin !== true || watch.stream_optin !== true) return { allowed: false };
      const tracker = typeof hub === 'function' ? hub() : hub;
      const consent = tracker?.contentConsentForWatch?.(String(_task?.id || ''), watch);
      if (consent?.allowed !== true || typeof consent.source_key !== 'string' || !consent.source_key
        || typeof consent.epoch !== 'string' || !consent.epoch) return { allowed: false };
      return { allowed: true, source_key: consent.source_key,
        epoch: JSON.stringify([settingsEpoch(), consent.epoch]) };
    }
    if (watch.execution_mode === 'cloud' &&
        (watch.surface === 'claude-code-desktop-cloud' || watch.provider === 'claude_cowork')) {
      const supplied = watch.surface === 'claude-code-desktop-cloud' ? cloudCode : cloudCowork;
      const tracker = typeof supplied === 'function' ? supplied() : supplied;
      const consent = watch.source_kind === 'claude-code-cloud-native-cache'
        ? tracker?.contentConsentForWatch?.(String(_task?.id || ''), watch)
        : tracker?.contentConsent?.(watch.session_id);
      if (settings()?.desktop_cloud_text_optin !== true || watch.stream_optin !== true
        || !consent || consent.allowed !== true || consent.epoch == null) return { allowed: false };
      return { allowed: true, source_key: key, epoch: JSON.stringify([settingsEpoch(), consent.epoch]) };
    }
    // Native file/hook routes have no separate body-consent switch. Their watch
    // binding still fences relinking and local/remote ownership.
    return { allowed: true, source_key: key, epoch: watch.source_epoch || watch.linked_at || 'native' };
  };
}

module.exports = { createGeneratedSourceConsent };
