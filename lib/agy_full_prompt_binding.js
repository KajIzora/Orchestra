'use strict';

// The whole-prompt binding of an AGY ring's current human prompt (2026-10-13).
//
// The ring retains a prompt's private full text capped at 4,000 characters (lib/live_turn_ring.js latest_full_prompt), so a
// capped value never identifies the native query by itself: live agy-app background-sub-agent-robust-01 (5,997 characters)
// and agy-cli background-sub-agent-robust-02 (5,706) lost every reader that binds a served value to the current query. The
// AGY transcript tail (lib/live_agy_tail_adapter.js) appends the prompt event from the transcript's own USER_INPUT and, right
// then, remembers the WHOLE native text's SHA-256 and length for that exact ring entry and prompt seq (never served, never
// persisted: a WeakMap on the live ring entry). A reader then accepts a capped prompt only when that binding names the same
// prompt event and equals its own transcript's USER text. Every other rule of the reader is unchanged.
const crypto = require('node:crypto');

const FULL_PROMPT_CAP = 4000;
const bindings = new WeakMap(); // ring entry -> { seq, sha256, length }
const digest = text => crypto.createHash('sha256').update(text).digest('hex');

/** Remember the whole native prompt text of the human prompt event `seq` the caller just appended to `entry`. */
function rememberAgyFullPrompt(entry, seq, text) {
  if (!entry || typeof entry !== 'object') return false;
  bindings.delete(entry);
  if (!Number.isSafeInteger(seq) || seq <= 0 || typeof text !== 'string' || !text) return false;
  if (entry.latest_full_prompt_seq !== seq || entry.latest_full_prompt !== text.slice(0, FULL_PROMPT_CAP)) return false;
  bindings.set(entry, { seq, sha256: digest(text), length: text.length });
  return true;
}

/**
 * Pure (over the entry): does the ring's current human prompt `primary` carry exactly `nativePrompt` (the transcript's own
 * USER text, stripped)? The retained private value must belong to this prompt event; below the cap it must equal the text;
 * at the cap its prefix must, and the whole-text binding (seq, length, SHA-256) must too. Without a retained value only an
 * uncapped display prompt can corroborate the whole text (the readers' original rule).
 */
function agyRetainedPromptMatches(entry, primary, nativePrompt, { displayCap } = {}) {
  if (!entry || !primary || typeof nativePrompt !== 'string') return false;
  const full = entry.latest_full_prompt;
  if (typeof full === 'string' && full.length) {
    if (entry.latest_full_prompt_seq !== primary.seq) return false;
    if (full.length < FULL_PROMPT_CAP) return full === nativePrompt;
    const whole = bindings.get(entry);
    return full === nativePrompt.slice(0, FULL_PROMPT_CAP) && !!whole && whole.seq === primary.seq
      && whole.length === nativePrompt.length && whole.sha256 === digest(nativePrompt);
  }
  return Number.isSafeInteger(displayCap) && nativePrompt.length <= displayCap && primary.text === nativePrompt;
}

module.exports = { rememberAgyFullPrompt, agyRetainedPromptMatches, FULL_PROMPT_CAP };
