(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OrchestraLiteMigration = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LEGACY_KEY = 'orchestra-lite:v1';
  const IMPORTED_KEY = 'orchestra.lite-legacy-imported.v1';

  // Import the original UI-only app before loading the board. The original value
  // is always retained as a local backup, including on rejected/failed imports.
  async function migrate({ runtime, storage, fetch, onWarning = () => {}, onImported = () => {} }) {
    if (runtime?.lite !== true) return { skipped: true };
    try {
      if (storage.getItem(IMPORTED_KEY) === 'true') return { skipped: true };
      const raw = storage.getItem(LEGACY_KEY);
      if (!raw) return { skipped: true };
      const state = JSON.parse(raw);
      const response = await fetch('/api/lite/import-legacy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state }),
      });
      const result = await response.json();
      if (response.status === 409) {
        onWarning('Your previous Lite data is still saved in this browser. It was not imported because this board already has data.');
        return { skipped: true, conflict: true };
      }
      if (!response.ok || result?.ok !== true) throw new Error(result?.error || 'Import request failed');
      if (result.imported) {
        // Failure to store the marker must not turn a successful import into an
        // error. The server also refuses to overwrite an existing board.
        try { storage.setItem(IMPORTED_KEY, 'true'); } catch {}
        onImported(state);
      }
      return result;
    } catch (err) {
      onWarning(`Previous Lite data could not be imported: ${err.message}. The original browser backup is unchanged.`);
      return { imported: false, error: err.message };
    }
  }

  return { migrate, LEGACY_KEY, IMPORTED_KEY };
});
