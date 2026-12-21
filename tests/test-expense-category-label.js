const { test } = require('node:test');
const assert = require('node:assert');

global.window = global.window || global;
require('../js/core/namespace.js');
const BeeStore = global.window.BeeStore;

['config', 'money', 'dates', 'ids', 'validate', 'errors', 'chartSeed']
  .forEach(f => require('../js/core/' + f + '.js'));
require('../js/storage/repository.js');
const MemoryRepository = require('../js/storage/memoryRepository.js');
require('../js/storage/migrations.js');
['settings', 'auth', 'audit', 'accounts', 'categories', 'products', 'variants',
  'stock', 'sales', 'customers', 'returns', 'purchases', 'purchaseReturns',
  'suppliers', 'expenses', 'employees', 'payroll', 'fixedAssets', 'transactions',
  'periods', 'chartOfAccounts', 'journal', 'posting', 'journalIntegrity', 'dailyClosing', 'reports',
  'dashboard', 'backup', 'maintenance'].forEach(f => require('../js/services/' + f + '.js'));
const Api = require('../js/api/api.js');

function useClock(date) { BeeStore.dates.setClock(() => date); }
test.afterEach(() => BeeStore.dates.resetClock());

function ok(res, label) {
  assert.strictEqual(res.ok, true,
    (label ? label + ': ' : '') + (res.ok ? '' : res.error.message));
  return res.data;
}

async function freshApi(clock) {
  useClock(clock || '2026-11-30');
  const repo = new MemoryRepository();
  await repo.open();
  const api = new Api(repo);
  ok(await api.settings.save({
    systemStartDate: '2026-11-01',
    blockFutureDates: true,
  }), 'settings');
  await BeeStore.chart.ensureSeeded();
  return { repo, api };
}


/**
 * The adjustment dialog asks what a quantity change means. «تصحيح رصيد
 * افتتاحي» (treatment 'opening') goes straight to opening equity 3030 and
 * never touches the P&L; a real count difference (default 'count') stays a
 * stock gain/loss (5020). All three P&L routes must agree.
 */
/**
 * An expense saved without a category (legacy default «أخرى») posts to 6095
 * «مصاريف أخرى». Document, summary and journal reports must group it under
 * that one name, so the parity report has no category-name differences.
 */
test('uncategorised expenses are «مصاريف أخرى» on every route (parity by category)', async () => {
  const { repo, api } = await freshApi();
  ok(await api.accounts.create({ name: 'الصندوق', type: 'cash', openingBalanceMinor: 100000 }), 'cash');
  ok(await api.expenses.create({ date: '2026-11-05', amountMinor: 2000, method: 'cash' }), 'no category');
  const legacy = ok(await api.expenses.create({ date: '2026-11-06', amountMinor: 3000, method: 'cash' }), 'legacy');
  // An expense saved by an older version kept the bare default «أخرى».
  const stored = await repo.get('expenses', legacy.id);
  assert.strictEqual(stored.categoryName, 'مصاريف أخرى', 'new expenses use the account name');
  await repo.transaction(async (tx) => { tx.put('expenses', { ...stored, categoryName: 'أخرى' }); });

  for (const opts of [{}, { legacy: true }, { journal: true }]) {
    const pnl = ok(await api.reports.profitAndLoss('2026-11-01', '2026-11-30', opts), JSON.stringify(opts));
    assert.deepStrictEqual(pnl.expensesByCategory, { 'مصاريف أخرى': 5000 }, JSON.stringify(opts));
  }
  const parity = ok(await api.reports.parityReport(), 'parity');
  assert.deepStrictEqual(parity.failures.filter(f => f.scope === 'pnl-category'), []);
  assert.strictEqual(BeeStore.expenseCategoryLabel(''), 'مصاريف أخرى');
  assert.strictEqual(BeeStore.expenseCategoryLabel('كهرباء'), 'كهرباء');
});
