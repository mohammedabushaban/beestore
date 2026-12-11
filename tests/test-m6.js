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
  'dashboard', 'backup', 'maintenance', 'settlements', 'zip', 'xlsx', 'monthReviewPdf',
  'accountingPackage'].forEach(f => require('../js/services/' + f + '.js'));
const Api = require('../js/api/api.js');

function useClock(date) { BeeStore.dates.setClock(() => date); }

test.afterEach(() => BeeStore.dates.resetClock());

function ok(res, label) {
  assert.strictEqual(res.ok, true,
    (label ? label + ': ' : '') + (res.ok ? '' : res.error.message));
  return res.data;
}

async function freshApi(clock, options) {
  useClock(clock || '2026-10-31');
  const repo = new MemoryRepository();
  await repo.open();
  const api = new Api(repo);
  ok(await api.settings.save({
    systemStartDate: (options && options.systemStartDate) || '2026-10-01',
    blockFutureDates: true,
  }), 'settings');
  await BeeStore.chart.ensureSeeded();
  return { repo, api };
}

async function moneyAccounts(api, opts) {
  const o = opts || {};
  const cash = ok(await api.accounts.create({
    name: 'الصندوق', type: 'cash', openingBalanceMinor: o.cash || 0,
  }), 'cash account');
  const bank = ok(await api.accounts.create({
    name: 'البنك', type: 'bank', openingBalanceMinor: o.bank || 0,
  }), 'bank account');
  ok(await api.settings.save({
    systemStartDate: o.systemStartDate || '2026-10-01',
    blockFutureDates: true,
    cashDrawerAccountId: cash.id,
    defaultBankAccountId: bank.id,
    paymentMethods: [
      { id: 'cash', name: 'نقداً', accountId: cash.id },
      { id: 'bank', name: 'تحويل بنكي', accountId: bank.id },
    ],
  }), 'settings with accounts');
  return { cash, bank };
}

test('M6 (v4 R8): migration 10→11 backfills time from createdAt on the same business day only', async () => {
  const local = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 7).toISOString();
  const data = {
    schemaVersion: 10,
    meta: { id: 'meta', schemaVersion: 10, counters: {} },
    collections: {
      sales: [
        { id: 'sal_1', number: 'INV-1', date: '2026-10-05', createdAt: local(2026, 10, 5, 14, 30) },
        { id: 'sal_2', number: 'INV-2', date: '2026-10-01', createdAt: local(2026, 10, 5, 9, 0) },
        { id: 'sal_3', number: 'INV-3', date: '2026-10-06', time: '08:15', createdAt: local(2026, 10, 6, 20, 0) },
      ],
      expenses: [{ id: 'exp_1', date: '2026-10-05', createdAt: local(2026, 10, 5, 8, 5) }],
      stockMovements: [
        { id: 'stm_1', refId: 'sal_1', date: '2026-10-05', createdAt: local(2026, 10, 5, 14, 30) },
        { id: 'stm_2', refId: 'sal_3', date: '2026-10-06', createdAt: local(2026, 10, 6, 20, 0) },
        { id: 'stm_3', date: '2026-10-07', createdAt: local(2026, 10, 7, 11, 45) },
      ],
    },
  };
  const out = await BeeStore.migrations.migrate(data, BeeStore.schemaVersion);
  const C = out.collections;
  assert.strictEqual(out.schemaVersion, 11);
  assert.strictEqual(C.sales[0].time, '14:30:07', 'same-day record gets its creation time');
  assert.strictEqual(C.sales[1].time, undefined, 'a back-dated record never gets an invented time');
  assert.strictEqual(C.sales[2].time, '08:15', 'existing sale times are kept');
  assert.strictEqual(C.expenses[0].time, '08:05:07');
  assert.strictEqual(C.stockMovements[0].time, '14:30:07');
  assert.strictEqual(C.stockMovements[1].time, '08:15', 'a movement takes its document time');
  assert.strictEqual(C.stockMovements[2].time, '11:45:07');
});

test('M6: stock movements carry the document time; lists sort by date then time', async () => {
  const { api } = await freshApi('2026-10-31');
  const acc = await moneyAccounts(api, { cash: 100000 });
  const supplier = ok(await api.suppliers.create({ name: 'مورد' }), 'supplier');
  const product = ok(await api.products.create({ name: 'قميص', defaultCostMinor: 400, defaultPriceMinor: 1000 }), 'p');
  const v = ok(await api.variants.create({ productId: product.id, size: 'M', color: 'x', quantity: 5, costMinor: 400, priceMinor: 1000, date: '2026-10-01' }), 'v');
  const late = ok(await api.purchases.create({ date: '2026-10-10', time: '18:00:00', supplierId: supplier.id, lines: [{ variantId: v.id, qty: 1, unitCostMinor: 400 }] }), 'late');
  const early = ok(await api.purchases.create({ date: '2026-10-10', time: '09:00:00', supplierId: supplier.id, lines: [{ variantId: v.id, qty: 1, unitCostMinor: 400 }] }), 'early');
  assert.deepStrictEqual(ok(await api.purchases.list({}), 'list').map(p => p.id), [late.id, early.id], 'newest time first');
  const card = ok(await api.stock.itemCard(v.id, {}), 'card');
  const purchaseRows = card.rows.filter(r => r.type === 'purchase');
  assert.deepStrictEqual(purchaseRows.map(r => r.time), ['09:00:00', '18:00:00'], 'card sorted by time with document times');
  const e1 = ok(await api.expenses.create({ date: '2026-10-11', time: '20:00:00', amountMinor: 100, categoryName: 'ماء', method: 'cash', accountId: acc.cash.id }), 'e1');
  const e2 = ok(await api.expenses.create({ date: '2026-10-11', time: '07:00:00', amountMinor: 100, categoryName: 'ماء', method: 'cash', accountId: acc.cash.id }), 'e2');
  const expenses = ok(await api.expenses.list({}), 'expenses');
  assert.ok(expenses.findIndex(e => e.id === e1.id) < expenses.findIndex(e => e.id === e2.id));
  // A back-dated document keeps its real creation timestamp.
  const backdated = ok(await api.sales.create({
    date: '2026-10-02', time: '16:20:00', lines: [{ variantId: v.id, qty: 1, unitPriceMinor: 1000 }],
    payments: [{ method: 'cash', amountMinor: 1000 }],
  }), 'backdated');
  assert.strictEqual(backdated.time, '16:20:00');
  assert.notStrictEqual(BeeStore.dates.formatDate(backdated.createdAt), backdated.date, 'createdAt stays the real creation time');
});
