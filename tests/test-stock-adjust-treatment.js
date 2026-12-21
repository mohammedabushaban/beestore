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
async function allRoutes(api) {
  const r = {};
  r.summary = ok(await api.reports.profitAndLoss('2026-11-01', '2026-11-30'), 'summary P&L');
  r.document = ok(await api.reports.profitAndLoss('2026-11-01', '2026-11-30', { legacy: true }), 'document P&L');
  r.journal = ok(await api.reports.profitAndLoss('2026-11-01', '2026-11-30', { journal: true }), 'journal P&L');
  return r;
}

test('stock.adjust treatment: opening → equity, count → P&L', async () => {
  const { repo, api } = await freshApi();
  const cash = ok(await api.accounts.create({ name: 'الصندوق', type: 'cash' }), 'cash');
  const product = ok(await api.products.create({
    name: 'هودي', defaultCostMinor: 1000, defaultPriceMinor: 2000,
  }), 'product');
  const variant = ok(await api.variants.create({
    productId: product.id, size: 'L', color: 'أسود',
    costMinor: 1000, priceMinor: 2000, quantity: 10, date: '2026-11-01',
  }), 'variant');

  ok(await api.stock.adjust(variant.id, 7, 'تصحيح رصيد افتتاحي', '2026-11-05', '',
    { treatment: 'opening' }), 'opening correction');
  ok(await api.stock.adjust(variant.id, 2, 'زيادة جرد', '2026-11-06', '',
    { treatment: 'count' }), 'count gain');
  ok(await api.stock.adjust(variant.id, -1, 'نقص/تالف', '2026-11-07'), 'count loss (default)');
  ok(await api.sales.create({
    date: '2026-11-10',
    lines: [{ variantId: variant.id, qty: 3, unitPriceMinor: 2000 }],
    payments: [{ method: 'cash', accountId: cash.id, amountMinor: 6000, date: '2026-11-10' }],
  }), 'sale');

  const moves = (await repo.list('stockMovements')).filter(m => m.type === 'adjustment' || m.note);
  const opening = moves.find(m => m.qtyChange === 7);
  assert.ok(opening, 'opening movement');
  assert.strictEqual(opening.pnlTreatment, 'equity');
  assert.ok(!moves.find(m => m.qtyChange === 2).pnlTreatment, 'count gain stays in P&L');

  const routes = await allRoutes(api);
  const keys = (p) => ({
    netSales: p.netSales, cogs: p.cogs, stockLosses: p.stockLosses,
    gains: p.gains, salesProfit: p.salesProfit, netProfit: p.netProfit,
    expensesBeforeGains: p.expensesBeforeGains,
  });
  assert.deepStrictEqual(keys(routes.summary), keys(routes.document));
  assert.deepStrictEqual(keys(routes.summary), keys(routes.journal));
  // Only the count gain (+20.00) and loss (−10.00) reach the P&L.
  assert.strictEqual(routes.summary.stockLosses, -1000);
  assert.strictEqual(routes.summary.expensesBeforeGains, 0);
  assert.strictEqual(routes.summary.gains, 1000);
  assert.strictEqual(routes.summary.salesProfit, 3000);
  assert.strictEqual(routes.summary.netProfit, 4000);

  const entries = await repo.list('journalEntries');
  const entry = entries.find(e => e.sourceId === opening.id ||
    (e.source && e.source.id === opening.id));
  assert.ok(entry, 'journal entry for opening correction');
  const codes = await Promise.all(entry.lines.map(async l => {
    const acc = await repo.get('chartOfAccounts', l.accountId);
    return (acc ? acc.code : l.accountCode) + ':' + (l.debitMinor || 0) + '/' + (l.creditMinor || 0);
  }));
  assert.ok(codes.includes('3030:0/7000'), 'credited to 3030: ' + codes.join(', '));
  assert.ok(!codes.some(c => c.startsWith('5020')), 'no stock P&L line');

  const integrity = ok(await api.maintenance.journalIntegrity(), 'integrity');
  assert.deepStrictEqual(integrity.errors, []);
});
