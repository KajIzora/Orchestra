'use strict';

const os = require('os');
const path = require('path');

const AGY_HOOK_DEBUG_RELATIVE = ['.gemini', 'antigravity-cli', 'scratch', 'hook-debug.log'];

// One definition for the hook writer and every local Agy reader. Preserve an explicit override
// byte-for-byte; otherwise resolve against the caller's current real home.
function resolveAgyHookDebugLog({ env = process.env, homeDir = os.homedir() } = {}) {
  const override = env && typeof env.GEMINI_HOOK_DEBUG_LOG === 'string'
    ? env.GEMINI_HOOK_DEBUG_LOG
    : '';
  return override || path.join(homeDir, ...AGY_HOOK_DEBUG_RELATIVE);
}

module.exports = {
  AGY_HOOK_DEBUG_RELATIVE,
  resolveAgyHookDebugLog,
};
