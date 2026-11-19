/**
 * sqlite.mjs — load node:sqlite's DatabaseSync once, quietly.
 *
 * node:sqlite is stable in behavior but still flagged experimental in some
 * Node lines. Importing it prints an "SQLite is an experimental feature"
 * warning; this silences only that one warning and leaves every other
 * warning alone. Shared by tracker.mjs and lib/jobs-db.mjs.
 *
 * @returns {Promise<Function|null>} the DatabaseSync class, or null when this
 *   Node has no node:sqlite (needs Node >= 22.13). Callers print their own
 *   message for null.
 */
export async function loadDatabaseSync() {
  const origEmit = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const text = typeof warning === 'string' ? warning : warning?.message || '';
    if (text.includes('SQLite is an experimental feature')) return;
    return origEmit.call(process, warning, ...args);
  };
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return DatabaseSync;
  } catch {
    return null;
  } finally {
    process.emitWarning = origEmit; // the warning fires at import time — safe to restore here
  }
}
