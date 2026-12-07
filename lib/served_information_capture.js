'use strict';
const {nativeVersion:pluginContextVersion,digest:pluginContextDigest}=require('./claude_plugin_context_source_identity');

const { isDeepStrictEqual } = require('node:util');

const SERVED_INFORMATION_CAPTURE_VERSION = 1;
const SERVED_INFORMATION_ACTIVATION_DATE = '2026-10-02';
const CLAUDE_CLI_PARENT_PHASES_KEY = 'claude_cli_parent_tool_phases';
const DEFAULT_MAX_AGE_MS = 30_000;
const NATIVE_CLOCK_ORDER = 'native-clock-order';
const PHASES = new Set(['link', 'working', 'terminal']);
const CHANNELS = new Set(['production-endpoint', 'native-ui']);
const BINDING_KEYS = ['task_id', 'host', 'session_id', 'turn_id'];
const HISTORICAL_ORGANIZATION_FIELDS = Object.freeze(['source','session_id','source_epoch','stated_at','context_stated_at','windows','extra_usage','historical','history_only','current_active_app_verified','billing_account_verified','execution_account_verified','lifecycle_available']);
// Dated visible app metadata has no independently verified account identity.
const VISIBLE_APP_SUMMARY_BINDING = 'unverified-visible-app-summary';
const VISIBLE_APP_SUMMARY_SUBSET = 'visible-app-quota-snapshot';
const VISIBLE_APP_SUMMARY_FIELDS = Object.freeze(['source','session_id','source_epoch','source_observed_at','observation_clock','native_reported_at_present','panel_visible','session_percent','session_reset_literal','weekly_all_percent','weekly_all_reset_literal','weekly_model_label','weekly_model_percent','weekly_model_reset_literal','plan_label','credits_literal','historical','history_only','lifecycle_available','current_app_account_verified','billing_account_verified','execution_account_verified']);
const VISIBLE_APP_SUMMARY_FACTS = Object.freeze(['source_local','metadata_enabled','own_actual_Code_Task_watch_selected','own_native_visible_panel_required_literals_exercised','own_qualified_native_App_AX_acquisition_exercised']);
function visibleAppSummaryContractValid(fields, future) {
  return Array.isArray(fields) && fields.length === VISIBLE_APP_SUMMARY_FIELDS.length
    && new Set(fields).size === fields.length && VISIBLE_APP_SUMMARY_FIELDS.every(k=>fields.includes(k))
    && future && future.phase === 'any' && Number.isFinite(future.max_age_ms) && future.max_age_ms >= 0 && future.max_age_ms <= 30000
    && /^\d{4}-\d{2}-\d{2}$/.test(future.activation_date || '') && Number.isFinite(timestamp(future.activation_date))
    && future.activation_date >= '2026-10-07'
    && future.conditions && Object.keys(future.conditions).length === VISIBLE_APP_SUMMARY_FACTS.length
    && VISIBLE_APP_SUMMARY_FACTS.every(k=>future.conditions[k]?.type === 'boolean' && future.conditions[k].equals === true);
}
function visibleAppSummaryValueValid(v, binding) {
  if (!v || Object.getPrototypeOf(v) !== Object.prototype || Object.keys(v).length !== VISIBLE_APP_SUMMARY_FIELDS.length
    || !VISIBLE_APP_SUMMARY_FIELDS.every(k=>Object.hasOwn(v,k))
    || v.source !== 'native-claude-code-cloud-visible-quota' || v.session_id !== binding.session_id || v.source_epoch !== binding.source_epoch
    || v.historical !== true || v.history_only !== true || v.panel_visible !== true || v.native_reported_at_present !== false
    || ['lifecycle_available','current_app_account_verified','billing_account_verified','execution_account_verified'].some(k=>v[k]!==false)
    || v.observation_clock !== 'native-AX-read-start' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v.source_observed_at || '')
    || !Number.isFinite(timestamp(v.source_observed_at)) || new Date(timestamp(v.source_observed_at)).toISOString() !== v.source_observed_at
    || ['session_percent','weekly_all_percent','weekly_model_percent'].some(k=>typeof v[k]!=='number'||!Number.isInteger(v[k])||v[k]<0||v[k]>100)) return false;
  const reset = /^Resets (?:in \d{1,3} (?:days?|hr|min)(?: \d{1,3} (?:days?|hr|min)){0,2}|(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:1[0-2]|[1-9]):[0-5]\d [AP]M)$/;
  return ['session_reset_literal','weekly_all_reset_literal','weekly_model_reset_literal'].every(k=>typeof v[k]==='string'&&v[k].length<=128&&reset.test(v[k]))
    && typeof v.weekly_model_label==='string' && /^[A-Za-z0-9][A-Za-z0-9 .()_-]{0,79}$/.test(v.weekly_model_label) && v.weekly_model_label !== 'all models'
    && typeof v.plan_label==='string' && v.plan_label.length<=100 && /^(?:Free|Pro|Team|Enterprise|Max(?: \([1-9][0-9]*x\))?)$/.test(v.plan_label)
    && typeof v.credits_literal==='string' && v.credits_literal.length<=128 && /^\$\d{1,3}(?:,\d{3})*\.\d{2} of \$\d{1,3}(?:,\d{3})*\.\d{2}$/.test(v.credits_literal);
}
// Narrow historical native window contract; this pure mapping does not grant source authority.
const PLUGIN_WINDOW_BINDING = 'prepared-local-plugin-historical-window';
const PLUGIN_WINDOW_FIELDS = Object.freeze(['source','source_key','source_epoch','session_id','query_id','query_sha256','model','context_window_tokens','native_version','native_sha256','native_result_observed_at_ms','source_observed_at','source_clock','metadata_enabled','source_available','history_only','native_producer_current','current_context_usage','lifecycle_available']);
const PLUGIN_WINDOW_FACTS = Object.freeze(['source_local','metadata_enabled','SourceInstalled','native_own_plugin_modelUsage_window_exercised']);
const PLUGIN_WINDOW_HEADER_CONTAINERS = Object.freeze(['watchlink','watchtracking','pausedwatchtracking','completedwatchtracking','cursortracking','owner','nativeowner','binding','provenance','metadata','nativemetadata','sourcemetadata','externalmetadata','identity','attribution','headers']);
function pluginWindowContractValid(fields,future) {
  return Array.isArray(fields) && fields.length===PLUGIN_WINDOW_FIELDS.length && new Set(fields).size===fields.length
    && PLUGIN_WINDOW_FIELDS.every(k=>fields.includes(k)) && future?.phase==='terminal'
    && Number.isFinite(future.max_age_ms) && future.max_age_ms>=0 && future.max_age_ms<=30000
    && /^\d{4}-\d{2}-\d{2}$/.test(future.activation_date||'') && Number.isFinite(timestamp(future.activation_date)) && future.activation_date>='2026-10-07'
    && future.conditions && Object.keys(future.conditions).length===PLUGIN_WINDOW_FACTS.length
    && PLUGIN_WINDOW_FACTS.every(k=>future.conditions[k]?.type==='boolean' && future.conditions[k].equals===true);
}
function pluginWindowValueValid(v,b) {
  const hash=x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x), uuid=x=>typeof x==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(x);
  return v && Object.getPrototypeOf(v)===Object.prototype && Object.keys(v).length===PLUGIN_WINDOW_FIELDS.length && PLUGIN_WINDOW_FIELDS.every(k=>Object.hasOwn(v,k))
    && b?.host==='local' && uuid(v.session_id) && v.session_id===b.session_id && uuid(v.query_id) && v.query_id===b.native_query_id
    && v.model===b.model && typeof v.model==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v.model)
    && v.source_epoch===b.source_epoch && hash(v.source_epoch) && hash(v.source_key) && hash(v.query_sha256) && hash(b.watch_binding_sha256)
    && v.source==='claude-plugin-recorded-sdk-turn-end-window' && pluginContextVersion(v.native_version) && pluginContextDigest(v.native_sha256)
    && Number.isSafeInteger(v.context_window_tokens) && v.context_window_tokens>0
    && Number.isFinite(v.native_result_observed_at_ms) && v.native_result_observed_at_ms>=0
    && Number.isFinite(timestamp(v.source_observed_at)) && new Date(timestamp(v.source_observed_at)).toISOString()===v.source_observed_at
    && Math.trunc(v.native_result_observed_at_ms)===timestamp(v.source_observed_at) && v.source_clock==='native-wrapper-frame-observation'
    && v.metadata_enabled===true && v.source_available===true && v.history_only===true
    && v.native_producer_current===false && v.current_context_usage===false && v.lifecycle_available===false;
}
function pluginWindowLocalHeaders(rec,binding) {
  const hosts=new Set(['host','hostname','remotehost','sourcehost','originhost','executionhost','sshtarget','sshhost','hostid','remotehostid','sourcehostid','originhostid','executionhostid']);
  const lists=new Set(['hosts','hostnames','hostids','remotehosts','remotehostids','sourcehosts','sourcehostids','originhosts','originhostids','executionhosts','executionhostids']);
  const containers=new Set(PLUGIN_WINDOW_HEADER_CONTAINERS);
  const local=x=>x===null||x===''||x==='local'||x==='localhost'||x==='127.0.0.1';let nodes=0;const seen=new Set();
  function localList(x){if(!Array.isArray(x)||require('node:util').types.isProxy(x))return false;const ds=Object.getOwnPropertyDescriptors(x),length=ds.length.value;
    return length>0&&length<=64&&Reflect.ownKeys(ds).length===length+1&&Array.from({length},(_,i)=>ds[i]).every(d=>d&&Object.hasOwn(d,'value')&&local(d.value));}
  function visit(o,d) {
    if(!o||typeof o!=='object'||require('node:util').types.isProxy(o)||++nodes>512||d>8||seen.has(o)||!Array.isArray(o)&&![Object.prototype,null].includes(Object.getPrototypeOf(o)))return false;
    if(Array.isArray(o)&&o.length>64)return false;seen.add(o);
    for(const key of Reflect.ownKeys(o)) {
      if(Array.isArray(o)&&key==='length')continue;if(typeof key!=='string')return false;
      const ds=Object.getOwnPropertyDescriptor(o,key);if(!ds||!Object.hasOwn(ds,'value'))return false;const x=ds.value,k=key.toLowerCase().replace(/[_-]/g,'');
      if(hosts.has(k)&&!local(x)||['source','executionsource','originsource'].includes(k)&&x!=='local'
        ||['executionkind','executionmode','executionroute','sourcekind'].includes(k)&&![null,'','local'].includes(x)
        ||['sourceenabled','sourceavailable','metadataenabled','metadataallowed','metadataconsent'].includes(k)&&x!==true
        ||['sourcerefused','collectionrefused','partial','truncated'].includes(k)&&x!==false)return false;
      if(lists.has(k)&&!localList(x))return false;
      if((Array.isArray(o)||containers.has(k))&&x!=null&&typeof x==='object'&&!visit(x,d+1))return false;
    }
    seen.delete(o);return true;
  }
  try{const w=rec.watch_link,{aliases,dataSignature,watchSignature}=require('./claude_plugin_context_window_protocol');return rec.source==='local'&&visit(rec,0)&&w&&w.kind==='ide_agent'&&w.provider==='claude'
    &&['plugin','vscode','claude-code-plugin'].includes(w.surface)&&w.source==='local'&&w.session_id===binding?.session_id
    &&require('node:crypto').createHash('sha256').update(watchSignature(w)).digest('hex')===binding.watch_binding_sha256&&aliases(w,{sessionId:binding.session_id,queryId:binding.native_query_id,epoch:binding.source_epoch});}catch{return false;}
}
function projectClaudePluginHistoricalWindow(report,{task,watch,observedAt,feedRow,nativeQuery}={}) {
  try {
    const {dataSignature,aliases,watchSignature}=require('./claude_plugin_context_window_protocol'),crypto=require('node:crypto');
    if(!report||!task||!watch||typeof task.id!=='string'||report.task_id!==task.id
      || (task.watch_tracking||task.cursor_tracking||task.paused_watch_tracking||(task.watch_finished?task.completed_watch_tracking:null)||(task.completed_watch_tracking?.clear_cancelled?task.completed_watch_tracking:null))!==watch
      || watch.kind!=='ide_agent'||watch.provider!=='claude'||!['plugin','vscode','claude-code-plugin'].includes(watch.surface)
      || watch.source!=='local'||watch.execution_mode==='cloud'||report.watch_binding!==watchSignature(watch)
      || !aliases(watch,{sessionId:report.session_id,queryId:report.query_id,epoch:report.source_epoch})
      || !Number.isFinite(timestamp(observedAt)) || !Number.isFinite(timestamp(report.source_checked_at))
      || timestamp(report.source_checked_at)>timestamp(observedAt) || !Number.isFinite(report.view_lease_expires_at_ms)
      || report.view_lease_expires_at_ms<=timestamp(observedAt) || report.view_lease_expires_at_ms>timestamp(report.source_checked_at)+75000) return null;
    const binding={task_id:task.id,host:'local',session_id:watch.session_id,turn_id:'0',native_query_id:report.query_id,model:report.model,source_epoch:report.source_epoch,
      watch_binding_sha256:crypto.createHash('sha256').update(watchSignature(watch)).digest('hex')};
    if(!pluginWindowLocalHeaders({source:'local',watch_link:watch},binding))return null;
    // Historical standalone captures used turn 0. New combined captures must
    // join the actual current feed prompt to the independently read native USER,
    // whose promptId and UUID are different identifiers. Never move an old query
    // to a later feed turn merely because the session/model still match.
    if(feedRow!==undefined||nativeQuery!==undefined) {
      const prompts=Array.isArray(feedRow?.events)?feedRow.events.filter(e=>e?.kind==='prompt'&&!e.agent_id):[];
      if(!feedRow||!nativeQuery||feedRow.task_id!==task.id||feedRow.session_key!==watch.session_id
        || !pluginWindowLocalHeaders({source:'local',watch_link:watch,provenance:feedRow},binding)
        || feedRow.provider!=='claude'||!['plugin','vscode','claude-code-plugin'].includes(feedRow.surface)
        || feedRow.state!=='done'||!Number.isSafeInteger(feedRow.turn_id)||feedRow.turn_id<1
        || !['','local'].includes(feedRow.watch_execution_mode)||feedRow.watch_linked_at!==watch.linked_at
        || feedRow.watch_binding_sha256!==crypto.createHash('sha256').update(require('./live_feed_archive_store').bindingKeyForWatch(watch)).digest('hex')
        || !isDeepStrictEqual(feedRow.retained_claude_plugin_context_window,report)
        || nativeQuery.session_id!==report.session_id||nativeQuery.query_id!==report.query_id
        || nativeQuery.query_sha256!==report.query_sha256||nativeQuery.model!==report.model
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(nativeQuery.prompt_id||'')
        || prompts.length!==1||prompts[0].prompt_origin!=='human'||prompts[0].native_prompt_id!==nativeQuery.prompt_id) return null;
      binding.turn_id=String(feedRow.turn_id);
    }
    const value=Object.fromEntries(PLUGIN_WINDOW_FIELDS.map(k=>[k,report[k]]));
    return pluginWindowValueValid(value,binding) && value.native_result_observed_at_ms<=timestamp(report.source_checked_at) ? {binding,value} : null;
  } catch { return null; }
}
function safeSubsetId(id) { return typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id) && !['legacy','constructor','prototype'].includes(id); }
function servedInformationSlotKey(row) {
  if (!row || !nonempty(row.field_id)) throw new TypeError('invalid field slot');
  if (!Object.hasOwn(row,'subset_id')) return row.field_id;
  if (!safeSubsetId(row.subset_id)) throw new TypeError('invalid subset_id');
  return JSON.stringify([row.field_id,row.subset_id]);
}
function slotIdentity(row) { return {field_id:row.field_id,...Object.hasOwn(row,'subset_id')?{subset_id:row.subset_id}:{}}; }
function sameSlot(a,b) { return a?.field_id === b?.field_id && Object.hasOwn(a,'subset_id') === Object.hasOwn(b,'subset_id') && a.subset_id === b.subset_id; }
function organizationValueValid(v,binding) {
  if (!v || v.source !== 'native-claude-app-organization-usage' || v.session_id !== binding.session_id
    || v.source_epoch !== binding.source_epoch || v.historical !== true || v.history_only !== true
    || ['current_active_app_verified','billing_account_verified','execution_account_verified','lifecycle_available'].some(k=>v[k]!==false)
    || Object.hasOwn(v,'account_id') || !Number.isFinite(Date.parse(v.stated_at))
    || new Date(Date.parse(v.stated_at)).toUTCString() !== v.stated_at || !Number.isFinite(timestamp(v.context_stated_at))
    || !Array.isArray(v.windows) || !v.windows.length || v.windows.length>100) return false;
  const kinds=new Set();
  for (const w of v.windows) {
    if (!w || !['session','weekly_all','weekly_scoped'].includes(w.kind) || kinds.has(w.kind+'|'+(w.model_display_name || ''))
      || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent) || w.used_percent<0 || w.used_percent>100
      || !Number.isFinite(timestamp(w.resets_at)) || (w.model_display_name != null && !nonempty(w.model_display_name))) return false;
    if (w.kind === 'weekly_scoped' ? !nonempty(w.model_display_name) : w.model_display_name != null) return false;
    kinds.add(w.kind+'|'+(w.model_display_name || ''));
  }
  const x=v.extra_usage;
  return x===null || (!!x && typeof x.enabled==='boolean' && x.currency==='USD' && x.decimal_places===2
    && ['used_credits_raw','monthly_limit_raw'].every(k=>Number.isSafeInteger(x[k])&&x[k]>=0)
    && x.used_amount===x.used_credits_raw/100 && x.monthly_limit_amount===x.monthly_limit_raw/100);
}

/*
 * Pure future-recording seam; it performs no provider, file or endpoint reads.
 *
 * createServedInformationCapture({ capturedAt, witnesses, temporalBinding? }) returns the payload
 * stored as recording.served_information_capture. Each witness is:
 *   { field_id, native: { evidence_kind:'native', independent:true, source,
 *       binding, observed_at, phase, value },
 *     served: { evidence_kind:'served', channel:'production-endpoint'|'native-ui',
 *       source, binding, observed_at, phase, value } }
 * Source names identify the independent native checkpoint and production serving
 * path, rather than two labels for the same replayed adapter. Native binding may
 * be an independently established native-session -> Orchestra-task/watch join.
 *
 * gradeServedInformationCapture(recording, options) takes an explicit catalog
 * decision list, avoiding a dependency on the coverage checker. Decisions use:
 *   { field_id, disposition:'verified-served', scope:'ordinary'|'child',
 *     phase:'link'|'working'|'terminal'|'any', requires_account?:boolean,
 *     conditions?:{ key:{ type:'boolean'|'string'|'number', equals:value } },
 *     max_age_ms?:number, activation_date?:'YYYY-MM-DD' }
 * options: { decisions, binding, scenario:{child:boolean,terminal:boolean},
 *            conditions, maxAgeMs? }. Binding includes task_id, host, session_id,
 * turn_id, plus child_id/account_id for relevant claims. Conditions are actual
 * typed capture facts, not missing-value or native-absence exceptions.
 * temporalBinding:'native-clock-order' binds each original native observation to
 * its actual served counterpart by native <= served <= capture, without a read
 * deadline. It grants no source currentness, lease renewal or phase authority.
 * Captures without the marker keep their historical max_age_ms behavior.
 *
 * New recordings require witnesses for each relevant verified decision. Before
 * activation an unchanged recording skips. An explicit version-1 capture opts
 * into this contract even on an older date; it cannot use a malformed date to
 * bypass grading. Other old bank contracts do not activate this seam.
 * Terminal-only/child/opted-out fields skip only on explicit typed facts. This
 * helper grades representative field witnesses; mechanism/tool-span grading
 * still owns the scenario's remaining checks.
 */

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return NaN;
  return Date.parse(value);
}

function nativeObservationInOrder(nativeAt, servedAt, maxAgeMs, nativeClockOrder) {
  return Number.isFinite(nativeAt) && Number.isFinite(servedAt) && nativeAt<=servedAt
    && (nativeClockOrder || servedAt-nativeAt<=maxAgeMs);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function jsonValue(value, allowEmpty = false, seen = new Set()) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') {
    return allowEmpty || (nonempty(value) && !/^(?:\[redacted(?::[^\]]*)?\]|<redacted>|redacted|unknown|undefined|null|n\/?a|pending|placeholder)$/i.test(value.trim()));
  }
  if (value === null) return allowEmpty;
  if (typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    const valid = (allowEmpty || value.length > 0) && value.every(v => jsonValue(v, allowEmpty, seen));
    seen.delete(value);
    return valid;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const valid = (allowEmpty || Object.keys(value).length > 0) && Object.values(value).every(v => jsonValue(v, allowEmpty, seen));
  seen.delete(value);
  return valid;
}

function cloneJson(value) {
  // Capture payloads stay JSON-safe. Validation of claims happens at grading.
  if (!jsonValue(value, true)) throw new TypeError('capture witnesses must be finite JSON values');
  return JSON.parse(JSON.stringify(value));
}

function createServedInformationCapture({ capturedAt, witnesses = [], temporalBinding } = {}) {
  if (!Number.isFinite(timestamp(capturedAt))) throw new TypeError('capturedAt must be an ISO timestamp');
  if (!Array.isArray(witnesses)) throw new TypeError('witnesses must be an array');
  if (temporalBinding !== undefined && temporalBinding !== NATIVE_CLOCK_ORDER) throw new TypeError('unsupported temporal binding');
  return {
    contract_version: SERVED_INFORMATION_CAPTURE_VERSION,
    activation_date: SERVED_INFORMATION_ACTIVATION_DATE,
    captured_at: capturedAt,
    ...(temporalBinding === undefined ? {} : { temporal_binding: temporalBinding }),
    witnesses: cloneJson(witnesses),
  };
}

function result(checks, reason) {
  // A successful pending comparison is useful qualification, but cannot bank
  // as verified evidence until the catalog adopts actual native/served proof.
  checks = checks.map(check => check.disposition === 'pending' && check.status === 'pass'
    ? {...check, status:'fail', qualification_status:'pass', reasons:['prospective-claim-not-verified']} : check);
  const failures = checks.filter(check => check.status === 'fail');
  const skips = checks.filter(check => check.status === 'skip');
  return {
    status: failures.length ? 'fail' : checks.some(check => check.status === 'pass') ? 'pass' : 'skip',
    contract_version: SERVED_INFORMATION_CAPTURE_VERSION,
    activation_date: SERVED_INFORMATION_ACTIVATION_DATE,
    ...(reason ? { reason } : {}), checks, failures, skips,
  };
}

function conditionErrors(decision, conditions) {
  if (decision.conditions == null) return { errors: [], inactive: false };
  if (typeof decision.conditions !== 'object' || Array.isArray(decision.conditions)) return { errors: ['invalid-condition-contract'], inactive: false };
  const errors = [];
  let inactive = false;
  for (const [key, rule] of Object.entries(decision.conditions)) {
    if (!rule || !['boolean', 'string', 'number'].includes(rule.type) || typeof rule.equals !== rule.type
      || (rule.type === 'number' && !Number.isFinite(rule.equals))) {
      errors.push(`invalid-condition-contract:${key}`);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(conditions, key) || typeof conditions[key] !== rule.type
      || (rule.type === 'number' && !Number.isFinite(conditions[key]))) errors.push(`missing-or-invalid-condition:${key}`);
    else if (!isDeepStrictEqual(conditions[key], rule.equals)) inactive = true;
  }
  return { errors, inactive };
}

// A field graded at phase 'link' is a fact of the LINK turn: the read made when the task was bound. A flow whose link turn
// never reaches the witnessed Done (a cancelled link turn, then a follow-up) keeps that read on its own turn. So a link
// field's binding may differ from the recording's binding in turn_id alone — same task, host and session — and only a
// witness that is phase 'link' on both sides may use it. A phase-neutral typed
// field can also use a Link turn when its private source verifier proves the
// original registered Link publication. Every other field keeps the one-turn rule.
function bindingInScope(value, base, decision, privateLinkVerification = false) {
  if (BINDING_KEYS.every(key => nonempty(value?.[key]) && value[key] === base?.[key])) return true;
  return nonempty(value?.turn_id)
    && BINDING_KEYS.every(key => key === 'turn_id' || (nonempty(value?.[key]) && value[key] === base?.[key]))
    && (decision?.phase === 'link' || privateLinkVerification);
}

function witnessErrors(witness, decision, binding, capturedAt, maxAgeMs, recording, cicSdkWitnessVerifier, nativeClockOrder, requireLinkPublication) {
  const errors = [];
  const native = witness.native;
  const served = witness.served;
  if (!native || native.evidence_kind !== 'native' || native.independent !== true) errors.push('independent-native-checkpoint-required');
  if (!served || served.evidence_kind !== 'served' || !CHANNELS.has(served.channel)) errors.push('actual-serving-counterpart-required');
  if (!native || !served) return errors;
  if(decision.cic_sdk_metadata_binding!=null){
    // Runtime knows only the schema. The private ordinary grader supplies a
    // nonserialized verifier after actual source replay; JSON cannot mint one.
    if(typeof cicSdkWitnessVerifier!=='function')errors.push('CIC-SDK-private-source-verifier-required');
    else try{const problems=cicSdkWitnessVerifier(recording,witness,decision.subset_id,{requireLinkPublication});if(!Array.isArray(problems)||problems.some(v=>typeof v!=='string'))errors.push('invalid-CIC-SDK-private-verifier-result');else errors.push(...problems);}
    catch{errors.push('invalid-CIC-SDK-private-source-verification');}
  }
  if (decision.required_native_fields) {
    for (const key of decision.required_native_fields) {
      if (!native.value || typeof native.value !== 'object' || Array.isArray(native.value)
        || !Object.hasOwn(native.value, key) || !served.value || typeof served.value !== 'object'
        || Array.isArray(served.value) || !Object.hasOwn(served.value, key)) errors.push(`verified-subset-field-required:${key}`);
    }
  }
  // A sanitized capture keeps each named key as a digest and pseudonymous bindings: the literal worker-query
  // binding and values were enforced on the raw recording before promotion, and digest equality remains.
  if(decision.account_binding==='unverified-browser-cowork-worker-query'&&recording?.served_information_capture?.privacy!=='value-digests') {
    const c=require('./browser_cowork_quota_capture_contract');
    if(!c.bindingValid(binding,capturedAt)||!c.valueValid(native.value,binding,timestamp(native.observed_at),decision.surface)||!c.valueValid(served.value,binding,timestamp(served.observed_at),decision.surface))errors.push('browser-Cowork-worker-source-binding-required');
  }
  if (decision.account_binding === 'unverified-cloud-worker-query') {
    if (binding.host !== 'local' || binding.account_id != null || native.binding?.account_id != null || served.binding?.account_id != null) errors.push('worker-query-must-not-claim-account');
    if (!/^cse_[A-Za-z0-9]{1,160}$/.test(binding.native_session_id || '') || !/^session_[A-Za-z0-9]{1,160}$/.test(binding.frontend_session_id || '')
      || typeof binding.sdk_session_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(binding.sdk_session_id) || !/^[a-f0-9]{64}$/.test(binding.source_epoch || '')) errors.push('expected-worker-source-tuple-required');
    for (const value of [native.value, served.value]) {
      if (!value || value.execution_account_verified !== false || value.current_account_limits !== false
        || ['native_session_id','frontend_session_id','sdk_session_id','source_epoch'].some(k => value[k] !== binding[k])
        || value.query_id !== binding.turn_id || !/^(?:cse_|session_)[A-Za-z0-9]{1,160}$/.test(binding.session_id || '')
        || (value.native_session_id !== binding.session_id && value.frontend_session_id !== binding.session_id)
        || typeof value.sdk_session_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value.sdk_session_id)
        || !/^[a-f0-9]{64}$/.test(value.source_epoch || '') || !Number.isFinite(timestamp(value.stated_at))
        || !Array.isArray(value.limits) || !value.limits.length) errors.push('unverified-worker-query-source-binding-required');
    }
  }
  if (decision.account_binding === 'unverified-historical-organization-report') {
    if (binding.host !== 'local' || [binding,native.binding,served.binding].some(b=>b?.account_id != null)
      || !/^cse_[A-Za-z0-9]{1,160}$/.test(binding.session_id || '') || !/^[a-f0-9]{64}$/.test(binding.source_epoch || '')
      || !organizationValueValid(native.value,binding) || !organizationValueValid(served.value,binding)) errors.push('historical-organization-source-binding-required');
  }
  if (decision.account_binding === VISIBLE_APP_SUMMARY_BINDING) {
    const keys=[...BINDING_KEYS,'source_epoch'];
    if (binding.host !== 'local' || !/^session_[A-Za-z0-9]{1,160}$/.test(binding.session_id || '') || !/^[a-f0-9]{64}$/.test(binding.source_epoch || '')
      || [binding,native.binding,served.binding].some(b=>!b || Object.keys(b).length!==keys.length || Object.keys(b).some(k=>!keys.includes(k)))
      || !visibleAppSummaryValueValid(native.value,binding) || !visibleAppSummaryValueValid(served.value,binding)) errors.push('visible-app-summary-source-binding-required');
    const sourceAt=timestamp(native.value?.source_observed_at), nativeAt=timestamp(native.observed_at), servedAt=timestamp(served.observed_at);
    if (!Number.isFinite(sourceAt) || sourceAt>nativeAt || servedAt-sourceAt>=75000) errors.push('visible-app-summary-observation-expired-or-future');
  }
  if (decision.context_window_binding === PLUGIN_WINDOW_BINDING) {
    const keys=[...BINDING_KEYS,'native_query_id','model','source_epoch','watch_binding_sha256'];
    if ([binding,native.binding,served.binding].some(b=>!b||Object.keys(b).length!==keys.length||Object.keys(b).some(k=>!keys.includes(k)))
      || !pluginWindowValueValid(native.value,binding)||!pluginWindowValueValid(served.value,binding)) errors.push('prepared-plugin-window-source-binding-required');
    if (timestamp(native.value?.source_observed_at)>timestamp(native.observed_at)) errors.push('prepared-plugin-window-native-date-future');
  }
  if(decision.browser_cowork_permission_body_binding!=null){const b=require('./browser_cowork_permission_body_capture_contract');if(!b.valueValid(native.value,binding)||!b.valueValid(served.value,binding))errors.push('browser-cowork-request-body-native-binding-required');}
  if (decision.current_permission_body_binding != null) {
    const body=require('./claude_cloud_current_permission_body_capture_contract');
    if (!body.valueValid(native.value,binding,timestamp(native.observed_at),decision.surface) || !body.valueValid(served.value,binding,timestamp(served.observed_at),decision.surface)) errors.push('current-request-body-source-binding-required');
  }
  if (!nonempty(native.source) || !nonempty(served.source) || native.source === served.source) errors.push('independent-source-paths-required');
  const required = [...BINDING_KEYS];
  if (decision.scope === 'child') required.push('child_id');
  if (decision.requires_account) required.push('account_id');
  if (decision.account_binding === 'unverified-cloud-worker-query') required.push('native_session_id','frontend_session_id','sdk_session_id','source_epoch');
  if (decision.account_binding === 'unverified-historical-organization-report' || decision.account_binding === VISIBLE_APP_SUMMARY_BINDING) required.push('source_epoch');
  for (const key of new Set([...required, ...Object.keys(binding)])) {
    if (required.includes(key) && !nonempty(binding[key])) errors.push(`expected-binding-required:${key}`);
    if (!isDeepStrictEqual(native.binding?.[key], binding[key]) || !isDeepStrictEqual(served.binding?.[key], binding[key])) errors.push(`binding-mismatch:${key}`);
  }
  // Unexpected child/account identity is meaningful even if the caller omitted it.
  for (const key of ['child_id', 'account_id']) {
    if (!isDeepStrictEqual(native.binding?.[key], served.binding?.[key])
      || (!Object.prototype.hasOwnProperty.call(binding, key) && (native.binding?.[key] != null || served.binding?.[key] != null))) errors.push(`binding-mismatch:${key}`);
  }
  const ordinaryValue = value => decision.account_binding==='unverified-browser-cowork-worker-query'
    && require('./browser_cowork_quota_capture_contract').valueValid(value,binding,undefined,decision.surface) ? jsonValue(value,true) : decision.current_permission_body_binding === 'own-current-native-permission-request-body'
    && require('./claude_cloud_current_permission_body_capture_contract').valueValid(value,binding,undefined,decision.surface) ? jsonValue(value,true) : decision.account_binding === 'unverified-historical-organization-report'
    && value?.extra_usage === null ? jsonValue({...value,extra_usage:'native-explicit-null'}) : jsonValue(value);
  if (!ordinaryValue(native.value) || !ordinaryValue(served.value)) errors.push('empty-or-placeholder-value');
  else if (!isDeepStrictEqual(native.value, served.value)) errors.push('value-mismatch');
  const nativeAt = timestamp(native.observed_at), servedAt = timestamp(served.observed_at);
  if (!Number.isFinite(nativeAt) || !Number.isFinite(servedAt)) errors.push('invalid-witness-time');
  // The native source retains its own clock. An unchanged source may still be
  // served after a long interaction; elapsed read time cannot make it a different
  // native fact. Source-specific expiry/consent/currentness checks above and in
  // production replay remain independent of this observation ordering rule.
  else if (!nativeObservationInOrder(nativeAt,servedAt,maxAgeMs,nativeClockOrder) || servedAt > capturedAt) errors.push('stale-or-future-witness');
  if (Object.hasOwn(witness,'retained_native_snapshot')) errors.push('invalid-retained-native-snapshot');
  if (!PHASES.has(native.phase) || !PHASES.has(served.phase)) errors.push('invalid-witness-phase');
  else if ((native.phase !== served.phase) || (decision.phase !== 'any' && served.phase !== decision.phase)) errors.push('phase-mismatch');
  return [...new Set(errors)];
}

// A new attributable native checkpoint can invalidate an old absence decision.
// This does not require capture for unsupported fields, or certify delivery.
function conflictsWithNativeAbsence(decision, capture, options, recordedAt) {
  if (decision.disposition !== 'not-applicable' || capture?.contract_version !== SERVED_INFORMATION_CAPTURE_VERSION
    || capture.activation_date !== SERVED_INFORMATION_ACTIVATION_DATE || !Array.isArray(capture.witnesses)) return false;
  const capturedAt = timestamp(capture.captured_at);
  if (!Number.isFinite(capturedAt) || capturedAt < recordedAt) return false;
  if (decision.activation_date != null) {
    const at = timestamp(decision.activation_date);
    if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}$/.test(decision.activation_date) || recordedAt < at) return false;
  }
  const base = options.binding, age = decision.max_age_ms ?? options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  if (!base || !BINDING_KEYS.every(key => nonempty(base[key])) || !Number.isFinite(age) || age < 0) return false;
  const bindings = options.fieldBindings?.[servedInformationSlotKey(decision)] || [base];
  return capture.witnesses.some(witness => {
    const n = witness?.native, at = timestamp(n?.observed_at);
    if (!sameSlot(witness,decision) || n?.evidence_kind !== 'native' || n.independent !== true
      || !nonempty(n.source) || !jsonValue(n.value) || !PHASES.has(n.phase)
      || at < recordedAt || !nativeObservationInOrder(at,capturedAt,age,capture.temporal_binding===NATIVE_CLOCK_ORDER)) return false;
    return Array.isArray(bindings) && bindings.some(binding => binding && bindingInScope(binding, base, decision)
      && (binding.turn_id === base.turn_id || n.phase === 'link')
      && isDeepStrictEqual(binding, n.binding)
      && (decision.scope === 'child' ? nonempty(binding.child_id) : binding.child_id == null)
      && (!decision.requires_account || nonempty(binding.account_id)));
  });
}

// Optional exact child subjects for heterogeneous CLI siblings. Parent facts
// stay global; these facts are never combined across child identities.
const CLI_CHILD_CONDITIONS=Object.freeze(['native_child_admitted','same_owning_query','own_native_child_admitted','source_identity_current','own_native_child_model_stated','own_native_child_effort_stated','own_native_child_transcript_available','own_native_child_prompt_present','own_native_child_tool_invocation_present','own_native_child_narration_present','own_native_child_final_text_present','own_admitted_tool_rows_available','native_own_child_gate_present','native_own_child_gate_kind','native_own_child_permission_gate_present','native_own_child_question_gate_present']);
function validateChildConditions(rec) {
  const descriptor=rec&&Object.getOwnPropertyDescriptor(rec,'served_information_child_conditions');
  const inert=(v,depth=0,seen=new Set())=>{
    if(v===null||typeof v==='boolean')return true;
    if(typeof v==='string')return v.length<=4096;
    if(!v||typeof v!=='object'||require('node:util').types.isProxy(v)||depth>4||seen.has(v)||![Object.prototype,null,Array.prototype].includes(Object.getPrototypeOf(v)))return false;
    const keys=Reflect.ownKeys(v);if(keys.length>64)return false;seen.add(v);
    const valid=keys.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return typeof k==='string'&&Object.hasOwn(d,'value')&&(Array.isArray(v)&&k==='length'?Number.isSafeInteger(d.value)&&d.value<=8:d.enumerable&&inert(d.value,depth+1,seen));});seen.delete(v);return valid;
  };
  if(!descriptor||!Object.hasOwn(descriptor,'value')||!inert(descriptor.value))throw Error('invalid-child-condition-data');
  const subjects=descriptor.value,base=rec?.served_information_binding;
  if(rec?.served_information_route!=='claude-code'||rec.served_information_frontend!=='claude-code'||rec.served_information_execution_route!=='local'||!Array.isArray(subjects)||!subjects.length||subjects.length>8)throw Error('invalid-child-condition-subjects');
  const bindings=rec.served_information_field_bindings?.child_identity;
  if(!Array.isArray(bindings)||bindings.length!==subjects.length)throw Error('missing-child-condition-subject');
  const seen=new Set();
  for(const subject of subjects){
    if(!subject||Object.keys(subject).sort().join(',')!=='binding,conditions')throw Error('invalid-child-condition-subject');
    const b=subject.binding,c=subject.conditions;
    if(!b||Object.keys(b).sort().join(',')!==[...BINDING_KEYS,'child_id'].sort().join(',')||!nonempty(b.child_id)||seen.has(b.child_id)||!BINDING_KEYS.every(k=>nonempty(b[k])&&b[k]===base?.[k])||!bindings.some(v=>isDeepStrictEqual(v,b)))throw Error('foreign-or-duplicate-child-condition-subject');
    seen.add(b.child_id);
    if(!c||typeof c!=='object'||Array.isArray(c)||!CLI_CHILD_CONDITIONS.every(k=>Object.hasOwn(c,k))||Object.keys(c).some(k=>!CLI_CHILD_CONDITIONS.includes(k)&&k!=='own_current_clock_established')||Object.entries(c).some(([k,v])=>k==='native_own_child_gate_kind'?!['none','question','permission'].includes(v):typeof v!=='boolean'))throw Error('invalid-child-condition-facts');
    if(c.native_own_child_gate_present!==(c.native_own_child_gate_kind!=='none')||c.native_own_child_permission_gate_present!==(c.native_own_child_gate_kind==='permission')||c.native_own_child_question_gate_present!==(c.native_own_child_gate_kind==='question'))throw Error('contradictory-child-condition-facts');
    for(const [k,v]of Object.entries(c))if(Object.hasOwn(rec.served_information_conditions||{},k)&&!isDeepStrictEqual(rec.served_information_conditions[k],v))throw Error('contradictory-global-child-condition');
  }
  for(const values of Object.values(rec.served_information_field_bindings||{}))for(const b of values||[])if(b?.child_id&&!subjects.some(s=>isDeepStrictEqual(s.binding,b)))throw Error('missing-child-condition-subject');
  for(const w of rec.served_information_capture?.witnesses||[])if(w?.native?.binding?.child_id&&!subjects.some(s=>isDeepStrictEqual(s.binding,w.native.binding)&&isDeepStrictEqual(s.binding,w.served?.binding)))throw Error('foreign-child-condition-witness');
  return subjects;
}
function gradeChildConditions(recording,options){
  if(!Array.isArray(options.decisions))return result([{field_id:null,status:'fail',reasons:['explicit-decision-list-required']}]);
  if(!Array.isArray(recording.served_information_capture?.witnesses))return result([{field_id:null,status:'fail',reasons:['invalid-witness-list']}]);
  let subjects;try{subjects=validateChildConditions(recording);}catch(e){return result([{field_id:null,status:'fail',reasons:[e.message]}]);}
  const copy={...recording};delete copy.served_information_child_conditions;
  const child=options.decisions.filter(d=>d.scope==='child'),parent=options.decisions.filter(d=>d.scope!=='child'),checks=[];
  const capture=recording.served_information_capture;
  if(capture.witnesses.some(w=>child.some(d=>sameSlot(w,d))&&!subjects.some(s=>isDeepStrictEqual(s.binding,w.native?.binding)&&isDeepStrictEqual(s.binding,w.served?.binding))))return result([{field_id:null,status:'fail',reasons:['foreign-child-condition-witness']}]);
  const run=(decisions,subject)=>{
    const witnesses=capture.witnesses.filter(w=>subject?isDeepStrictEqual(w.native?.binding,subject.binding):!w.native?.binding?.child_id);
    const conditions={...options.conditions,...subject?.conditions},fieldBindings={...options.fieldBindings};
    if(subject)for(const d of decisions){const slot=servedInformationSlotKey(d);if(conditionErrors(d,conditions).inactive)delete fieldBindings[slot];else fieldBindings[slot]=[subject.binding];}
    const r=gradeServedInformationFields({...copy,served_information_capture:{...capture,witnesses},served_information_field_bindings:fieldBindings,served_information_conditions:conditions},{...options,decisions,conditions,fieldBindings});
    for(const c of r.checks){
      const d=decisions.find(d=>sameSlot(d,c)),own=witnesses.filter(w=>d&&sameSlot(w,d)),zero=v=>v===0||capture.privacy==='value-digests'&&v&&Object.keys(v).length===1&&v.sha256===require('node:crypto').createHash('sha256').update('0').digest('hex'),zeroCount=c.field_id==='child_tool_counts'&&own.length&&own.every(w=>zero(w.native?.value)&&zero(w.served?.value)),inactive=subject&&d&&conditionErrors(d,conditions).inactive&&own.length&&!zeroCount;
      checks.push({...c,...(subject?{child_id:subject.binding.child_id}:{}),...(inactive?{status:'fail',reasons:['child-witness-conflicts-with-inactive-condition']}:{})});
    }
  };
  run(parent);for(const subject of subjects)run(child,subject);return result(checks);
}
function gradeServedInformationCapture(recording, options = {}) {
  const typedChildWitness=require('./signal_session/claude_cli310_child_metadata_capture').semanticWitnessVerifier(recording,{strict:options.strictTypedChildWitness===true});
  const sourceProblems=typedChildWitness.preflight({scenario:options.scenario,selectedScenario:options.selectedScenario,binding:options.binding,fieldBindings:options.fieldBindings,capturedAt:recording?.served_information_capture?.captured_at});
  if(sourceProblems.length)return result([{field_id:null,status:'fail',reasons:sourceProblems}]);
  if(Object.hasOwn(recording||{},'served_information_child_conditions')&&recording.served_information_capture!=null)return gradeChildConditions(recording,options);
  return gradeServedInformationFields(recording,options);
}
function gradeServedInformationFields(recording,options){
  const typedChildWitness=require('./signal_session/claude_cli310_child_metadata_capture').semanticWitnessVerifier(recording,{strict:options.strictTypedChildWitness===true});
  const parentPhases = new Map();
  const checks = [];
  const fail = reason => result([{ field_id: null, status: 'fail', reasons: [reason] }]);
  if (!recording || typeof recording !== 'object') return fail('invalid-recording');
  const recordedAt = timestamp(recording.recorded_at);
  const capture = recording.served_information_capture;
  // Only the private recorder can verify a parent phase attachment. Without
  // that verifier, ordinary witness bindings cannot stand in for typed proof.
  let parentPhaseWitness;
  if (Object.hasOwn(capture || {}, CLAUDE_CLI_PARENT_PHASES_KEY)) {
    const verify = options.claudeCliParentPhaseWitnessVerifier;
    if (typeof verify !== 'function') return fail('Claude-CLI-parent-phase-private-source-verifier-required');
    parentPhaseWitness = verify(recording);
    if (typeof parentPhaseWitness !== 'function') return fail('Claude-CLI-parent-phase-private-source-verifier-required');
  }
  const explicit = capture != null;
  if (!Number.isFinite(recordedAt)) return fail('invalid-recording-date');
  if (capture && Object.hasOwn(capture, 'temporal_binding') && capture.temporal_binding !== NATIVE_CLOCK_ORDER) return fail('unsupported-temporal-binding');
  const decisions = options.decisions;
  if (!Array.isArray(decisions)) return fail('explicit-decision-list-required');
  const activeDate = timestamp(SERVED_INFORMATION_ACTIVATION_DATE);
  if (!explicit && recordedAt < activeDate) return result([], 'pre-activation-recording');
  const seenFields = new Set();
  const applicable = [];
  const conditions = options.conditions && typeof options.conditions === 'object' && !Array.isArray(options.conditions) ? options.conditions : {};
  for (const decision of decisions) {
    if (!decision || !nonempty(decision.field_id)) return fail('invalid-field-decision');
    let slot; try { slot=servedInformationSlotKey(decision); } catch { return fail('invalid-subset-id'); }
    if (seenFields.has(slot)) return fail(`duplicate-field-decision:${slot}`);
    seenFields.add(slot);
    const typedApplicability=decision.disposition!=='verified-served'?[]:typedChildWitness.applicability(decision,{bindings:options.fieldBindings?.[slot]??options.fieldBindings?.child_identity??(options.binding?.child_id?[options.binding]:undefined),
      witnesses:Array.isArray(capture?.witnesses)?capture.witnesses.filter(w=>sameSlot(w,decision)):undefined,inactive:conditionErrors(decision,conditions).inactive,
      capturedAt:capture?.captured_at,scenario:options.scenario,selectedScenario:options.selectedScenario});
    if(typedApplicability.length){checks.push({...slotIdentity(decision),status:'fail',reasons:typedApplicability});continue;}
    const laterTitle = decision.field_id === 'native_title' && decision.subset_id === require('./claude_cli_later_title_contract').SUBSET
      && (decision.disposition === 'pending' || decision.required_native_fields != null);
    const prospective = laterTitle && decision.disposition === 'pending';
    if (decision.disposition !== 'verified-served' && !prospective) {
      if (conflictsWithNativeAbsence(decision, capture, options, recordedAt)) {
        checks.push({...slotIdentity(decision),status:'fail',reasons:['native-data-conflicts-with-not-applicable']});
        continue;
      }
      checks.push({ ...slotIdentity(decision), status: 'skip', reason: 'claim-not-verified' });
      continue;
    }
    if (!['ordinary', 'child'].includes(decision.scope) || !['link', 'working', 'terminal', 'any'].includes(decision.phase)
      || (decision.requires_account != null && typeof decision.requires_account !== 'boolean')) return fail(`invalid-field-contract:${decision.field_id}`);
    if(decision.cic_sdk_metadata_binding!=null){const c=require('./cic_metadata_field_types');if(decision.cic_sdk_metadata_binding!==c.MARKER||decision.scope!=='ordinary'||!c.SUBSETS[decision.subset_id]||c.SUBSETS[decision.subset_id].field!==decision.field_id)return fail('invalid-CIC-SDK-subset-contract');}
    if(decision.browser_cowork_permission_body_binding!=null){const b=require('./browser_cowork_permission_body_capture_contract');if(decision.browser_cowork_permission_body_binding!==b.MARKER||decision.field_id!=='child_gates'||decision.subset_id!==b.SUBSET||decision.scope!=='child'||decision.surface!=='claude-cowork-browser'||decision.frontend!=='claude-cowork-browser'||decision.execution_route!=='browser'||decision.requires_account!==false||!b.contractValid(decision.required_native_fields,decision))return fail('invalid-browser-cowork-request-body-contract');}
    if (decision.current_permission_body_binding != null) {
      const body=require('./claude_cloud_current_permission_body_capture_contract');
      if (decision.current_permission_body_binding!==body.MARKER || decision.field_id!=='child_gates' || decision.subset_id!==body.SUBSET_ID || decision.scope!=='child'
        || !['claude-code-desktop-cloud','claude-cloud-cowork'].includes(decision.surface) || decision.frontend!==decision.surface || decision.execution_route!=='cloud'
        || !body.contractValid(decision.required_native_fields,decision)) return fail('invalid-current-request-body-contract');
    }
    if (decision.context_window_binding != null && (decision.context_window_binding!==PLUGIN_WINDOW_BINDING || decision.field_id!=='context_window'
      || decision.scope!=='ordinary'||decision.surface!=='claude-code-plugin'||decision.frontend!=='claude-code-plugin'||decision.execution_route!=='local'
      || Object.hasOwn(decision,'subset_id')||!pluginWindowContractValid(decision.required_native_fields,decision))) return fail('invalid-prepared-plugin-window-contract');
    if(decision.account_binding==='unverified-browser-cowork-worker-query') {
      const c=require('./browser_cowork_quota_capture_contract');
      if(decision.field_id!=='account_limits'||decision.scope!=='ordinary'||decision.surface!==c.ROUTE||decision.frontend!==c.ROUTE||decision.execution_route!=='browser'||decision.requires_account!==false||!c.contractValid(decision.required_native_fields,decision))return fail('invalid-browser-Cowork-worker-contract');
    }
    if (decision.account_binding === VISIBLE_APP_SUMMARY_BINDING && (decision.field_id !== 'account_limits'
      || decision.subset_id !== VISIBLE_APP_SUMMARY_SUBSET || decision.scope !== 'ordinary' || decision.requires_account !== false
      || decision.surface !== 'claude-code-desktop-cloud' || decision.frontend !== 'claude-code-desktop-cloud' || decision.execution_route !== 'cloud'
      || !visibleAppSummaryContractValid(decision.required_native_fields,decision))) return fail('invalid-visible-app-summary-binding-contract');
    if (decision.account_binding === 'unverified-historical-organization-report' && (decision.field_id !== 'account_limits'
      || decision.requires_account !== false || !Array.isArray(decision.required_native_fields)
      || HISTORICAL_ORGANIZATION_FIELDS.some(k=>!decision.required_native_fields.includes(k)))) return fail('invalid-historical-organization-binding-contract');
    if (decision.account_binding != null && decision.account_binding !== 'unverified-browser-cowork-worker-query' && decision.account_binding !== 'unverified-historical-organization-report' && decision.account_binding !== VISIBLE_APP_SUMMARY_BINDING && (decision.account_binding !== 'unverified-cloud-worker-query' || decision.field_id !== 'account_limits'
      || decision.requires_account !== false || !Array.isArray(decision.required_native_fields)
      || ['native_session_id','frontend_session_id','query_id','sdk_session_id','source_epoch','stated_at','limits','execution_account_verified','current_account_limits'].some(k => !decision.required_native_fields.includes(k)))) return fail('invalid-worker-query-binding-contract');
    if (decision.required_native_fields != null && (!Array.isArray(decision.required_native_fields)
      || !decision.required_native_fields.length || decision.required_native_fields.some(k => typeof k !== 'string'
        || !/^[A-Za-z][A-Za-z0-9_]*$/.test(k) || ['constructor', 'prototype', '__proto__'].includes(k))
      || new Set(decision.required_native_fields).size !== decision.required_native_fields.length)) return fail(`invalid-verified-subset-contract:${decision.field_id}`);
    if (laterTitle && (decision.scope !== 'ordinary' || decision.surface !== 'claude-code' || decision.frontend !== 'claude-code' || decision.execution_route !== 'local'
      || !require('./claude_cli_later_title_contract').valid(decision.required_native_fields,decision))) return fail('invalid-later-CLI-title-contract');
    const cliChildQuestion = decision.field_id === 'child_gates' && decision.subset_id === 'native-cli-child-question';
    // This existing subset promises the whole normalized question projection,
    // not an arbitrary selection of child-gate keys. Preserve the same named
    // contract after privacy digests replace each value.
    if (cliChildQuestion && (decision.scope !== 'child'
      || !Array.isArray(decision.required_native_fields) || decision.required_native_fields.length !== 3
      || ['gate_kind','questions','answered'].some(key => !decision.required_native_fields.includes(key))
      || decision.conditions?.native_own_child_question_gate_present?.type !== 'boolean'
      || decision.conditions?.native_own_child_question_gate_present?.equals !== true)) return fail('invalid-native-cli-child-question-contract');
    const questionFactDeclared = cliChildQuestion && Object.hasOwn(conditions,'native_own_child_question_gate_present');
    const questionBindingDeclared = cliChildQuestion && [recording.served_information_field_bindings,options.fieldBindings].some(bindings => bindings && typeof bindings === 'object' && !Array.isArray(bindings) && Object.hasOwn(bindings,servedInformationSlotKey(decision)));
    const nativeQuestion = cliChildQuestion && conditions.native_own_child_gate_kind === 'question';
    const questionActivated = decision.activation_date == null || recordedAt >= timestamp(decision.activation_date);
    // New producer facts, bound subset slots and tagged witnesses opt in before date activation.
    // Once activated, independently stated native question evidence still owns
    // applicability if both the new declaration and its witness are missing.
    const explicitCurrentChildGate = decision.field_id === 'child_gates'
      && ['native-cli-child-question'].includes(decision.subset_id)
      && (Array.isArray(capture?.witnesses) && capture.witnesses.some(w => sameSlot(w, decision))
        || questionBindingDeclared || cliChildQuestion && (questionFactDeclared && (conditions.native_own_child_question_gate_present !== false || nativeQuestion) || questionActivated && nativeQuestion));
    if (decision.activation_date != null) {
      const at = timestamp(decision.activation_date);
      if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}$/.test(decision.activation_date)) return fail(`invalid-activation-date:${decision.field_id}`);
      if (recordedAt < at && !typedChildWitness.owns(decision) && !explicitCurrentChildGate && !(laterTitle && require('./claude_cli_later_title_contract').optedIn(recording,decision))) {
        checks.push({ ...slotIdentity(decision), status: 'skip', reason: 'field-not-yet-activated' }); continue;
      }
    }
    if (decision.scope === 'child') {
      if (typeof options.scenario?.child !== 'boolean') { checks.push({ ...slotIdentity(decision), status: 'fail', reasons: ['child-scenario-fact-required'] }); continue; }
      if (!options.scenario.child) {
        checks.push(explicitCurrentChildGate
          ? { ...slotIdentity(decision), status: 'fail', reasons: ['pending-child-witness-conflicts-with-unexercised-child'] }
          : { ...slotIdentity(decision), status: 'skip', reason: 'child-not-exercised' }); continue;
      }
    }
    // A permission-only or no-gate source can state question non-use using
    // its existing native enum and presence fact. Missing declarations alone
    // say nothing: after activation unknown source facts must fail, not skip.
    const nativeNonQuestion = cliChildQuestion
      && (conditions.native_own_child_gate_kind === 'permission' && conditions.native_own_child_gate_present === true
        || conditions.native_own_child_gate_kind === 'none' && conditions.native_own_child_gate_present === false);
    if(cliChildQuestion && !explicitCurrentChildGate && nativeNonQuestion) {
      checks.push({...slotIdentity(decision),status:'skip',reason:'native-non-question-child-gate'});continue;
    }
    if (decision.phase === 'terminal') {
      if (typeof options.scenario?.terminal !== 'boolean') { checks.push({ ...slotIdentity(decision), status: 'fail', reasons: ['terminal-scenario-fact-required'] }); continue; }
      if (!options.scenario.terminal) { checks.push({ ...slotIdentity(decision), status: 'skip', reason: 'terminal-not-exercised' }); continue; }
    }
    // Do not demand source facts for a child or terminal phase explicitly not
    // exercised. Within an applicable scenario every fine fact stays required.
    // Explicit independently recorded BODYOFF only skips this tagged body claim;
    // unknown input exercise stays unknown rather than being fabricated false.
    if(decision.browser_cowork_permission_body_binding&&require('./browser_cowork_permission_body_capture_contract').off(conditions)){checks.push({...slotIdentity(decision),status:'skip',reason:'independent-body-policy-OFF'});continue;}
    // That historical request input is a metadata report (retained_cowork_browser_child_permissions, served under metadata
    // consent only), like the dated worker report below: with the capture's own metadata consent independently off (its
    // condition current_actual_metadata_consent) none can be served (the assembly refuses a trace that served one), so the
    // document-source lease only a served metadata report states is not demanded (2026-11-06: a bound /chat page's observer
    // posts no metadata reports, so a child capture there could never state one).
    if(decision.browser_cowork_permission_body_binding&&conditions?.own_actual_browser_Cowork_watch===true&&conditions.current_actual_metadata_consent===false){checks.push({...slotIdentity(decision),status:'skip',reason:'independent-metadata-policy-off'});continue;}
    if(decision.account_binding==='unverified-browser-cowork-worker-query'&&conditions?.own_actual_browser_Cowork_watch===true&&conditions.metadata_consent===false){checks.push({...slotIdentity(decision),status:'skip',reason:'independent-metadata-policy-off'});continue;}
    const titleWitness = laterTitle && capture?.witnesses?.some(w => sameSlot(w,decision));
    // Explicit non-enrollment/manual ownership is non-use, not an unknown native
    // source. A contradictory witness can never hide behind a false condition.
    if (laterTitle && !titleWitness && (conditions.explicit_current_pending_title_binding === false || conditions.manual_title_unset === false)) {
      checks.push({...slotIdentity(decision),status:'skip',reason:'typed-condition-inactive'});continue;
    }
    const facts = conditionErrors(decision, conditions);
    if (facts.errors.length) { checks.push({ ...slotIdentity(decision), status: 'fail', reasons: facts.errors }); continue; }
    const phase = parentPhaseWitness?.(decision,{binding:options.binding,bindings:options.fieldBindings?.[slot],conditions});
    if (phase) {
      if (facts.inactive && phase.bindings && !phase.errors.length) phase.errors.push('Claude-CLI-parent-phase-condition-conflict');
      if (phase.errors.length) {
        checks.push({...slotIdentity(decision),status:'fail',reasons:phase.errors}); continue;
      }
      parentPhases.set(decision,phase.bindings);
    }
    if (facts.inactive) {
      checks.push(explicitCurrentChildGate || titleWitness
        ? { ...slotIdentity(decision), status: 'fail', reasons: [titleWitness ? 'title-witness-conflicts-with-inactive-condition' : 'pending-child-witness-conflicts-with-inactive-condition'] }
        : { ...slotIdentity(decision), status: 'skip', reason: 'typed-condition-inactive' }); continue;
    }
    applicable.push(decision);
  }
  if (Array.isArray(capture?.witnesses)) for (const witness of capture.witnesses) {
    if (!witness || !Object.hasOwn(witness,'subset_id')) continue;
    let slot; try { slot=servedInformationSlotKey(witness); } catch { return fail('invalid-subset-id'); }
    if (!seenFields.has(slot)) return fail('unknown-subset-witness');
  }
  if (!applicable.length) return result(checks, 'no-applicable-verified-claims');
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) return fail('served-capture-required');
  if (capture.contract_version !== SERVED_INFORMATION_CAPTURE_VERSION || capture.activation_date !== SERVED_INFORMATION_ACTIVATION_DATE) return fail('unsupported-capture-contract');
  const capturedAt = timestamp(capture.captured_at);
  if (!Number.isFinite(capturedAt) || capturedAt < recordedAt) return fail('invalid-capture-time');
  if (!Array.isArray(capture.witnesses)) return fail('invalid-witness-list');
  const binding = options.binding;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return fail('expected-binding-required');
  const fieldBindings = options.fieldBindings;
  if (fieldBindings != null && (typeof fieldBindings !== 'object' || Array.isArray(fieldBindings))) return fail('invalid-field-bindings');
  for (const decision of applicable) {
    const age = decision.max_age_ms ?? options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) { checks.push({ ...slotIdentity(decision), status: 'fail', reasons: ['invalid-freshness-contract'] }); continue; }
    const witnesses = capture.witnesses.filter(witness => witness && sameSlot(witness,decision));
    if (!witnesses.length) { checks.push({ ...slotIdentity(decision), status: 'fail', reasons: ['served-witness-missing'] }); continue; }
    const phaseBindings = parentPhases.get(decision);
    let expected = phaseBindings || [binding];
    const privateLinkVerification = decision.phase === 'any' && decision.cic_sdk_metadata_binding != null;
    if (!phaseBindings && fieldBindings != null) {
      expected = fieldBindings[servedInformationSlotKey(decision)];
      if (!Array.isArray(expected) || !expected.length || expected.length > 100
        || expected.some(value => !value || typeof value !== 'object' || Array.isArray(value)
          || !bindingInScope(value, binding, decision, privateLinkVerification)
          || (decision.scope === 'child' ? !nonempty(value.child_id) : value.child_id != null)
          || (decision.requires_account ? !nonempty(value.account_id)
            : value.account_id != null && !nonempty(value.account_id)))) {
        checks.push({ ...slotIdentity(decision), status: 'fail', reasons: ['invalid-field-binding-scope'] }); continue;
      }
    }
    const errors = witnesses.flatMap(witness => {
      const own = expected.find(value => isDeepStrictEqual(value, witness.native?.binding));
      const alternateTurn = !phaseBindings && own != null && own.turn_id !== binding.turn_id;
      const linkTurn = alternateTurn
        && (witness.native?.phase !== 'link' || witness.served?.phase !== 'link') ? ['link-turn-binding-requires-link-phase'] : [];
      return [...linkTurn, ...typedChildWitness(witness), ...witnessErrors(witness, decision, own || expected[0], capturedAt, age, options.retainedSnapshotRecording, options.cicSdkWitnessVerifier,
        capture.temporal_binding === NATIVE_CLOCK_ORDER, alternateTurn && privateLinkVerification)];
    });
    for (const own of expected) if (!witnesses.some(witness => isDeepStrictEqual(own, witness.native?.binding))) errors.push('expected-field-binding-unwitnessed');
    if (decision.field_id === 'native_title' && decision.subset_id === require('./claude_cli_later_title_contract').SUBSET && decision.required_native_fields != null) {
      for (const w of witnesses) for (const side of [w.native,w.served]) {
        const v=side?.value;
        const title=recording.served_information_capture.privacy === 'value-digests'
          ? v?.title && Object.keys(v.title).length===1 && /^[a-f0-9]{64}$/.test(v.title.sha256 || '')
          : typeof v?.title === 'string' && !!v.title.trim();
        if (!v || Object.keys(v).length!==1 || !title) errors.push('invalid-later-title-value');
      }
    }
    checks.push({ ...slotIdentity(decision), ...(decision.disposition === 'pending' ? {disposition:'pending'} : {}), status: errors.length ? 'fail' : 'pass', witness_count: witnesses.length,
      ...(errors.length ? { reasons: [...new Set(errors)] } : {}) });
  }
  return result(checks);
}

module.exports = {
  validateChildConditions,
  PLUGIN_WINDOW_BINDING, PLUGIN_WINDOW_FIELDS, PLUGIN_WINDOW_FACTS, PLUGIN_WINDOW_HEADER_CONTAINERS, pluginWindowContractValid, projectClaudePluginHistoricalWindow, pluginWindowLocalHeaders,
  VISIBLE_APP_SUMMARY_BINDING, VISIBLE_APP_SUMMARY_SUBSET, VISIBLE_APP_SUMMARY_FIELDS, VISIBLE_APP_SUMMARY_FACTS, visibleAppSummaryContractValid,
  HISTORICAL_ORGANIZATION_FIELDS, safeSubsetId, servedInformationSlotKey,
  SERVED_INFORMATION_BINDING_KEYS: BINDING_KEYS,
  isServedInformationValue: jsonValue,
  SERVED_INFORMATION_CAPTURE_VERSION,
  SERVED_INFORMATION_ACTIVATION_DATE,
  CLAUDE_CLI_PARENT_PHASES_KEY,
  DEFAULT_MAX_AGE_MS,
  NATIVE_CLOCK_ORDER,
  createServedInformationCapture,
  gradeServedInformationCapture,
};
