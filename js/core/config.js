(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});
  BeeStore.config = {
    dbName: 'beestore-db',
    dbVersion: 10,
    // L2 §5: keep the current month plus this many previous months in memory.
    memoryWindowMonths: 2,
    fileName: 'db.json',
    backupDir: 'backups',
    backupPrefix: 'db-',
    snapshotCount: 10,
    debounceMs: 3000,
    storageKey: 'beestore-folder-handle',
    handlesDbName: 'beestore-handles',
    lockName: 'beestore-single-tab',
    lockTimeout: 5000,
  };
  // An expense without a category (legacy default «أخرى») posts to 6095
  // «مصاريف أخرى»; every report groups it under that same name so the
  // document and journal reports show one category, not two.
  BeeStore.OTHER_EXPENSE_CATEGORY = 'مصاريف أخرى';
  BeeStore.expenseCategoryLabel = function (name) {
    const n = String(name || '').trim();
    return (!n || n === 'أخرى') ? BeeStore.OTHER_EXPENSE_CATEGORY : n;
  };
  if (typeof module !== 'undefined') module.exports = BeeStore.config;
})(typeof window !== 'undefined' ? window : globalThis);
