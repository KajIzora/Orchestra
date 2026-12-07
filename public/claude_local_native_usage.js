/* Native local SDK310 metadata. No invoice/account/turn/context inference. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClaudeLocalNativeUsage = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function closed(v, keys) {
    return v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
      && Reflect.ownKeys(v).length === keys.length && keys.every(function (key) {
        var d = Object.getOwnPropertyDescriptor(v, key);
        return d && Object.prototype.hasOwnProperty.call(d, 'value');
      });
  }
  function iso(v) {
    return typeof v === 'string' && Number.isFinite(Date.parse(v))
      && new Date(Date.parse(v)).toISOString() === v;
  }
  function lines(v, options) {
    try {
      var cli = v && v.source === 'claude-local-cli310-native-usage-v1';
      if (cli && (!options || options.localCli !== true)) return [];
      if (!closed(v, ['version','source','selection','task_id','task_created_at','linked_at',
        'watch_binding_sha256','session_id','query_uuid','native_prompt_id','observed_at_ms',
        'source_sha256','source_window','latest_request','cached_session_cost','current_execution_claimed'].concat(Object.prototype.hasOwnProperty.call(v, 'native_version') ? ['native_version','native_version_status'] : []).concat(cli ? ['latest_query'] : []))
        || Object.prototype.hasOwnProperty.call(v, 'native_version') && (!(v.native_version === null || typeof v.native_version === 'string' && v.native_version.length > 0 && v.native_version.length <= 200 && !/[\0\r\n]/.test(v.native_version)) || !['observed','missing-native-build','malformed-native-build'].includes(v.native_version_status))
        || v.version !== 1 || !['claude-local-sdk310-native-usage-v1','claude-local-cli310-native-usage-v1'].includes(v.source)
        || !['retained-native-source-single-human','retained-native-source-latest-human'].includes(v.selection) || v.current_execution_claimed !== false
        || !Number.isSafeInteger(v.observed_at_ms) || v.observed_at_ms < 0
        || !iso(v.task_created_at) || !iso(v.linked_at)
        || !/^[a-f0-9]{64}$/.test(v.watch_binding_sha256) || !/^[a-f0-9]{64}$/.test(v.source_sha256)) return [];
      var r = v.latest_request, c = v.cached_session_cost;
      if (!closed(r, ['status','message_id','native_stated_at','input_tokens','output_tokens',
        'cache_creation_input_tokens','cache_read_input_tokens']) || r.status !== 'terminal-observed'
        || !iso(r.native_stated_at) || !['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens']
          .every(function (key) { return Number.isSafeInteger(r[key]) && r[key] >= 0; })) return [];
      var count = function (value) { return value.toLocaleString('en-US'); };
      var out = [{kind: 'tokens', text: 'Latest native request tokens' + ' ('
        + (v.selection === 'retained-native-source-latest-human' ? 'retained latest human' : 'retained') + '): '
        + count(r.input_tokens) + ' uncached input · ' + count(r.cache_creation_input_tokens)
        + ' cache creation · ' + count(r.cache_read_input_tokens) + ' cache read · '
        + count(r.output_tokens) + ' output (native ' + r.native_stated_at + ')'}];
      if (cli) {
        var q = v.latest_query, tokenKeys = ['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens'];
        if (!closed(q, ['status','basis','request_count','first_request_stated_at','terminal_request_stated_at'].concat(tokenKeys))
          || q.status !== 'terminal-observed' || q.basis !== 'unique-native-requests-in-own-human-query'
          || !Number.isSafeInteger(q.request_count) || q.request_count < 1 || q.request_count > 512
          || !iso(q.first_request_stated_at) || !iso(q.terminal_request_stated_at)
          || Date.parse(q.first_request_stated_at) > Date.parse(q.terminal_request_stated_at) || q.terminal_request_stated_at !== r.native_stated_at
          || !tokenKeys.every(function (key) {return Number.isSafeInteger(q[key]) && q[key] >= r[key];})) return [];
        out = [{kind:'native-query-tokens', text:'Complete own-query request tokens' + ' (retained): '
          + count(q.request_count) + ' requests · ' + count(q.input_tokens) + ' uncached input · '
          + count(q.cache_creation_input_tokens) + ' cache creation · ' + count(q.cache_read_input_tokens)
          + ' cache read · ' + count(q.output_tokens) + ' output · summed request input includes repeated context'
          + ' (native ' + q.terminal_request_stated_at + ')'}];
      }
      if (closed(c, ['status','reason']) && c.status === 'unavailable' && c.reason === 'cost-missing') return out;
      if (!closed(c, ['status','value_usd','unit','native_stated_at','basis','execution_account_verified',
        'billing_account_verified','has_unknown_model_cost','session_epoch_start_time','partial_reasons',
        'interval_or_latest_query_cost_claimed']) || !['cached','partial'].includes(c.status)
        || typeof c.value_usd !== 'number' || !Number.isFinite(c.value_usd) || c.value_usd < 0
        || c.value_usd > Number.MAX_SAFE_INTEGER || c.unit !== 'USD' || c.native_stated_at !== null
        || c.basis !== 'unstated' || c.execution_account_verified !== false || c.billing_account_verified !== false
        || c.interval_or_latest_query_cost_claimed !== false || typeof c.has_unknown_model_cost !== 'boolean'
        || !Number.isSafeInteger(c.session_epoch_start_time) || !Array.isArray(c.partial_reasons)
        || c.partial_reasons.some(function (value) { return !['native-unknown-model-cost','cost-precedes-selected-query'].includes(value); })
        || (c.has_unknown_model_cost && c.status !== 'partial')) return [];
      out.push({kind: 'financial', text: 'Native session cost' + ' (' + c.status + '): $'
        + c.value_usd.toFixed(7) + ' USD (rounded to 7 decimals) · pricing/billing basis unverified'
        + (cli ? ' · execution/billing account unverified' : '')
        + ' · native update time not stated (source observed ' + new Date(v.observed_at_ms).toISOString() + ')'});
      return out;
    } catch (_) { return []; }
  }
  return {lines: lines};
});
