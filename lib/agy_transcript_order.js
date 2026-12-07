'use strict';

/*
 * agy_transcript_order.js — native STEP order for AGY transcript_full.jsonl records.
 *
 * Antigravity appends transcript_full.jsonl in WRITE order; `step_index` is the native step order.
 * They usually agree, but retained transcripts show two shapes where a step is written after a
 * higher one (read-only census of the app, CLI and IDE brains, 2026-10-10):
 *   - a tool step written before the PLANNER_RESPONSE that issued it, always the planner's own next
 *     step: synchronous results (LIST_DIRECTORY, VIEW_FILE, CODE_ACTION, RUN_COMMAND, GENERIC
 *     manage_task/manage_subagents) and background RUNNING records (the schedule timer's GENERIC
 *     step). IDE 2.5.5 mech/ide-supervised2-01: 31 before 30, 74 before 73;
 *   - older app/CLI builds: a context CHECKPOINT (or EPHEMERAL/ERROR message) written after the
 *     next one or more steps.
 * A consumer that reasons about native order uses agyStepOrderedRecords(). It keeps what the old
 * strict file-order checks proved, except the write order of records WITHIN one native turn:
 *   - every record is a plain object with a safe-integer step_index and no index repeats (a
 *     re-appended, replayed or compacted step is still refused);
 *   - every USER_INPUT keeps its place: every record written before it has a lower step and every
 *     record written after it a higher one. A turn's records are never written before its USER, so
 *     the latest USER by step is also the latest by write, and a bounded suffix that holds the
 *     latest USER holds that whole turn.
 * Returns the step-sorted copy, or null when either guarantee fails. Callers keep their own
 * identity checks (foreign conversation, child lane, host) and any file-position requirement.
 */
function agyStepOrderedRecords(records) {
  if (!Array.isArray(records)) return null;
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || !Number.isSafeInteger(record.step_index) || seen.has(record.step_index)) return null;
    seen.add(record.step_index);
  }
  const suffixMin = new Array(records.length);
  for (let i = records.length - 1, min = Infinity; i >= 0; i--) {
    suffixMin[i] = min;
    min = Math.min(min, records[i].step_index);
  }
  for (let i = 0, max = -Infinity; i < records.length; i++) {
    const step = records[i].step_index;
    if (records[i].type === 'USER_INPUT' && (max > step || suffixMin[i] < step)) return null;
    max = Math.max(max, step);
  }
  return [...records].sort((a, b) => a.step_index - b.step_index);
}

/*
 * Context-compaction bookkeeping (R12-3): a CHECKPOINT record from the SYSTEM source. It summarizes or
 * resumes earlier context; it is neither model output nor user input. Census of the retained app, CLI
 * and IDE transcripts (400 turns, 2026-10-10): 8 turns end with records written after their final
 * text-only planner that are CHECKPOINT/SYSTEM only, in two content forms, "{{ CHECKPOINT n }} The
 * earlier parts of this conversation…" (app/CLI) and "# Resuming from a compaction…" (IDE 2.5.5, a
 * higher step 2-3 s after the final planner); the July app 3bad8b1e turn writes its lower-step
 * CHECKPOINT 84 after the final planner 87. Every other record after a final planner opens new work
 * (SYSTEM_MESSAGE notices, EPHEMERAL_MESSAGE, a new PLANNER_RESPONSE or USER_INPUT) and is not
 * bookkeeping.
 */
function isAgyBookkeepingRecord(record) {
  return !!record && typeof record === 'object' && record.type === 'CHECKPOINT' && record.source === 'SYSTEM';
}

/** The records without the trailing run (in WRITE order) of bookkeeping records. */
function agyWithoutTrailingBookkeeping(records) {
  if (!Array.isArray(records)) return [];
  let end = records.length;
  while (end > 0 && isAgyBookkeepingRecord(records[end - 1])) end -= 1;
  return records.slice(0, end);
}

module.exports = { agyStepOrderedRecords, isAgyBookkeepingRecord, agyWithoutTrailingBookkeeping };
