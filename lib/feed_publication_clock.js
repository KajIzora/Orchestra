'use strict';
// Recording evidence only: sample immediately before a trusted synchronous
// serializer, retain only after it returns successfully. Not source authority,
// an HTTP delivery receipt, or a replacement for post-publication observation.
const types = require('node:util').types;
const CONTRACT = 'feed-synchronous-publication-v1';
function validatePublicationClock(value, observedAt, source) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== 2 || !Object.hasOwn(value, 'contract') || !Object.hasOwn(value, 'at_ms')) throw Error('Invalid feed publication clock');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (!Object.hasOwn(descriptors.contract, 'value') || !Object.hasOwn(descriptors.at_ms, 'value')
    || descriptors.contract.value !== CONTRACT || !Number.isSafeInteger(descriptors.at_ms.value) || descriptors.at_ms.value <= 0
    || observedAt !== undefined && (!Number.isSafeInteger(observedAt) || descriptors.at_ms.value > observedAt)) throw Error('Invalid feed publication clock');
  // Source-qualified rows also carry a clock from feed assembly. This is
  // independent of both the source observation and the later serialization.
  if (source !== undefined && (!source || ![source.sourceAt, source.assembledAt].every(t => Number.isSafeInteger(t) && t > 0)
    || source.sourceAt > source.assembledAt || source.assembledAt > descriptors.at_ms.value)) {
    throw Error('Feed assembly clock outside its observed source and publication');
  }
  return { contract: CONTRACT, at_ms: descriptors.at_ms.value };
}
function requireSynchronousPublisher(publish) {
  if (typeof publish !== 'function' || types.isAsyncFunction(publish) || types.isGeneratorFunction(publish)) throw TypeError('synchronous feed publication required');
}
function requireSynchronousResult(result) {
  if (types.isPromise(result)) {
    // Refuse evidence immediately and suppress an otherwise unhandled rejection;
    // never await a publisher or invoke an arbitrary thenable's method.
    Promise.prototype.then.call(result, undefined, () => {});
    throw TypeError('synchronous feed publication required');
  }
  if (result != null && ['object', 'function'].includes(typeof result)
    && (types.isProxy(result) || 'then' in result)) throw TypeError('synchronous feed publication required');
}
module.exports = { CONTRACT, validatePublicationClock, requireSynchronousPublisher, requireSynchronousResult };
