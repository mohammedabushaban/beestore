class FakeStorage {
  constructor() { this.map = new Map(); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(String(key), String(value)); }
  removeItem(key) { this.map.delete(key); }
  clear() { this.map.clear(); }
}
global.localStorage = new FakeStorage();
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
require('../js/services/purchaseDrafts.js');

async function shop() {
  const { repo, api } = await freshApi('2026-10-31');
  await moneyAccounts(api, { cash: 100000 });
  const supplier = ok(await api.suppliers.create({ name: 'مورد' }), 'supplier');
  const product = ok(await api.products.create({ name: 'قميص', defaultCostMinor: 2000, defaultPriceMinor: 3000 }), 'product');
  // Existing stock: 5 units at 20.00.
  const variant = ok(await api.variants.create({
    productId: product.id, size: 'M', color: 'أزرق', quantity: 5, costMinor: 2000, priceMinor: 3000, date: '2026-10-01',
  }), 'variant');
  return { repo, api, supplier, variant };
}

test('M9 (v4 R11.2): landed costs go into inventory cost and the average', async () => {
  const { repo, api, supplier, variant } = await shop();
  // Buy 10 units at 20.00 with 30.00 shipping → landed unit cost 23.00.
  const p = ok(await api.purchases.create({
    date: '2026-10-05', supplierId: supplier.id, extraCostsMinor: 3000, extraCostsNote: 'شحن',
    lines: [{ variantId: variant.id, qty: 10, unitCostMinor: 2000 }],
  }), 'purchase');
  assert.strictEqual(p.totalMinor, 23000, 'the shipping is owed with the invoice');
  assert.strictEqual(p.lines[0].inventoryValueMinor, 23000);
  assert.strictEqual(p.lines[0].netUnitCostMinor, 2300, 'landed unit cost 23.00');
  const v = ok(await api.variants.get(variant.id), 'variant');
  // (5 × 20.00 + 230.00) ÷ 15 = 22.00
  assert.strictEqual(v.costMinor, 2200, 'weighted average 22.00');
  const tb = await BeeStore.journal.trialBalance({ asOf: '2026-10-31' });
  const bal = (code) => (tb.accounts.find(a => a.code === code) || {}).balanceMinor || 0;
  assert.strictEqual(bal('2010'), -23000, 'AP includes the landed cost');
  assert.strictEqual(bal('1200'), 10000 + 23000, 'inventory carries it, no expense');
  // A return refunds the supplier's price only; the landed share stays a cost.
  const ret = ok(await api.purchaseReturns.create({
    purchaseId: p.id, date: '2026-10-06', lines: [{ purchaseLineIndex: 0, qty: 1 }], mode: 'reduce_payable',
  }), 'return');
  assert.strictEqual(ret.totalMinor, 2000);
  const integrity = ok(await api.maintenance.integrityCheck(), 'integrity');
  assert.deepStrictEqual(integrity.errors.filter(e => e.check === 'purchase-math'), []);
  void repo;
});

test('M9: line discounts, invoice discount and landed costs allocate exactly', async () => {
  const { api, supplier, variant } = await shop();
  const product2 = ok(await api.products.create({ name: 'بنطال', defaultCostMinor: 1000, defaultPriceMinor: 2000 }), 'p2');
  const v2 = ok(await api.variants.create({ productId: product2.id, size: 'L', color: 'أسود', quantity: 1, costMinor: 1000, priceMinor: 2000, date: '2026-10-01' }), 'v2');
  const p = ok(await api.purchases.create({
    date: '2026-10-05', supplierId: supplier.id, discountMinor: 1000, extraCostsMinor: 999,
    lines: [{ variantId: variant.id, qty: 3, unitCostMinor: 2000, lineDiscountMinor: 500 },
      { variantId: v2.id, qty: 7, unitCostMinor: 1000 }],
  }), 'purchase');
  assert.strictEqual(p.subtotalMinor, 5500 + 7000);
  assert.strictEqual(p.totalMinor, 12500 - 1000 + 999);
  assert.strictEqual(p.lines.reduce((s, l) => s + l.inventoryValueMinor, 0), p.totalMinor, 'parts sum exactly');
  assert.strictEqual(p.lines.reduce((s, l) => s + l.landedCostMinor, 0), 999);
});

test('M9: a purchase never changes the selling price unless a new price is entered', async () => {
  const { api, supplier, variant } = await shop();
  ok(await api.purchases.create({ date: '2026-10-05', supplierId: supplier.id, lines: [{ variantId: variant.id, qty: 1, unitCostMinor: 2500 }] }), 'p1');
  assert.strictEqual(ok(await api.variants.get(variant.id), 'v').priceMinor, 3000, 'price unchanged');
  const p2 = ok(await api.purchases.create({ date: '2026-10-06', supplierId: supplier.id,
    lines: [{ variantId: variant.id, qty: 1, unitCostMinor: 2500, newPriceMinor: 3500 }] }), 'p2');
  assert.strictEqual(ok(await api.variants.get(variant.id), 'v').priceMinor, 3500, 'explicit new price applied');
  assert.strictEqual(p2.lines[0].priceBeforeMinor, 3000);
});

test('M9: margin check prompts when cost reaches the price or the margin is too low', async () => {
  const { api, variant } = await shop();
  const [ok1] = ok(await api.purchases.marginCheck({ lines: [{ variantId: variant.id, qty: 10, unitCostMinor: 2000 }] }), 'm1');
  assert.strictEqual(ok1.warning, null, '33% margin is fine');
  const [low] = ok(await api.purchases.marginCheck({ lines: [{ variantId: variant.id, qty: 10, unitCostMinor: 2600 }] }), 'm2');
  assert.strictEqual(low.warning, 'low_margin');
  const [above] = ok(await api.purchases.marginCheck({
    lines: [{ variantId: variant.id, qty: 10, unitCostMinor: 2800 }], extraCostsMinor: 3000,
  }), 'm3');
  assert.strictEqual(above.landedUnitCostMinor, 3100);
  assert.strictEqual(above.warning, 'cost_above_price', 'landed cost exceeds the old price');
  assert.ok(above.suggestedPriceMinor >= Math.round(3100 / 0.8), 'suggestion keeps the minimum margin');
  const [fixed] = ok(await api.purchases.marginCheck({
    lines: [{ variantId: variant.id, qty: 10, unitCostMinor: 2800, newPriceMinor: above.suggestedPriceMinor }], extraCostsMinor: 3000,
  }), 'm4');
  assert.strictEqual(fixed.warning, null, 'applying the suggested price clears the prompt');
});

test('M9 (v4 R11.1): a draft has no stock or ledger effect until it is posted', async () => {
  const { api, supplier, variant } = await shop();
  global.localStorage.clear();
  const draft = ok(await api.purchaseDrafts.save({
    supplierId: supplier.id, supplierName: 'مورد', date: '2026-10-07', supplierInvoiceNo: 'S-77',
    extraCostsMinor: 500, lines: [{ variantId: variant.id, productName: 'قميص', qty: 4, unitCostMinor: 2000 }],
  }), 'draft');
  assert.strictEqual(draft.totalMinor, 8500);
  assert.strictEqual(ok(await api.variants.get(variant.id), 'v').quantity, 5, 'no stock effect');
  assert.strictEqual(ok(await api.purchases.list({}), 'list').length, 0, 'not a purchase yet');
  assert.strictEqual(ok(await api.suppliers.balance(supplier.id), 'bal'), 0);
  assert.strictEqual(ok(await api.purchaseDrafts.list(), 'drafts').length, 1);
  const posted = ok(await api.purchaseDrafts.post(draft.id), 'post');
  assert.strictEqual(posted.supplierInvoiceNo, 'S-77');
  assert.strictEqual(ok(await api.variants.get(variant.id), 'v').quantity, 9);
  assert.strictEqual(ok(await api.purchaseDrafts.list(), 'drafts').length, 0, 'draft removed after posting');
  assert.strictEqual(ok(await api.suppliers.balance(supplier.id), 'bal'), 8500);
});
