const { types } = require('node:util');

// Reuse only the ordinary own-data shape produced by these normalizers. Do not
// invoke getters/Proxy traps or retain properties a fresh normalized value drops.
function canonicalDescriptors(value, prototype) {
  if (!value || typeof value !== 'object' || types.isProxy(value)
    || prototype === Array.prototype && !Array.isArray(value)
    || Object.getPrototypeOf(value) !== prototype) return null;
  return Object.getOwnPropertyDescriptors(value);
}

function reuseCanonicalDataObject(previous, normalized, legacyRowKeyOrder = false) {
  const a = canonicalDescriptors(previous, Object.prototype);
  const b = canonicalDescriptors(normalized, Object.prototype);
  if (!a || !b) return normalized;
  const keys = Reflect.ownKeys(a);
  const normalizedKeys = Reflect.ownKeys(b);
  if (keys.length !== normalizedKeys.length) return normalized;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    const x = a[key], y = Object.hasOwn(b, key) ? b[key] : null;
    if (legacyRowKeyOrder !== true && key !== normalizedKeys[index]
      || typeof key !== 'string' || !y || !Object.hasOwn(x, 'value') || !Object.hasOwn(y, 'value')
      || !x.enumerable || !x.configurable || !x.writable
      || !y.enumerable || !y.configurable || !y.writable
      || x.value !== y.value || x.value !== null && !['string', 'number', 'boolean'].includes(typeof x.value)) return normalized;
  }
  return previous;
}

function reuseCanonicalRowArray(previous, normalized) {
  const a = canonicalDescriptors(previous, Array.prototype);
  const b = canonicalDescriptors(normalized, Array.prototype);
  if (!a || !b || Reflect.ownKeys(a).length !== Reflect.ownKeys(b).length) return normalized;
  for (const key of Reflect.ownKeys(b)) {
    const x = Object.hasOwn(a, key) ? a[key] : null, y = b[key];
    if (!x || !Object.hasOwn(x, 'value') || x.value !== y.value
      || x.enumerable !== y.enumerable || x.configurable !== y.configurable || x.writable !== y.writable) return normalized;
  }
  return previous;
}

module.exports = {
  reuseCanonicalDataObject,
  reuseCanonicalRowArray,
};
