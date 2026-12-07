'use strict';

// Build metadata describes an observed producer. Admission uses its actual
// files, process lineage, protocol and current query, never a resource catalog.
const nativeVersion = value => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function sourceFacts(facts) {
  return !!facts && nativeVersion(facts.version) && digest(facts.native?.sha256)
    && digest(facts.host?.sha256) && (facts.directTextOnly === undefined || facts.directTextOnly === true);
}
module.exports = { nativeVersion, digest, sourceFacts };
