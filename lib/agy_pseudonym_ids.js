'use strict';

// The forms an Antigravity conversation id can take in a recording, for the sanitizer rules that keep a served or census
// job id `<conversation>/task-<step>` (lib/agy_background_tasks.js jobId) and a job's owning_child_id in shape.
//
// A raw id is a UUID. After one sanitize pass it is whatever pseudonym the recording's shared id mapper
// (lib/signal_recording.js makeIdMapper) gave that conversation first: the mapper caches by value, so the kind of the
// first channel that met the conversation wins (`id_` on every banked AGY mechanism recording, whose served-information
// binding comes first; `sess_` on a recording met first through its hooks). The rule maps the conversation part through
// that same mapper, so the job keeps the pseudonym the watch link, the lanes, the census and the native sources of that
// recording use. A second pass must recognise every such pseudonym and map it through the mapper again, which keeps it
// (preservePseudonyms) - so these kinds are exactly the ones makeIdMapper keeps on a re-sanitize
// (tests/agy_job_id_sanitize_stable.test.js binds the two lists).
const AGY_ID_PSEUDONYM_KINDS = Object.freeze(['sess', 'conv', 'run', 'turn', 'tool', 'task', 'id', 'agent', 'host', 'project', 'event']);
const CONVERSATION = `(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:${AGY_ID_PSEUDONYM_KINDS.join('|')})_[0-9a-f]{12})`;
// A conversation (or child) id: raw, or a pseudonym of one of those kinds.
const AGY_CONVERSATION_ID = new RegExp(`^${CONVERSATION}$`, 'i');
// A job id: [1] the conversation part, [2] the step.
const AGY_JOB_ID = new RegExp(`^(${CONVERSATION})\\/task-(\\d{1,9})$`, 'i');

module.exports = { AGY_ID_PSEUDONYM_KINDS, AGY_CONVERSATION_ID, AGY_JOB_ID };
