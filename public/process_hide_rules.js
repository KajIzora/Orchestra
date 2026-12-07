/*
 * Persistent process-picker hide rules.
 *
 * Loadable in both environments:
 *   - browser: window.ProcessHideRules
 *   - Node:    require('../public/process_hide_rules')
 *
 * Rules match the full command line. Exact and wildcard rules are case-sensitive;
 * regular expressions accept either a bare expression or /expression/flags.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ProcessHideRules = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MATCH_TYPES = new Set(['exact', 'wildcard', 'regex']);
  var SCOPES = new Set(['any', 'local', 'remote']);

  function normalizeRule(rule) {
    if (!rule || typeof rule !== 'object') return null;
    var pattern = String(rule.pattern || '').trim();
    var matchType = MATCH_TYPES.has(rule.matchType) ? rule.matchType : 'exact';
    var scope = SCOPES.has(rule.scope) ? rule.scope : 'any';
    if (!pattern) return null;
    return {
      id: String(rule.id || ''),
      pattern: pattern,
      matchType: matchType,
      scope: scope,
      host: scope === 'remote' ? String(rule.host || '').trim() : '',
      createdAt: Number.isFinite(Number(rule.createdAt)) ? Number(rule.createdAt) : 0,
    };
  }

  function parseRegexPattern(pattern) {
    var text = String(pattern || '');
    if (text.charAt(0) === '/') {
      var end = text.lastIndexOf('/');
      if (end > 0) {
        var body = text.slice(1, end);
        var flags = text.slice(end + 1);
        return new RegExp(body, flags);
      }
    }
    return new RegExp(text);
  }

  function wildcardRegex(pattern) {
    var escaped = String(pattern || '')
      .replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
      .replace(/\\\*/g, '.*')
      .replace(/\\\?/g, '.');
    return new RegExp('^' + escaped + '$');
  }

  function validateRule(rule) {
    var normalized = normalizeRule(rule);
    if (!normalized) return { ok: false, error: 'Enter a command pattern.' };
    try {
      if (normalized.matchType === 'wildcard') wildcardRegex(normalized.pattern);
      if (normalized.matchType === 'regex') parseRegexPattern(normalized.pattern);
    } catch (err) {
      return { ok: false, error: 'Invalid RegEx: ' + err.message };
    }
    return { ok: true, rule: normalized };
  }

  function processLocation(process) {
    var remote = Boolean(process && (process.source === 'ssh' || process.host));
    return {
      scope: remote ? 'remote' : 'local',
      host: remote ? String(process.host || '').trim() : '',
    };
  }

  function ruleMatchesProcess(rule, process) {
    var checked = validateRule(rule);
    if (!checked.ok || !process) return false;
    var normalized = checked.rule;
    var location = processLocation(process);
    if (normalized.scope !== 'any' && normalized.scope !== location.scope) return false;
    if (normalized.host && normalized.host !== location.host) return false;

    var command = String(process.command || '').trim();
    if (normalized.matchType === 'exact') return command === normalized.pattern;
    if (normalized.matchType === 'wildcard') return wildcardRegex(normalized.pattern).test(command);
    return parseRegexPattern(normalized.pattern).test(command);
  }

  function filterVisibleProcesses(processes, rules) {
    var safeRules = Array.isArray(rules) ? rules : [];
    return (Array.isArray(processes) ? processes : []).filter(function (process) {
      return !safeRules.some(function (rule) {
        return ruleMatchesProcess(rule, process);
      });
    });
  }

  function exactRuleForProcess(process, options) {
    var opts = options || {};
    var location = processLocation(process);
    return normalizeRule({
      id: opts.id || '',
      pattern: String((process && process.command) || '').trim(),
      matchType: 'exact',
      scope: location.scope,
      host: location.host,
      createdAt: opts.createdAt || Date.now(),
    });
  }

  function sameRule(left, right) {
    var a = normalizeRule(left);
    var b = normalizeRule(right);
    return Boolean(
      a &&
        b &&
        a.pattern === b.pattern &&
        a.matchType === b.matchType &&
        a.scope === b.scope &&
        a.host === b.host
    );
  }

  return {
    normalizeRule: normalizeRule,
    validateRule: validateRule,
    ruleMatchesProcess: ruleMatchesProcess,
    filterVisibleProcesses: filterVisibleProcesses,
    exactRuleForProcess: exactRuleForProcess,
    sameRule: sameRule,
  };
});
