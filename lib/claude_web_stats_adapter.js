'use strict';

/*
 * claude_web_stats_adapter.js — serves what the Claude web surfaces and desktop cloud Cowork STATE
 * about effort, model and context (U10/U11) to the live feed:
 *
 *   claude-code-browser     browserChatStore.codeStats(cse)    — the Code history's level records,
 *                           after the session object's own effort (with the model it was set for)
 *   claude-cowork-browser   browserChatStore.coworkStats(cse)  — the Cowork session's level records
 *   claude-cowork-cloud     cloudCowork.stats(cse)             — the cached session's metadata + events
 *   claude-design-browser   the Design snapshot's model_selector.effort (the composer's model control;
 *                           model label bound to the exact selected native chat; no execution slug inferred)
 *
 * Every source is something a store ALREADY holds: this adapter reads no page, no file and no
 * network, and never touches lifecycle. The family reader (lib/live_feed_stats/claude_web.js) turns
 * the records into the normalized stats; the adapter then
 *   - records them for the task (lib/live_feed_stats.js recordTaskStats) — the service serves the
 *     effort for a turn that states none (carriedEffort) and the context as lifecycle.usage. The
 *     reader reads the WHOLE retained record list each time, so a changed reading REPLACES the
 *     task's entry (dropTaskStats first): an effort the reader withholds on a model switch must
 *     not survive in the store beside the new model;
 *   - on the three surfaces whose session events state the model (Code, browser Cowork, cloud
 *     Cowork — the init's model id) appends a primary `meta` level row {model, effort}, at most once
 *     per level per ring turn, so the status line reads `model · effort` and the service sees a model
 *     switch (an effort belongs to the model it was stated with). On Code it follows the feed
 *     adapter's own prompt-time row, which names the session's CONFIGURED model
 *     (lib/browser_code_feed_adapter.js). Design's selected-chat label has its own dated provenance row.
 *     The row carries NO abs_ms on purpose: a clockless row never seeds a ring's t0, so a surface
 *     with no other rows does not grow a turn timer from it. `stats_turn` (the ring turn it was
 *     stated for) keeps the ring's replay dedupe from swallowing the same level in a later turn.
 *
 * Fail-safe (a throwing store or reader states nothing), bounded (one small state per task, LRU),
 * and memoized on the store's own record array, which a store replaces only when it changes.
 * Off switch: ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS=0.
 */

const { statsFor, recordTaskStats, dropTaskStats, platformIdForWatch, taskStats, clearTaskAccountLimitsUsage } = require('./live_feed_stats');
const { CLAUDE_WEB_PLATFORMS } = require('./live_feed_stats/claude_web');
const { bindingKeyForWatch } = require('./live_feed_archive_store');

const MAX_TASKS = 200;
const META_PLATFORMS = new Set(['claude-code-browser', 'claude-cowork-browser', 'claude-cowork-cloud', 'claude-code-desktop-cloud', 'claude-design-browser']);

// A Cowork history record that states a level when the page sends them (lib/browser_cowork.js statsEnvelope): a worker
// init (model and effort), request (token counts) or result (per-model usage).
function coworkHistoryStatesLevels(history) {
  return (Array.isArray(history?.events) ? history.events : []).some(event => event?.source === 'worker'
    && (['assistant', 'result'].includes(event.payload?.type) || event.payload?.type === 'system' && event.payload?.subtype === 'init'));
}

function envOff() {
  return /^(0|false|no|off)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || ''));
}

function createClaudeWebStatsAdapter({ ring, store = null, cloudCowork = null, cloudCode = null } = {}) {
  /** taskId -> { binding, source, sourceKey, stats, levelKey, levelTurnId } */
  const tasks = new Map();
  // taskId -> the stats_revision of the level clear the browser Cowork rule below stands on (Megalist O50). The reading
  // that follows (the switch turned on again) continues after it: restarting at 1 would repeat the row before the clear,
  // which the ring drops as a replay, so the card would keep showing the clear.
  const clearedRevisions = new Map();

  function snapshotFor(wt, tabId) {
    if (!store || typeof store.findSnapshot !== 'function') return null;
    return store.findSnapshot('claude', wt.conversation_id, tabId);
  }

  // The records a platform's store holds for this watch, or null. A store's own array is returned
  // as is (the memo key); a UI readback is rebuilt each time and keyed by its content.
  function sourceFor(platform, wt, taskId) {
    if (platform === 'claude-code-browser') {
      return store && typeof store.codeStats === 'function' ? store.codeStats(wt.conversation_id,wt.tab_id) : null;
    }
    if (platform === 'claude-cowork-browser') {
      return store && typeof store.coworkStats === 'function' ? store.coworkStats(wt.conversation_id) : null;
    }
    if (platform === 'claude-code-desktop-cloud') return wt.source_kind==='claude-code-cloud-native-cache'
      ? cloudCode?.statsForWatch?.(String(taskId),wt)||null : cloudCode?.stats?.(wt.session_id) || null;
    if (platform === 'claude-cowork-cloud') {
      return cloudCowork && typeof cloudCowork.stats === 'function' ? cloudCowork.stats(wt.session_id) : null;
    }
    if (platform === 'claude-design-browser') {
      const snapshot = snapshotFor(wt, wt.tab_id ?? null), selector = snapshot?.model_selector;
      const records = store?.designUsageRecords?.(wt.conversation_id, wt.tab_id) || [];
      if (snapshot?.source_available !== false && selector && (selector.effort || selector.model)) records.push({ kind: 'ui_readback', ...(selector.model ? { model: selector.model,
        model_source: selector.model_source, model_label: selector.model_label } : {}), effort: selector.effort || '',
        stated_at: snapshot.source_observed_at || snapshot.source_last_seen_at || snapshot.updated_at });
      return records.length ? records : null;
    }
    return null;
  }

  function appendLevel(taskId, state, stats) {
    if (typeof ring.ensure !== 'function' || typeof ring.append !== 'function') return 0;
    const turnId = ring.ensure(taskId).turn_id;
    const codeSource = state.platform === 'claude-code-browser' ? JSON.stringify([state.codeOwner?.source_epoch,
      state.codeEpoch,state.codeOwner?.query_id,state.codeOwner?.last_sequence]) : '';
    const key = `${stats.model || ''}\0${stats.effort || ''}\0${stats.effort_cleared === true}\0${codeSource}`;
    if (state.levelKey === key && state.levelTurnId === turnId) return 0;
    const meta = { kind: 'meta', stats_turn: turnId };
    if(state.platform==='claude-code-browser'){
      meta.code_metadata_binding=state.binding;meta.code_metadata_session=state.codeSession;meta.code_metadata_tab_id=state.codeTab;meta.code_metadata_epoch=state.codeEpoch||'';
      if(state.codeOwner){meta.code_metadata_source_epoch=state.codeOwner.source_epoch;meta.code_metadata_query_id=state.codeOwner.query_id;
        meta.code_metadata_sdk_session_id=state.codeOwner.sdk_session_id;meta.code_metadata_last_sequence=state.codeOwner.last_sequence;}
    }
    if (state.platform === 'claude-cowork-cloud') {
      meta.cloud_cowork_stats_source = 'claude-cloud-cowork-stats';
      meta.cloud_cowork_stats_binding = state.binding;
      meta.cloud_cowork_stats_session = state.cloudSession;
      if (stats.stated_at) meta.model_observed_at = stats.stated_at;
    }
    if (state.source?.some(r => r.kind === 'ui_readback' && r.model_source === 'native_composer_label')) meta.design_metadata_binding = state.binding;
    if (stats.model) meta.model = stats.model;
    const source = state.source?.at(-1);
    if (source?.model_source === 'native_composer_label') {
      meta.model_source = source.model_source; meta.model_label = source.model_label;
      meta.model_observed_at = source.stated_at;
    }
    if (stats.effort) meta.effort = stats.effort;
    else if (stats.effort_cleared) meta.effort_cleared = true;
    // low → clear → low are distinct observations even within one ring turn.
    meta.stats_revision = state.levelRevision = (state.levelRevision || 0) + 1;
    const appended = ring.append(taskId, [meta]);
    state.levelKey = key;
    state.levelTurnId = turnId;
    return appended;
  }

  function clearCloudStats(taskId, wt, binding) {
    if (!ring || !wt || platformIdForWatch(wt) !== 'claude-cowork-cloud') return;
    const entry = ring.ensure?.(String(taskId));
    if (!entry) return;
    ring.clearCloudCoworkStatsMetadata?.(String(taskId), {
      source: 'claude-cloud-cowork-stats', binding: binding || bindingKeyForWatch(wt), session_id: wt.session_id,
    }, { ringEntry: entry, turnId: entry.turn_id, current: () => platformIdForWatch(wt) === 'claude-cowork-cloud'
      && bindingKeyForWatch(wt) === (binding || bindingKeyForWatch(wt)) });
  }

  function pump(taskId, wt) {
    try {
      if (!ring || !taskId || !wt) return 0;
      if (envOff()) { clearCloudStats(taskId, wt); dropTaskStats(ring, String(taskId)); tasks.delete(String(taskId)); return 0; }
      const platform = platformIdForWatch(wt);
      if (platform === 'browser-claude') {
        const source = 'claude-browser-message-limit';
        const exact = wt.provider === 'claude' && (!wt.surface || wt.surface === 'chat') && wt.source !== 'ssh'
          && !wt.host && !wt.remote_host && Number.isInteger(wt.tab_id) && wt.tab_id > 0;
        const quota = exact ? store?.claudeLimits?.(wt.conversation_id, wt.tab_id, wt) : null;
        if (!quota?.limits?.length) { clearTaskAccountLimitsUsage(ring, taskId, wt, source); return 0; }
        const previous = taskStats(ring, taskId, wt)?.usage;
        const other = (previous?.limits || []).filter(limit => limit.source !== source);
        const context = previous && (previous.context_used_tokens != null || previous.context_window_tokens != null);
        recordTaskStats(ring, taskId, wt, { usage: { ...(context ? previous : {}),
          limits: [...other, ...quota.limits], source: context ? previous.source : source,
          stated_at: context ? previous.stated_at : quota.stated_at } });
        return 0;
      }
      if (platform === 'claude-code-browser') {
        const source='claude-code-browser-organization-usage',quota=store?.codeUsage?.(wt.conversation_id,wt.tab_id,wt);
        if (!quota?.limits?.length) clearTaskAccountLimitsUsage(ring,taskId,wt,source);
      }
      if (!CLAUDE_WEB_PLATFORMS.includes(platform)) return 0;
      const previous = tasks.get(String(taskId));
      if (previous?.platform === 'claude-cowork-cloud' && previous.binding !== bindingKeyForWatch(wt)) {
        clearCloudStats(taskId, previous.watch, previous.binding); dropTaskStats(ring, String(taskId)); tasks.delete(String(taskId));
      }
      const source = sourceFor(platform, wt, taskId);
      if (!source || !source.length) {
        // Browser Cowork: a session the store holds with no model, effort or token record keeps none on the card (Megalist
        // O50) once the page has stopped sending them: its metadata switch was turned off after this adapter served a
        // reading (lib/browser_cowork.js withdrawMetadata), or, after a restart, it posted records that state them when the
        // switch is on (a worker init, request or result) without them. The level rows this adapter appended stay in the
        // thread as history; the newest one that states a level is followed by a clear, so neither this turn nor a later one
        // carries it. A session the store does not hold (nothing heard from its page since a restart), or holds only records
        // that state no level, says nothing about the switch, so nothing changes then.
        const coworkHistory = platform === 'claude-cowork-browser' && store && typeof store.coworkHistory === 'function'
          ? store.coworkHistory(wt.conversation_id) : null;
        if (coworkHistory && (tasks.has(String(taskId)) || coworkHistoryStatesLevels(coworkHistory))) {
          const id = String(taskId), old = tasks.get(id);
          const latest = [...(ring.threadSnapshot?.(id)?.events || [])].reverse()
            .find(row => row?.kind === 'meta' && !row.agent_id && Number.isInteger(row.stats_revision));
          let revision = latest?.stats_revision;
          if (latest && !(latest.model_cleared === true && latest.effort_cleared === true && !latest.model && !latest.effort)
            && typeof ring.ensure === 'function' && typeof ring.append === 'function') {
            revision = Math.max(old?.levelRevision || 0, latest.stats_revision) + 1;
            ring.append(id, [{ kind: 'meta', stats_turn: ring.ensure(id).turn_id, model_cleared: true, effort_cleared: true,
              stats_revision: revision }]);
          }
          if (Number.isInteger(revision)) {
            clearedRevisions.delete(id); clearedRevisions.set(id, revision);
            while (clearedRevisions.size > MAX_TASKS) clearedRevisions.delete(clearedRevisions.keys().next().value);
          }
          tasks.delete(id);
          dropTaskStats(ring, id);
          return 0;
        }
        if (platform === 'claude-cowork-cloud') clearCloudStats(taskId, wt);
        if(platform==='claude-code-browser')ring.clearCodeSourceMetadata?.(String(taskId),{conversation_id:wt.conversation_id,tab_id:wt.tab_id,binding:bindingKeyForWatch(wt)});
        if (['claude-code-browser', 'claude-code-desktop-cloud', 'claude-cowork-cloud', 'claude-design-browser'].includes(platform)) {
          const old = tasks.get(String(taskId));
          if (platform === 'claude-design-browser' && old) {
            const latest = [...(ring.snapshot(String(taskId), null).events || [])].reverse()
              .find(row => row.kind === 'meta' && (row.model || row.model_cleared));
            if (latest?.design_metadata_binding === old.binding || !latest?.design_metadata_binding && latest?.model_source === 'native_composer_label') {
              ring.append(String(taskId), [{ kind: 'meta', model_cleared: true, effort_cleared: true,
                design_metadata_binding: old.binding, stats_revision: (old.levelRevision || 0) + 1 }]);
            }
          }
          tasks.delete(String(taskId));
          dropTaskStats(ring, String(taskId));
          if(platform==='claude-code-browser'){const quota=store?.codeUsage?.(wt.conversation_id,wt.tab_id,wt);if(quota?.limits?.length)recordTaskStats(ring,taskId,wt,{usage:{limits:quota.limits,source:quota.source,stated_at:quota.stated_at}});}
        }
        return 0;
      }
      const id = String(taskId);
      const binding = bindingKeyForWatch(wt);
      let state = tasks.get(id);
      if (!state || state.binding !== binding) {
        state = { binding, platform, watch: { ...wt }, cloudSession: wt.session_id,codeSession:wt.conversation_id,codeTab:wt.tab_id,codeEpoch:platform==='claude-code-browser'?snapshotFor(wt,wt.tab_id)?.metadata_source_epoch:null,source: null, sourceKey: '', stats: null, levelKey: null, levelTurnId: null, lastLevel: null,
          ...(clearedRevisions.has(id) ? { levelRevision: clearedRevisions.get(id) } : {}) };
        clearedRevisions.delete(id);
      }
      if(platform==='claude-code-browser'){
        state.codeOwner=store?.codeMetadataOwner?.(wt.conversation_id,wt.tab_id)||null;
        state.codeEpoch=state.codeOwner?.metadata_source_epoch||snapshotFor(wt,wt.tab_id)?.metadata_source_epoch||null;
      }
      const sourceKey = Object.isFrozen(source) ? '' : JSON.stringify(source);
      if (state.source !== source && (!sourceKey || state.sourceKey !== sourceKey)) {
        state.source = source;
        state.sourceKey = sourceKey;
        // A UI readback is one reading, not a history: the last one that stated an effort goes in
        // front of it, so "same model, no effort word" keeps that effort and a switch ends it.
        const records = platform !== 'claude-design-browser' && sourceKey && state.lastLevel ? [state.lastLevel, ...source] : source;
        state.stats = statsFor(wt, records, { reader: 'claude-web' });
        if (sourceKey) {
          const current = source[source.length - 1];
          if (current && current.effort) state.lastLevel = current;
        }
        dropTaskStats(ring, id); // the new reading replaces the old one whole (see the header)
      }
      tasks.delete(id); // LRU touch
      tasks.set(id, state);
      while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value);
      let stats = state.stats;
      if (platform === 'claude-code-browser') {
        const quota=store?.codeUsage?.(wt.conversation_id,wt.tab_id,wt),source='claude-code-browser-organization-usage';
        const previous=taskStats(ring,id,wt)?.usage;
        const other=(stats?.usage?.limits || previous?.limits || []).filter(l=>l.source!==source);
        if(quota?.limits?.length)stats={...(stats||{}),usage:{...(stats?.usage||{}),limits:[...other,...quota.limits],
          source:stats?.usage?.source||source,stated_at:stats?.usage?.stated_at||quota.stated_at}};
      }
      if (!stats) return 0;
      recordTaskStats(ring, id, wt, stats);
      if (platform === 'claude-design-browser' && !stats.model && state.levelKey && state.levelKey !== 'cleared') {
        ring.append(id, [{ kind: 'meta', model_cleared: true, effort_cleared: true, stats_revision: (state.levelRevision || 0) + 1 }]);
        state.levelKey = 'cleared';
      }
      if (META_PLATFORMS.has(platform) && (platform !== 'claude-design-browser' || stats.model) && (stats.model || stats.effort || stats.effort_cleared)) return appendLevel(id, state, stats);
      return 0;
    } catch {
      return 0; // fail safe: a level reader never breaks a task's feed
    }
  }

  return { pump, _tasks: tasks };
}

module.exports = { createClaudeWebStatsAdapter, META_PLATFORMS };
