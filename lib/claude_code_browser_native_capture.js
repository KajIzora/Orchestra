'use strict';

// A family the app-attached served pipeline also declares (lib/claude_web_surface.js SURFACES.code.families:
// native-child-background-browser, native-self-wakeup-browser) has two capture shapes under one scenario
// name. The served capture carries the claude_web channel and none of the compact capture's own source
// digests; it is graded by the served route (lib/claude_web_recording.js). A compact capture keeps its
// builder whatever channel is added to it, so its own validator still refuses a foreign channel.
// The same rule tells a Cowork browser family's two shapes apart (lib/claude_browser_native_capture.js: Cowork's R9 name keeps its
// P25 compact slot beside the served family the surface declares since 2026-11-08); `surface` names the served pipeline's surface.
const COMPACT_SOURCE_KEYS = Object.freeze(['privacy', 'raw_source_sha256', 'consumed_source_sha256', 'source_pins',
  'source_pin_set_sha256', 'source_digest_kind', 'raw_trace_sha256']);
function servedFamilyCapture(rec, surface = 'code') {
  return Array.isArray(rec?.claude_web_events) && !COMPACT_SOURCE_KEYS.some(key => Object.hasOwn(rec, key))
    && !!require('./claude_web_surface').SURFACES[surface]?.families.includes(rec.scenario);
}
module.exports = { servedFamilyCapture };
