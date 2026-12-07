const fs = require('fs');

/**
 * Suffix for timestamped Orchestra config backups.
 * @param {number} [timestampMs]
 */
function orchestraBackupSuffix(timestampMs = Date.now()) {
  return `.orchestra-backup-${timestampMs}`;
}

/**
 * Copy an existing local config file before Orchestra modifies it.
 * @param {string} filePath
 * @returns {string|null} backup path, or null when the source file did not exist
 */
function backupLocalHookConfigFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const backupPath = filePath + orchestraBackupSuffix();
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

module.exports = {
  orchestraBackupSuffix,
  backupLocalHookConfigFile,
};
