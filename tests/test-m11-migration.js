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
  'periods', 'chartOfAccounts', 'journal', 'posting', 'journalIntegrity', 'yearEnd', 'auditReview', 'dailyClosing', 'reports',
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

// ---------------------------------------------------------------------------
// v4 M11: migration and regression sweep. A shop built with every document
// type is exported, aged to schema 5 (before the journal existed: no chart,
// no journal entries, no document times), migrated through 5→11, imported
// and replayed. The rebuilt books must equal the originals exactly.
// ---------------------------------------------------------------------------

async function journalCheck(repo) {
  return new BeeStore.JournalIntegrityService(repo).check();
}

async function buildShop() {
  const { repo, api } = await freshApi('2026-11-30');
  const acc = await moneyAccounts(api, { cash: 500000 });
  ok(await api.settings.save({
    systemStartDate: '2026-10-01', blockFutureDates: true,
    cashDrawerAccountId: acc.cash.id, defaultBankAccountId: acc.bank.id,
    paymentMethods: [
      { id: 'cash', name: 'نقداً', kind: 'cash', accountId: acc.cash.id },
      { id: 'card', name: 'بطاقة', kind: 'clearing', accountId: acc.bank.id },
      { id: 'bank', name: 'تحويل بنكي', kind: 'bank_direct', accountId: acc.bank.id },
    ],
  }), 'settings');
  const customer = ok(await api.customers.create({ name: 'زبون', phone: '0599000001', openingBalanceMinor: 3000 }), 'customer');
  const other = ok(await api.customers.create({ name: 'زبون ٢', phone: '0599000002' }), 'other');
  const supplier = ok(await api.suppliers.create({ name: 'مورد', openingBalanceMinor: 4000 }), 'supplier');
  const product = ok(await api.products.create({ name: 'قميص', defaultCostMinor: 400, defaultPriceMinor: 1000 }), 'product');
  const variant = ok(await api.variants.create({
    productId: product.id, size: 'M', color: 'أزرق', quantity: 100, costMinor: 400, priceMinor: 1000, date: '2026-10-01',
  }), 'variant');
  const line = (qty, price) => [{ variantId: variant.id, qty, unitPriceMinor: price || 1000 }];

  ok(await api.sales.create({ date: '2026-10-02', time: '09:00', lines: line(3), payments: [{ method: 'cash', amountMinor: 5000 }], overpaymentMode: 'change' }), 'cash sale');
  ok(await api.sales.create({ date: '2026-10-02', time: '10:00', lines: line(2), payments: [{ method: 'cash', amountMinor: 1500 }, { method: 'card', amountMinor: 1000 }], overpaymentMode: 'change' }), 'mixed');
  const credit = ok(await api.sales.create({ date: '2026-10-03', customerId: customer.id, lines: line(5), discount: { type: 'percent', value: 10 } }), 'credit');
  const paid = ok(await api.sales.create({ date: '2026-10-03', customerId: other.id, lines: line(2), payments: [{ method: 'cash', amountMinor: 2000 }] }), 'paid');
  ok(await api.returns.create({ saleId: paid.id, date: '2026-10-04', lines: [{ saleLineIndex: 0, qty: 1 }], refundMode: 'customer_credit' }), 'credit return');
  ok(await api.sales.create({ date: '2026-10-05', customerId: other.id, lines: line(3) }), 'open for credit');
  ok(await api.customers.applyCredit(other.id, '2026-10-06'), 'apply credit');
  const toVoid = ok(await api.sales.create({ date: '2026-10-06', lines: line(1), payments: [{ method: 'cash', amountMinor: 1000 }] }), 'void me');
  ok(await api.sales.void(toVoid.id, 'خطأ'), 'void');
  ok(await api.customers.receivePayment({ customerId: customer.id, amountMinor: 2000, method: 'bank', date: '2026-10-07' }), 'collect');
  ok(await api.customers.writeOff({ customerId: customer.id, saleId: credit.id, amountMinor: 500, date: '2026-10-08', reason: 'تسوية' }), 'write-off');

  const purchase = ok(await api.purchases.create({
    date: '2026-10-09', supplierId: supplier.id, extraCostsMinor: 300, discountMinor: 200,
    lines: [{ variantId: variant.id, qty: 10, unitCostMinor: 420, lineDiscountMinor: 100 }],
    payments: [{ method: 'cash', amountMinor: 1000 }],
  }), 'purchase');
  ok(await api.purchaseReturns.create({ purchaseId: purchase.id, date: '2026-10-10', lines: [{ purchaseLineIndex: 0, qty: 2 }], mode: 'reduce_payable' }), 'p return');
  ok(await api.suppliers.pay({ supplierId: supplier.id, amountMinor: 1500, method: 'cash', date: '2026-10-11' }), 'pay supplier');

  const exp = ok(await api.expenses.create({ date: '2026-10-12', amountMinor: 6000, categoryName: 'صيانة', paymentStatus: 'partial', paidMinor: 2000, method: 'cash' }), 'expense');
  ok(await api.expenses.pay(exp.id, { date: '2026-10-14', amountMinor: 4000, method: 'cash' }), 'pay expense');
  const cats = ok(await api.expenses.categories(), 'cats');
  ok(await api.expenses.createRecurring({ categoryId: (cats.find(c => c.name === 'إيجار') || {}).id, amountMinor: 30000, dayOfMonth: 1,
    method: 'cash', accountId: acc.cash.id, startMonth: '2026-10', description: 'إيجار' }), 'rent template');
  ok(await api.expenses.generateRecurring('2026-10'), 'rent');
  ok(await api.transactions.transfer({ date: '2026-10-15', fromAccountId: acc.cash.id, toAccountId: acc.bank.id, amountMinor: 10000 }), 'transfer');
  ok(await api.transactions.ownerTransaction({ date: '2026-10-16', type: 'capital_in', amountMinor: 20000, accountId: acc.bank.id }), 'capital');
  ok(await api.settlements.create({ method: 'card', date: '2026-10-17', bankAccountId: acc.bank.id, grossMinor: 1000, feeMinor: 30, netReceivedMinor: 970 }), 'settle');
  ok(await api.employees.create({ name: 'موظف', baseSalaryMinor: 50000 }), 'employee');
  const [pay] = ok(await api.payroll.prepare('2026-10'), 'payroll');
  ok(await api.payroll.pay(pay.id, 'cash', acc.cash.id, '', 0, '2026-10-31'), 'pay salary');
  return { repo, api };
}

function balancesByCode(tb) {
  const out = {};
  for (const a of tb.accounts) if (a.balanceMinor) out[a.code] = a.balanceMinor;
  return out;
}

function ageToSchema5(dump) {
  const aged = JSON.parse(JSON.stringify(dump));
  const C = aged.collections;
  delete C.journalEntries;
  delete C.chartOfAccounts;
  for (const name of Object.keys(C)) {
    for (const doc of (C[name] || [])) {
      if (!doc || typeof doc !== 'object') continue;
      delete doc.journalEntryIds;
      delete doc.chartAccountId;
      if (name !== 'sales') delete doc.time;
    }
  }
  aged.schemaVersion = 5;
  aged.meta = { ...aged.meta, schemaVersion: 5 };
  delete aged.meta.journalReplay;
  delete aged.meta.journalApproval;
  if (aged.meta.counters) delete aged.meta.counters.journal;
  return aged;
}

test('M11: a schema-5 export migrates through 5→11 and replays into identical books', async () => {
  const { repo, api } = await buildShop();
  const originalTb = balancesByCode(await BeeStore.journal.trialBalance({ asOf: '2026-11-30' }));
  const originalCustomer = new Map();
  for (const c of await repo.list('customers')) originalCustomer.set(c.id, ok(await api.customers.balance(c.id), 'bal'));
  assert.deepStrictEqual((await journalCheck(repo)).errors, [], 'original books are clean');

  const aged = ageToSchema5(await repo.exportAll());
  const migrated = await BeeStore.migrations.migrate(aged, BeeStore.schemaVersion);
  assert.strictEqual(migrated.schemaVersion, BeeStore.schemaVersion);
  assert.strictEqual(migrated.meta.journalReplay && migrated.meta.journalReplay.needed, true, 'replay requested');
  // Business dates here are in the past while createdAt is the real clock:
  // the migration must not invent times for back-dated records, and sales
  // keep the times they already had.
  assert.ok(migrated.collections.expenses.every(e => !e.time), 'no invented times for back-dated records');
  assert.ok(migrated.collections.sales.find(x => x.time === '09:00'), 'existing sale time kept');

  const repo2 = new MemoryRepository();
  await repo2.open();
  await repo2.importAll(migrated);
  const api2 = new Api(repo2);
  void api2;
  await BeeStore.chart.ensureSeeded();
  const replay = await BeeStore.posting.replayAll();
  assert.strictEqual(replay.ok, true, JSON.stringify(replay.errors));

  const rebuiltTb = balancesByCode(await BeeStore.journal.trialBalance({ asOf: '2026-11-30' }));
  assert.deepStrictEqual(rebuiltTb, originalTb, 'rebuilt trial balance equals the original');
  for (const [id, balance] of originalCustomer) {
    assert.strictEqual(ok(await api2.customers.balance(id), 'bal2'), balance, 'customer balance ' + id);
  }
  const verify = await BeeStore.journal.verify();
  assert.deepStrictEqual(verify.errors, []);
  const check = await journalCheck(repo2);
  assert.deepStrictEqual(check.errors, [], JSON.stringify(check.errors, null, 1));
  const parity = ok(await api2.reports.parityReport({ from: '2026-10-01', to: '2026-11-30' }), 'parity');
  assert.deepStrictEqual(parity.failures, [], JSON.stringify(parity.failures, null, 1));
  // A second replay adds nothing (idempotent).
  const again = await BeeStore.posting.replayAll({ force: true });
  assert.strictEqual(Object.values(again.counts).reduce((s, c) => s + c.posted, 0), 0, 'replay is idempotent');
});
