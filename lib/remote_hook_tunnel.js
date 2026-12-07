const path = require('path');

function isStableInstance({ dataDir = process.env.ORCHESTRA_DATA_DIR, localPort } = {}) {
  const normalized = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (normalized) {
    const parts = path.normalize(normalized).split(path.sep).filter(Boolean);
    if (parts.length >= 2 && parts[parts.length - 2] === '.orchestra' && parts[parts.length - 1] === 'stable') {
      return true;
    }
  }
  return Number(localPort) === 47824;
}

module.exports = {
  isStableInstance,
};
