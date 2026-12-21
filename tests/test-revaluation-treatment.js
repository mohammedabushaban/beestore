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

const keys = (p) => ({
  stockRevaluation: p.stockRevaluation, stockLosses: p.stockLosses,
  expensesBeforeGains: p.expensesBeforeGains, gains: p.gains,
  salesProfit: p.salesProfit, netProfit: p.netProfit,
});

async function codesOf(repo, entry) {
  return Promise.all(entry.lines.map(async l => {
    const acc = await repo.get('chartOfAccounts', l.accountId);
    return acc.code + ':' + (l.debitMinor || 0) + '/' + (l.creditMinor || 0);
  }));
}

async function setup(api) {
  const make = async (name, code) => {
    const product = ok(await api.products.create({
      name, itemCode: code, defaultCostMinor: 3500, defaultPriceMinor: 4900,
    }), 'product');
    return ok(await api.variants.create({
      productId: product.id, size: '', color: '',
      costMinor: 3500, priceMinor: 4900, quantity: 10, date: '2026-11-01',
    }), 'variant');
  };
  return { a: await make('ترنج أ', '2001'), b: await make('ترنج ب', '2002') };
}

/**
 * IAS 8 / IAS 2: a cost that was recorded wrongly from the start is an
 * opening-balance correction (3030); a real fall in value is a P&L loss
 * (5030). Both must agree on all three P&L routes.
 */
test('variants.update revaluationTreatment: opening → 3030, value → 5030', async () => {
  const { repo, api } = await freshApi();
  const { a, b } = await setup(api);
  ok(await api.variants.update(a.id, {
    costMinor: 3100, date: '2026-11-14', revaluationReason: 'التكلفة الصحيحة 31',
    revaluationTreatment: 'opening',
  }), 'opening correction');
  ok(await api.variants.update(b.id, {
    costMinor: 3100, date: '2026-11-14', revaluationReason: 'نزل سعر البيع',
    revaluationTreatment: 'value',
  }), 'write-down');

  const moves = (await repo.list('stockMovements')).filter(m => m.type === 'revaluation');
  const ma = moves.find(m => m.variantId === a.id);
  const mb = moves.find(m => m.variantId === b.id);
  assert.strictEqual(ma.pnlTreatment, 'equity');
  assert.ok(!mb.pnlTreatment);

  const entries = await repo.list('journalEntries');
  const ea = entries.find(e => e.sourceId === ma.id);
  const eb = entries.find(e => e.sourceId === mb.id);
  assert.deepStrictEqual((await codesOf(repo, ea)).sort(), ['1200:0/4000', '3030:4000/0']);
  assert.deepStrictEqual((await codesOf(repo, eb)).sort(), ['1200:0/4000', '5030:4000/0']);

  const routes = await allRoutes(api);
  assert.deepStrictEqual(keys(routes.summary), keys(routes.document));
  assert.deepStrictEqual(keys(routes.summary), keys(routes.journal));
  assert.strictEqual(routes.summary.stockRevaluation, 4000, 'only the write-down is a loss');
  assert.strictEqual(routes.summary.netProfit, -4000);

  const integrity = ok(await api.maintenance.journalIntegrity(), 'integrity');
  assert.deepStrictEqual(integrity.errors, []);
});

test('maintenance reclassifies chosen past cost changes from 5030 to opening equity', async () => {
  const { repo, api } = await freshApi();
  const { a, b } = await setup(api);
  // Both recorded the old way (no treatment → P&L).
  ok(await api.variants.update(a.id, { costMinor: 3100, date: '2026-11-14', revaluationReason: 'اا' }), 'a');
  ok(await api.variants.update(b.id, { costMinor: 3300, date: '2026-11-15', revaluationReason: 'بضاعة جديدة' }), 'b');

  const before = await allRoutes(api);
  assert.strictEqual(before.summary.stockRevaluation, 6000);

  const preview = ok(await api.maintenance.previewStockEquityReclassification({ kind: 'revaluation' }), 'preview');
  assert.strictEqual(preview.count, 2);
  const rowA = preview.candidates.find(c => c.variantId === a.id);
  assert.strictEqual(rowA.oldCostMinor, 3500);
  assert.strictEqual(rowA.newCostMinor, 3100);
  assert.strictEqual(rowA.qtyOnHand, 10);
  assert.strictEqual(rowA.valueChangeMinor, -4000);
  // The stock-correction preview is unaffected by revaluations.
  assert.strictEqual(ok(await api.maintenance.previewStockEquityReclassification(), 'stock preview').count, 0);

  const refused = await api.maintenance.reclassifyStockEquity({ kind: 'revaluation' });
  assert.strictEqual(refused.ok, false, 'explicit selection is required');

  const applied = ok(await api.maintenance.reclassifyStockEquity({
    kind: 'revaluation', movementIds: [rowA.id],
  }), 'apply');
  assert.strictEqual(applied.count, 1);
  assert.strictEqual(applied.totalMinor, -4000);
  const again = ok(await api.maintenance.reclassifyStockEquity({
    kind: 'revaluation', movementIds: [rowA.id],
  }), 'idempotent');
  assert.strictEqual(again.count, 0);

  const reclass = (await repo.list('journalEntries')).filter(e => e.event === 'STOCK_EQUITY_RECLASS');
  assert.strictEqual(reclass.length, 1);
  assert.deepStrictEqual((await codesOf(repo, reclass[0])).sort(), ['3030:4000/0', '5030:0/4000']);

  const after = await allRoutes(api);
  assert.deepStrictEqual(keys(after.summary), keys(after.document));
  assert.deepStrictEqual(keys(after.summary), keys(after.journal));
  assert.strictEqual(after.summary.stockRevaluation, 2000, 'only b stays in the P&L');
  assert.strictEqual(after.summary.netProfit, -2000);

  const left = ok(await api.maintenance.previewStockEquityReclassification({ kind: 'revaluation' }), 'preview 2');
  assert.strictEqual(left.count, 1);
  assert.strictEqual(left.alreadyCount, 1);

  const integrity = ok(await api.maintenance.journalIntegrity(), 'integrity');
  assert.deepStrictEqual(integrity.errors, []);
  const parity = ok(await api.reports.parityReport(), 'parity');
  assert.strictEqual(parity.ok, true, JSON.stringify(parity.failures || parity).slice(0, 600));
});
