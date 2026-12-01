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

async function shop(clock) {
  const { repo, api } = await freshApi(clock || '2026-12-31');
  const acc = await moneyAccounts(api, { cash: 1000000 });
  const cats = ok(await api.expenses.categories(), 'categories');
  const rentCat = cats.find(c => c.name === 'إيجار') || ok(await api.expenses.createCategory({ name: 'إيجار' }), 'rent');
  return { repo, api, acc, rentCat };
}

test('M10 (v4 R5.1): day shares — 30-day month 100.00/day, 31-day month 96.77 + 96.90 on the last day', () => {
  const E = BeeStore.expenses;
  const thirty = E.dayShares(300000, 30);
  assert.ok(thirty.every(x => x === 10000));
  const thirtyOne = E.dayShares(300000, 31);
  assert.ok(thirtyOne.slice(0, 30).every(x => x === 9677));
  assert.strictEqual(thirtyOne[30], 9690);
  assert.strictEqual(thirtyOne.reduce((a, b) => a + b, 0), 300000);
});

test('M10: monthly rent template — generated once, allocated daily, cash only on the payment day', async () => {
  const { api, acc, rentCat } = await shop('2026-11-30');
  const tpl = ok(await api.expenses.createRecurring({
    categoryId: rentCat.id, amountMinor: 300000, dayOfMonth: 1, description: 'إيجار المحل',
    method: 'cash', accountId: acc.cash.id, startMonth: '2026-10',
  }), 'template');
  assert.strictEqual(tpl.frequency, 'monthly');
  assert.strictEqual(tpl.allocateDaily, true, 'rent is allocated by default');
  const created = ok(await api.expenses.generateRecurring('2026-10'), 'generate oct');
  assert.strictEqual(created.length, 1);
  assert.strictEqual(ok(await api.expenses.generateRecurring('2026-10'), 'again').length, 0, 'idempotent');
  ok(await api.expenses.generateRecurring('2026-11'), 'generate nov');

  // October (31 days): 96.77 × 30 + 96.90.
  const oct = ok(await api.reports.dayProfit('2026-10-01', '2026-10-31'), 'oct');
  assert.strictEqual(oct.days[0].allocatedExpensesMinor, 9677);
  assert.strictEqual(oct.days[30].allocatedExpensesMinor, 9690);
  const octSum = oct.days.reduce((a, d) => a + d.allocatedExpensesMinor + d.directExpensesMinor, 0);
  const octPnl = ok(await api.reports.profitAndLoss('2026-10-01', '2026-10-31'), 'oct pnl');
  assert.strictEqual(octSum, Object.values(octPnl.expensesByCategory).reduce((a, b) => a + b, 0),
    'month P&L equals the sum of its days');
  // November (30 days): 100.00 per day.
  const nov = ok(await api.reports.dayProfit('2026-11-01', '2026-11-30'), 'nov');
  assert.ok(nov.days.every(d => d.allocatedExpensesMinor === 10000));

  // Cash leaves on the 1st only; the shares never touch the drawer.
  const d1 = ok(await api.dailyClosings.report('2026-10-01'), 'day 1');
  const d2 = ok(await api.dailyClosings.report('2026-10-02'), 'day 2');
  assert.strictEqual(d1.expectedCashMinor - d1.openingCashMinor, -300000, 'rent paid on the 1st');
  assert.strictEqual(d2.expectedCashMinor - d2.openingCashMinor, 0, 'shares are not cash');
  assert.strictEqual(d2.dayProfit.allocatedExpensesMinor, 9677);
  assert.strictEqual(d2.dayProfit.profitMinor, -9677, 'a day without sales carries its rent share');
  assert.strictEqual(d1.dayProfit.directExpensesMinor, 0, 'the allocated rent is not a direct expense of day 1');
});

test('M10: per-day basis, weekly and yearly templates', async () => {
  const { api, acc, rentCat } = await shop('2026-11-30');
  // 100.00 per day → one record = daily × days in month.
  ok(await api.expenses.createRecurring({
    categoryId: rentCat.id, amountMinor: 10000, basis: 'per_day_amount', dayOfMonth: 1, method: 'cash',
    accountId: acc.cash.id, startMonth: '2026-11', description: 'إيجار يومي',
  }), 'per day');
  const [perDay] = ok(await api.expenses.generateRecurring('2026-11'), 'nov');
  assert.strictEqual(perDay.amountMinor, 300000);
  assert.ok(perDay.description.indexOf('قد يختلف عن الإيجار الفعلي') >= 0);
  // Weekly on Mondays: one record per Monday of the month.
  const tpl = ok(await api.expenses.createRecurring({
    amountMinor: 7000, frequency: 'weekly', weekday: 1, description: 'تنظيف', method: 'cash',
    accountId: acc.cash.id, startMonth: '2026-10', allocateDaily: true,
  }), 'weekly');
  const weekly = ok(await api.expenses.generateRecurring('2026-10'), 'oct weekly').filter(e => e.recurringId === tpl.id);
  assert.strictEqual(weekly.length, 4, 'four Mondays in October 2026');
  assert.ok(weekly.every(e => new Date(e.date + 'T12:00:00').getDay() === 1));
  assert.strictEqual(ok(await api.expenses.generateRecurring('2026-10'), 'again').length, 0, 'idempotent per week');
  const days = ok(await api.reports.dayProfit('2026-10-01', '2026-10-31'), 'days');
  const weeklyTotal = days.days.reduce((a, d) => a + d.allocatedExpensesMinor, 0);
  assert.strictEqual(weeklyTotal, 4 * 7000, 'weekly shares stay inside October');
  // Yearly: only generated in its month.
  ok(await api.expenses.createRecurring({
    amountMinor: 50000, frequency: 'yearly', monthOfYear: 12, description: 'رخصة', method: 'cash',
    accountId: acc.cash.id, startMonth: '2026-01',
  }), 'yearly');
  assert.strictEqual(ok(await api.expenses.generateRecurring('2026-11'), 'nov2').filter(e => e.description === 'رخصة').length, 0);
});

test('M10: salaries are shared per day unless the setting says none', async () => {
  const { api } = await shop('2026-10-31');
  ok(await api.employees.create({ name: 'موظف', baseSalaryMinor: 310000 }), 'emp');
  ok(await api.payroll.prepare('2026-10'), 'payroll');
  const daily = ok(await api.reports.dayProfit('2026-10-05', '2026-10-05'), 'daily');
  assert.strictEqual(daily.days[0].salariesMinor, 10000);
  ok(await api.settings.save({ systemStartDate: '2026-10-01', blockFutureDates: true, dayViewAllocation: { salaries: 'none' } }), 'none');
  const none = ok(await api.reports.dayProfit('2026-10-05', '2026-10-05'), 'none');
  assert.strictEqual(none.days[0].salariesMinor, 0);
});
