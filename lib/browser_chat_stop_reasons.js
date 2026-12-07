'use strict';
// The native stop_reason of a finished reply, and of a reply the operator stopped, per browser chat provider. One list for the native
// ground truth (lib/browser_chat_native_ground_truth.js, which re-exports it) and for the server's own reading of a claude.ai /chat
// record (lib/browser_claude_chat_tree_terminal.js), so the shipped runtime needs none of the lane's ground-truth tooling.
// claude.ai's value for a stopped /chat reply is user_canceled (live BC6b, 2026-11-11); the other claude values are the earlier
// candidates. A stopped turn whose record states anything else refuses in the ground truth with the value it states (add it here, with
// a test, from the retained native read; no new live run is needed).
// OBSERVED_CANCEL_STOP_REASONS: the values a production record decision acts on, seen from the native source (user_canceled: live BC6b
// and BC6c). The ground truth keeps every candidate; production cancels on an observed value only, and a candidate a record is seen to
// state joins this list with its retained read.
const DONE_STOP_REASONS = Object.freeze({ claude: Object.freeze(['end_turn']), chatgpt: Object.freeze(['stop']) });
const CANCEL_STOP_REASONS = Object.freeze({ claude: Object.freeze(['user_canceled', 'user_cancelled', 'canceled', 'cancelled', 'aborted', 'interrupted']),
  chatgpt: Object.freeze(['interrupted', 'interrupted:client_stopped']) });
const OBSERVED_CANCEL_STOP_REASONS = Object.freeze({ claude: Object.freeze(['user_canceled']) });

module.exports = { DONE_STOP_REASONS, CANCEL_STOP_REASONS, OBSERVED_CANCEL_STOP_REASONS };
