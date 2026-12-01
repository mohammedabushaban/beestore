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

async function setup(clock) {
  const { repo, api } = await freshApi(clock || '2026-10-31');
  const acc = await moneyAccounts(api, { cash: 100000 });
  const customer = ok(await api.customers.create({ name: 'زبون آجل', phone: '0599000001' }), 'customer');
  const product = ok(await api.products.create({ name: 'قميص', defaultCostMinor: 1000, defaultPriceMinor: 10000 }), 'product');
  const variant = ok(await api.variants.create({
    productId: product.id, size: 'M', color: 'أزرق', quantity: 50, costMinor: 1000, priceMinor: 10000, date: '2026-10-01',
  }), 'variant');
  return { repo, api, acc, customer, variant };
}

test('M4 (v4 R6): credit sales count as sales, not as money received', async () => {
  const { api, acc, customer, variant } = await setup();
  // Day 1: invoice A 300.00 cash, invoice B 200.00 on credit.
  ok(await api.sales.create({
    date: '2026-10-10', lines: [{ variantId: variant.id, qty: 3, unitPriceMinor: 10000 }],
    payments: [{ method: 'cash', amountMinor: 30000 }],
  }), 'A');
  ok(await api.sales.create({
    date: '2026-10-10', customerId: customer.id, lines: [{ variantId: variant.id, qty: 2, unitPriceMinor: 10000 }],
  }), 'B');
  const day1 = ok(await api.dailyClosings.report('2026-10-10'), 'day 1 report');
  assert.strictEqual(day1.breakdown.invoicedMinor, 50000);
  assert.strictEqual(day1.breakdown.collectedAtSaleMinor, 30000);
  assert.strictEqual(day1.breakdown.creditMinor, 20000);
  assert.strictEqual(day1.breakdown.receivedMinor, 30000);
  assert.strictEqual(day1.expectedCashMinor - day1.openingCashMinor, 30000, 'credit never enters the drawer');
  const pnlDay1 = ok(await api.reports.profitAndLoss('2026-10-10', '2026-10-10'), 'pnl 1');

  // Day 2: the customer pays 200.00.
  ok(await api.customers.receivePayment({ customerId: customer.id, amountMinor: 20000, method: 'cash', date: '2026-10-11' }), 'pay');
  const day2 = ok(await api.dailyClosings.report('2026-10-11'), 'day 2 report');
  assert.strictEqual(day2.breakdown.invoicedMinor, 0, 'no sales on day 2');
  assert.strictEqual(day2.breakdown.collectedReceivablesMinor, 20000);
  assert.strictEqual(day2.breakdown.receivedMinor, 20000);
  assert.strictEqual(day2.expectedCashMinor - day2.openingCashMinor, 20000);
  const pnlDay2 = ok(await api.reports.profitAndLoss('2026-10-11', '2026-10-11'), 'pnl 2');
  assert.strictEqual(pnlDay2.netSales, 0, 'a collection is not a sale');
  const pnlBoth = ok(await api.reports.profitAndLoss('2026-10-10', '2026-10-11'), 'pnl both');
  assert.strictEqual(pnlBoth.netProfit, pnlDay1.netProfit, 'collecting does not change profit');

  // Month view and the days table.
  const month = ok(await api.reports.monthReview('2026-10'), 'month');
  assert.strictEqual(month.salesBreakdown.creditMinor, 20000);
  assert.strictEqual(month.customers.newCredit, 20000, 'new credit is the credit created, even after it was paid');
  assert.strictEqual(month.customers.collected, 20000);
  const days = ok(await api.dailyClosings.daysInMonth('2026-10'), 'days');
  const row10 = days.days.find(r => r.date === '2026-10-10');
  const row11 = days.days.find(r => r.date === '2026-10-11');
  assert.deepStrictEqual([row10.salesMinor, row10.creditMinor], [50000, 20000]);
  assert.strictEqual(row11.collectionsMinor, 20000);
  void acc;
});

test('M4: the dashboard splits today\'s sales into received and credit', async () => {
  const { api, customer, variant } = await setup('2026-10-31');
  ok(await api.sales.create({
    date: '2026-10-31', lines: [{ variantId: variant.id, qty: 1, unitPriceMinor: 10000 }],
    payments: [{ method: 'cash', amountMinor: 10000 }],
  }), 'cash');
  ok(await api.sales.create({
    date: '2026-10-31', customerId: customer.id, lines: [{ variantId: variant.id, qty: 1, unitPriceMinor: 10000 }],
    payments: [{ method: 'cash', amountMinor: 4000 }],
  }), 'partial');
  const d = ok(await api.dashboard.get(), 'dashboard');
  assert.strictEqual(d.today.revenue, 20000);
  assert.strictEqual(d.today.breakdown.collectedAtSaleMinor, 14000);
  assert.strictEqual(d.today.breakdown.creditMinor, 6000);
  assert.strictEqual(d.today.breakdown.creditInvoiceCount, 1);
});

test('M4: change and overpayment kept as credit are reported correctly', async () => {
  const { api, customer, variant } = await setup();
  ok(await api.sales.create({
    date: '2026-10-12', lines: [{ variantId: variant.id, qty: 1, unitPriceMinor: 10000 }],
    payments: [{ method: 'cash', amountMinor: 15000 }], overpaymentMode: 'change',
  }), 'with change');
  ok(await api.sales.create({
    date: '2026-10-12', customerId: customer.id, lines: [{ variantId: variant.id, qty: 1, unitPriceMinor: 10000 }],
    payments: [{ method: 'cash', amountMinor: 12000 }], overpaymentMode: 'customer_credit',
  }), 'credit kept');
  const b = ok(await api.dailyClosings.report('2026-10-12'), 'report').breakdown;
  assert.strictEqual(b.collectedAtSaleMinor, 20000, 'change is not money received');
  assert.strictEqual(b.advancesMinor, 2000, 'kept credit is money received');
  assert.strictEqual(b.receivedMinor, 22000);
  assert.strictEqual(b.creditMinor, 0);
});

test('M5 (v4 R7): customer column — registered, walk-in, renamed, inactive and deleted', async () => {
  const { repo, api, customer, variant } = await setup();
  const line = [{ variantId: variant.id, qty: 1, unitPriceMinor: 10000 }];
  // The old bug: a credit sale created without customerName showed «نقدي».
  const noName = ok(await api.sales.create({ date: '2026-10-05', time: '09:00', customerId: customer.id, lines: line }), 'no name');
  assert.strictEqual(noName.customerName, 'زبون آجل', 'name snapshot taken from the customer record');
  const walkIn = ok(await api.sales.create({
    date: '2026-10-05', time: '10:00', lines: line, payments: [{ method: 'cash', amountMinor: 10000 }],
  }), 'walk-in');
  const other = ok(await api.customers.create({ name: 'زبون مؤقت', phone: '0599000002' }), 'other');
  const gone = ok(await api.sales.create({ date: '2026-10-05', time: '11:00', customerId: other.id, lines: line }), 'gone');
  const third = ok(await api.customers.create({ name: 'زبون موقوف', phone: '0599000003' }), 'third');
  const inactiveSale = ok(await api.sales.create({ date: '2026-10-05', time: '12:00', customerId: third.id, lines: line }), 'inactive');

  ok(await api.customers.update(customer.id, { name: 'زبون آجل (الاسم الجديد)' }), 'rename');
  repo.data.customers.get(third.id).active = false;
  repo.data.customers.delete(other.id);
  repo.indexes.customers = {};
  const bad = await api.sales.create({ date: '2026-10-05', customerId: 'cus_missing', lines: line });
  assert.strictEqual(bad.ok, false, 'an unknown customer is refused');

  const list = ok(await api.sales.list({}), 'list');
  const byId = new Map(list.map(s => [s.id, s.customerDisplay]));
  assert.deepStrictEqual(byId.get(noName.id), { kind: 'registered', name: 'زبون آجل (الاسم الجديد)', phone: '0599000001' });
  assert.deepStrictEqual(byId.get(walkIn.id), { kind: 'walk_in', name: 'زبون عام', phone: '' });
  assert.deepStrictEqual(byId.get(gone.id), { kind: 'deleted', name: 'زبون مؤقت (محذوف)', phone: '' });
  assert.strictEqual(byId.get(inactiveSale.id).kind, 'inactive');
  assert.strictEqual(byId.get(inactiveSale.id).name, 'زبون موقوف');
});

test('M5: invoice filters (method, credit, item name, phone) and newest-first by date and time', async () => {
  const { api, customer, variant } = await setup();
  const line = (price) => [{ variantId: variant.id, qty: 1, unitPriceMinor: price }];
  const a = ok(await api.sales.create({ date: '2026-10-06', time: '08:00', lines: line(10000), payments: [{ method: 'cash', amountMinor: 10000 }] }), 'a');
  const b = ok(await api.sales.create({ date: '2026-10-06', time: '18:30', lines: line(10000), payments: [{ method: 'bank', amountMinor: 10000 }] }), 'b');
  const c = ok(await api.sales.create({ date: '2026-10-07', time: '07:00', customerId: customer.id, lines: line(10000),
    payments: [{ method: 'cash', amountMinor: 3000 }] }), 'c');
  const ids = (rows) => rows.map(s => s.id);
  assert.deepStrictEqual(ids(ok(await api.sales.list({}), 'all')), [c.id, b.id, a.id], 'newest first: date, then time');
  assert.deepStrictEqual(ids(ok(await api.sales.list({ method: 'bank' }), 'bank')), [b.id]);
  assert.deepStrictEqual(ids(ok(await api.sales.list({ method: 'cash' }), 'cash')), [c.id, a.id]);
  assert.deepStrictEqual(ids(ok(await api.sales.list({ method: 'credit' }), 'credit')), [c.id]);
  assert.strictEqual(ok(await api.sales.list({ search: 'قميص' }), 'item').length, 3, 'search by item name');
  assert.deepStrictEqual(ids(ok(await api.sales.list({ search: '0599000001' }), 'phone')), [c.id], 'search by customer phone');
});
