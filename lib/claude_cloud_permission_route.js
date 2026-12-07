'use strict';

// Permission metadata has a canonical evidence route, while picker-linked Cowork
// keeps its established runtime identity. Classify only; never rewrite the watch
// whose full bytes, ownership and policy epochs the source/publication guards bind.
function cloudPermissionSurface(watch) {
  const value = key => {
    const d = watch && typeof watch === 'object' ? Object.getOwnPropertyDescriptor(watch, key) : null;
    return d && Object.hasOwn(d, 'value') ? d.value : undefined;
  };
  if (value('kind') !== 'ide_agent' || value('source') !== 'local' || value('execution_mode') !== 'cloud') return '';
  for (const key of ['host', 'remote_host']) if (![undefined, null, '', 'local'].includes(value(key))) return '';
  // This source contract defines no alternate execution-kind selector.
  if (![undefined, null, ''].includes(value('execution_kind'))) return '';
  const provider = value('provider'), surface = value('surface'), session = value('session_id');
  const cse = /^cse_[A-Za-z0-9]{1,160}$/.test(session || '');
  if (cse && (provider === 'claude_cowork' && surface === 'desktop'
    || provider === 'claude' && surface === 'claude-cloud-cowork')) return 'claude-cloud-cowork';
  if (provider === 'claude' && surface === 'claude-code-desktop-cloud'
    && (cse || /^session_[A-Za-z0-9]{1,160}$/.test(session || ''))) return surface;
  return '';
}

module.exports = { cloudPermissionSurface };
