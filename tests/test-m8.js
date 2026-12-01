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
require('../js/services/csv.js');
require('../js/ui/statementView.js');

async function shop() {
  const { repo, api } = await freshApi('2026-10-31');
  await moneyAccounts(api, { cash: 100000 });
  const customer = ok(await api.customers.create({ name: 'زبون', phone: '0599000001', openingBalanceMinor: 500 }), 'customer');
  const supplier = ok(await api.suppliers.create({ name: 'مورد', openingBalanceMinor: 700 }), 'supplier');
  const shirt = ok(await api.products.create({ name: 'قميص', defaultCostMinor: 400, defaultPriceMinor: 1000 }), 'shirt');
  const pants = ok(await api.products.create({ name: 'بنطال', defaultCostMinor: 600, defaultPriceMinor: 1500 }), 'pants');
  const socks = ok(await api.products.create({ name: 'جوارب', defaultCostMinor: 100, defaultPriceMinor: 300 }), 'socks');
  const mk = (p, size, color) => api.variants.create({
    productId: p.id, size, color, quantity: 10, costMinor: p.defaultCostMinor, priceMinor: p.defaultPriceMinor, date: '2026-10-01',
  });
  const v1 = ok(await mk(shirt, 'M', 'أحمر'), 'v1');
  const v2 = ok(await mk(pants, 'L', 'أسود'), 'v2');
  const v3 = ok(await mk(socks, '-', 'أبيض'), 'v3');
  return { repo, api, customer, supplier, v1, v2, v3 };
}

test('M8 (v4 R10): customer statement rows name the items and reconcile with the balance', async () => {
  const { api, customer, v1, v2, v3 } = await shop();
  const sale = ok(await api.sales.create({
    date: '2026-10-05', time: '10:00', customerId: customer.id,
    lines: [{ variantId: v1.id, qty: 2, unitPriceMinor: 1000 }, { variantId: v2.id, qty: 1, unitPriceMinor: 1500 },
      { variantId: v3.id, qty: 3, unitPriceMinor: 300 }],
    payments: [{ method: 'cash', amountMinor: 1000 }],
  }), 'sale');
  ok(await api.customers.receivePayment({ customerId: customer.id, amountMinor: 1200, method: 'cash', date: '2026-10-07' }), 'pay');
  ok(await api.returns.create({ saleId: sale.id, date: '2026-10-08', lines: [{ saleLineIndex: 0, qty: 1 }], refundMode: 'customer_credit' }), 'ret');
  ok(await api.customers.writeOff({ customerId: customer.id, amountMinor: 100, date: '2026-10-09', reason: 'تسوية' }), 'wo');

  const ledger = ok(await api.customers.ledger(customer.id, {}), 'ledger');
  const saleRow = ledger.rows.find(r => r.type === 'sale');
  assert.strictEqual(saleRow.description, 'قميص (M/أحمر) × 2، بنطال (L/أسود) × 1 + 1 أخرى');
  assert.strictEqual(saleRow.items.length, 3);
  assert.ok(ledger.rows.some(r => r.type === 'return' && r.description.indexOf('قميص (M/أحمر) × 1') === 0));
  assert.ok(ledger.rows.some(r => r.type === 'write_off' && r.description.indexOf('تسوية') >= 0));
  assert.ok(ledger.rows.some(r => r.type === 'sale_payment' && r.description.indexOf('نقد') >= 0));
  assert.strictEqual(ledger.openingMinor, 500);
  assert.strictEqual(ledger.closingMinor, ok(await api.customers.balance(customer.id), 'balance'));
  // Running balance is consistent row by row.
  let running = ledger.openingMinor;
  for (const r of ledger.rows) { running += r.debitMinor - r.creditMinor; assert.strictEqual(r.balanceMinor, running); }

  // A period: opening = balance the day before, closing = balance at the end.
  const ranged = ok(await api.customers.ledger(customer.id, { from: '2026-10-07', to: '2026-10-08' }), 'ranged');
  assert.strictEqual(ranged.openingMinor, ok(await api.customers.balance(customer.id, '2026-10-06'), 'b6'));
  assert.strictEqual(ranged.closingMinor, ok(await api.customers.balance(customer.id, '2026-10-08'), 'b8'));
  assert.strictEqual(ranged.rows.length, 2);

  // The item toggle expands every document into sub-rows (screen, print, CSV).
  const plain = BeeStore.statementView.buildRows(ledger, false);
  const detailed = BeeStore.statementView.buildRows(ledger, true);
  assert.strictEqual(plain.filter(r => r.kind === 'item').length, 0);
  assert.strictEqual(detailed.filter(r => r.kind === 'item').length, 4, '3 sale lines + 1 returned line');
  assert.ok(detailed.some(r => r.kind === 'item' && r.cells[3].indexOf('جوارب') >= 0 && r.cells[3].indexOf('3 × 3.00 = 9.00') >= 0));
  assert.ok(BeeStore.statementView.buildHtml(ledger, true, { title: 'كشف' }).indexOf('جوارب') >= 0);
  assert.strictEqual(BeeStore.statementView.buildHtml(ledger, false, { title: 'كشف' }).indexOf('جوارب'), -1);
  const csv = BeeStore.statementView.toCsv(ledger, true);
  assert.ok(csv.indexOf('التاريخ والوقت') >= 0 && csv.indexOf('جوارب') >= 0);
});

test('M8: supplier statement names purchased items and equals the payable', async () => {
  const { api, supplier, v1, v2 } = await shop();
  const p = ok(await api.purchases.create({
    date: '2026-10-06', supplierId: supplier.id,
    lines: [{ variantId: v1.id, qty: 5, unitCostMinor: 400 }, { variantId: v2.id, qty: 2, unitCostMinor: 600 }],
    payments: [{ method: 'cash', amountMinor: 1000 }],
  }), 'purchase');
  assert.strictEqual(p.lines[0].productName, 'قميص', 'purchase lines snapshot the item name');
  ok(await api.suppliers.pay({ supplierId: supplier.id, amountMinor: 500, method: 'cash', date: '2026-10-07' }), 'pay');
  ok(await api.purchaseReturns.create({ purchaseId: p.id, date: '2026-10-08', lines: [{ purchaseLineIndex: 0, qty: 1 }], mode: 'reduce_payable' }), 'ret');
  const ledger = ok(await api.suppliers.ledger(supplier.id, {}), 'ledger');
  const row = ledger.rows.find(r => r.type === 'purchase');
  assert.strictEqual(row.description, 'قميص (M/أحمر) × 5، بنطال (L/أسود) × 2');
  assert.strictEqual(row.creditMinor, 3200);
  assert.strictEqual(ledger.closingMinor, ok(await api.suppliers.balance(supplier.id, '2026-10-31'), 'balance'));
});

test('M8: item card running quantity equals current stock; period opening is consistent', async () => {
  const { api, customer, supplier, v1 } = await shop();
  ok(await api.purchases.create({ date: '2026-10-03', supplierId: supplier.id, lines: [{ variantId: v1.id, qty: 4, unitCostMinor: 450 }] }), 'buy');
  const sale = ok(await api.sales.create({ date: '2026-10-05', customerId: customer.id, lines: [{ variantId: v1.id, qty: 3, unitPriceMinor: 1000 }] }), 'sell');
  ok(await api.returns.create({ saleId: sale.id, date: '2026-10-06', lines: [{ saleLineIndex: 0, qty: 1 }], refundMode: 'customer_credit' }), 'ret');
  const card = ok(await api.stock.itemCard(v1.id, {}), 'card');
  assert.strictEqual(card.productName, 'قميص');
  assert.deepStrictEqual(card.rows.map(r => r.type), ['opening', 'purchase', 'sale', 'sale_return']);
  const variant = ok(await api.variants.get(v1.id), 'variant');
  assert.strictEqual(card.closingQty, variant.quantity, 'running quantity equals current stock');
  assert.strictEqual(card.closingQty, 10 + 4 - 3 + 1);
  assert.strictEqual(card.closingValueMinor, BeeStore.stock.ensureValue(variant), 'running value equals tracked value');
  assert.strictEqual(card.rows[2].document.number, sale.number, 'linked to its invoice');
  assert.strictEqual(card.rows[2].qtyOut, 3);
  const ranged = ok(await api.stock.itemCard(v1.id, { from: '2026-10-05' }), 'ranged');
  assert.strictEqual(ranged.openingQty, 14);
  assert.strictEqual(ranged.rows.length, 2);
  assert.strictEqual(ranged.closingQty, 12);
});
