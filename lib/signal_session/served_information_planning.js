'use strict';
/*
 * W37: the per-field planning projection of a served-information row.
 *
 * A witness planned with `scripts/agy_app_recording_qualification.js witness --proposed-route` (K1) is
 * planned from a candidate route's rows before they exist in the committed ledger. When the rows are
 * accepted, the committed row is the same claim plus post-capture evidence: `evidence[]`, `readers` pins,
 * `runtime_revision`, `regressions`, the proof's checked flags, re-pinned reader hashes at each
 * integration, rewritten prose and the ledger's qualification/provenance keys. So the whole route is never
 * byte for byte the candidate, and an R15-5 whole-route SHA-256 comparison could never count such a witness.
 *
 * Instead each planned field records the SHA-256 of its planning projection: the inputs that decided what
 * was planned for that field and how it is graded, and nothing else. A proposed-route witness of field F
 * counts toward a committed-ledger grade only when F's committed row (string references resolved through
 * served_information.decisions) is verified-served and has the same planning projection.
 *
 * Projection (PLANNING_PROJECTION, version 1) of field F of route key K (route object R, row W):
 *   { projection: 'served-field-planning-v1', route: K, surface: R.surface, frontend: R.frontend,
 *     execution_route: R.route, field_id: F, row: pick(W) }
 * pick(W) keeps exactly the PLANNING_ROW_KEYS the row has (verified_subset / verified_subsets projected
 * the same way, plus the derived historical_subset_grading_preserved flag when a verified_subset exists).
 * Serialized as canonical JSON: object keys sorted at every depth, arrays in their own order, so key order
 * never matters and every value (condition keys, types and equals values; activation date; phase; mode)
 * does. Everything else in a row is outside the projection by construction (an allow-list).
 *
 * Why those keys: planWitnesses (lib/signal_session/agy_app_native_checkpoints.js) reads `disposition`
 * and the effective future grading (`future_grading`, or a row's dated `condition_transition`, W95:
 * served_information_coverage.effectiveFutureGrading): its phase and condition keys/rules decide applicable /
 * inactive / not exercised / unknown; the witness context takes the route's frontend and route. Its served
 * projection and endpoint pointer (fieldProjections) and witness ownership binding (`account` -> account_id) are fixed
 * by the route key and field id in code, not by the row, so they are equal for both rows by construction
 * (the projection carries route key and field id); each witness still records its own served pointer.
 * The grader (served_information_asserts.js gradeOrdinaryServedInformation and
 * served_information_capture.js gradeServedInformationCapture) additionally reads `future_grading`
 * activation_date / max_age_ms / required_native_fields, `account_binding` (the ownership binding:
 * requires_account and extra binding keys), `native_fields`, the subset rows and the per-claim contract
 * markers listed below, and `mode` (Cursor IDE turn-end context; projected on every route, so an accepted
 * row that declares another delivery mode never counts). `capture_pointer` is the only structured row
 * declaration of a served projection/endpoint pointer (browser routes); it is projected so a committed row
 * that declares a pointer never counts a witness planned without it. Row-level `conditions`, `ownership`,
 * `proof`, `reason` and evidence keys are read by the grader only on Claude local-quota and Cursor IDE
 * frontend-sign-in routes (and through the derived historical-subset flag, and decisionProblems'
 * validity check of a row with subsets, which fails the grade rather than counting), never on an AGY
 * route: PLANNABLE_ROUTE limits counting to the AGY family, whose witness kit is the only producer of
 * planned_from.
 */
const crypto = require('node:crypto');

const PLANNING_PROJECTION = 'served-field-planning-v1';
const PLANNING_ROW_KEYS = Object.freeze(['disposition', 'mode', 'future_grading', 'condition_transition', 'account_binding',
  'agy_plugin_component_binding',
  'native_fields', 'capture_pointer', 'ssh_frontend_signin_scope',
  'browser_cowork_permission_body_binding', 'current_permission_body_binding', 'context_window_binding',
  'verified_subset', 'verified_subsets']);
/** Routes whose grading reads no row-level conditions/ownership/proof: the only ones a proposed-route witness can count toward. */
const PLANNABLE_ROUTE = /^agy-(app|cli|plugin|ide)$/;
const SHA = /^[a-f0-9]{64}$/;
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/** JSON with object keys sorted at every depth (arrays keep their order). */
function canonicalJson(value) {
  const canon = v => Array.isArray(v) ? v.map(canon)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, canon(v[k])])) : v;
  return JSON.stringify(canon(value));
}

function pickRow(row) {
  if (!plain(row)) return row === undefined ? null : row;
  const out = {};
  for (const key of PLANNING_ROW_KEYS) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    out[key] = key === 'verified_subset' ? pickRow(value)
      : key === 'verified_subsets' && plain(value) ? Object.fromEntries(Object.entries(value).map(([id, subset]) => [id, pickRow(subset)])) : value;
  }
  if (Object.hasOwn(row, 'verified_subset')) out.historical_subset_grading_preserved = require('../served_information_field_contract').historicalSubsetGradingPreserved(row);
  return out;
}

/** The planning projection of one field row (see the header). `row` is the resolved row object. */
function servedFieldPlanningProjection(routeKey, route, fieldId, row) {
  return { projection: PLANNING_PROJECTION, route: routeKey, surface: route?.surface, frontend: route?.frontend,
    execution_route: route?.route, field_id: fieldId, row: pickRow(row) };
}
function servedFieldPlanningSha256(routeKey, route, fieldId, row) {
  return crypto.createHash('sha256').update(canonicalJson(servedFieldPlanningProjection(routeKey, route, fieldId, row))).digest('hex');
}

/** { field: planning SHA-256 } for every planned field of a candidate route: its verified-served row objects (sorted). */
function proposedRoutePlanningShas(routeKey, route) {
  return Object.fromEntries(Object.keys(route?.fields || {}).sort()
    .filter(field => plain(route.fields[field]) && route.fields[field].disposition === 'verified-served')
    .map(field => [field, servedFieldPlanningSha256(routeKey, route, field, route.fields[field])]));
}

/**
 * Null for a well-formed proposed-route stamp, else the problem:
 * { kind: 'proposed-route', sha256: <candidate file SHA-256>, projection: PLANNING_PROJECTION,
 *   fields: { <ledger field id>: <planning SHA-256>, ... } } and nothing else.
 */
function plannedFromProblem(p) {
  if (!plain(p)) return 'not-an-object';
  if (Object.keys(p).sort().join() !== 'fields,kind,projection,sha256') return 'keys';
  if (p.kind !== 'proposed-route') return 'kind';
  if (typeof p.sha256 !== 'string' || !SHA.test(p.sha256)) return 'sha256';
  if (p.projection !== PLANNING_PROJECTION) return 'projection';
  const { FIELDS } = require('../served_information_field_contract');
  if (!plain(p.fields) || !Object.keys(p.fields).length) return 'fields';
  for (const [field, sha] of Object.entries(p.fields)) if (!FIELDS.includes(field) || typeof sha !== 'string' || !SHA.test(sha)) return 'fields';
  return null;
}
/** A well-formed stamp, copied with its fields in sorted order (stable on re-sanitize). */
function normalizePlannedFrom(p) {
  return { kind: p.kind, sha256: p.sha256, projection: p.projection,
    fields: Object.fromEntries(Object.keys(p.fields).sort().map(field => [field, p.fields[field]])) };
}

/**
 * Per planned field: whether its witnesses count toward this route's grade. `resolve` maps a route field
 * value to its row (a string is a served_information.decisions reference). Counted only on an AGY route,
 * when the committed route has the field, its row is verified-served and its planning projection's SHA-256
 * equals the recorded one.
 */
function plannedFieldCounts(planned, { routeKey, route, resolve }) {
  const out = {};
  for (const field of Object.keys(planned.fields).sort()) {
    const recorded = planned.fields[field];
    const raw = route?.fields && Object.hasOwn(route.fields, field) ? route.fields[field] : undefined;
    const row = raw === undefined ? undefined : resolve(raw);
    const committed = plain(row) && row.disposition === 'verified-served' ? servedFieldPlanningSha256(routeKey, route, field, row) : null;
    const reason = !PLANNABLE_ROUTE.test(routeKey || '') ? 'route-not-plannable'
      : raw === undefined ? 'committed-field-absent'
      : committed === null ? 'committed-not-verified-served'
      : committed !== recorded ? 'planning-projection-differs' : null;
    out[field] = { planning_sha256: recorded, committed_planning_sha256: committed, counted: reason === null, ...(reason ? { reason } : {}) };
  }
  return out;
}

module.exports = { PLANNING_PROJECTION, PLANNING_ROW_KEYS, PLANNABLE_ROUTE, canonicalJson, servedFieldPlanningProjection, servedFieldPlanningSha256,
  proposedRoutePlanningShas, plannedFromProblem, normalizePlannedFrom, plannedFieldCounts };
