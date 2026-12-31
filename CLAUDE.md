# BeeStore v5 — after A6 (Integrity Checker, invariants, performance, year-end close)

## Active Task
None. v5 §13 build order A1–A6 is complete; remaining work is the v4 milestones below.

## Current state (verified 2026-12-31)
- App `3.6.0-lite`, `schemaVersion` 11, `dbVersion` 10, summary `VERSION` 12
  (12 = uncategorised expenses grouped as «مصاريف أخرى» like account 6095).
- Purchase invoices now search **products** by name/item code/barcode (not a
  flat size/colour variant list), load the chosen product's variants, prefill
  cost from the variant, and offer inline Quick Add. A product created there is
  selected immediately; its Quick Add opening quantity stays 0 so the purchase
  is the only stock receipt.
- v5 A1–A4 done: chart of accounts, append-only journal, tracked inventory
  value, postings for every document, parity report/approval, card clearing +
  settlements + fees, unpaid expenses + payments (2020), payroll components +
  liability payments (2110/2120/2200), fixed assets (off by default) +
  capitalization warning, tax UI removed.
- Migrations up to 10→11 (8→9 = A4.3 collections; 9→10 = v4 M1/M2/M3/M7 item
  codes, search keys, list-price snapshots, overpayment modes, unlinked returns;
  10→11 = v4 M6 time backfill from createdAt on the same business day).
- v5 A5 done (2026-11-04): journal tabs on Reports (trial balance, general
  ledger, journal), "القيد" button via `js/ui/journalView.js`, accountant
  package sheets 19–25, `docs/ACCOUNTANT_REVIEW.md`, `docs/PARALLEL_RUN.md`.
  Not done in A5: direct cash-flow-by-source report from the journal (§10).
- v4 milestones done: M1–M11 (M11 2026-12-11: `tests/test-m11-migration.js`
  ages a full shop to schema 5, migrates 5→11, replays and requires identical
  books; replay rebuilds `creditApplications`; 9→10 is idempotent; browser
  50k perf: month review 286 ms after `valueAsOf`/`clearingThrough` fixes). M6 finished 2026-12-01: time backfill
  migration, `dialogs.backdateTime` for back-dated documents, time on stock
  movements, `dates.compareDocs` sorting).
- Invoices page shows overpayment (badge + view details).
- Audit fixes (2026-11-17): change is taken from cash payments only;
  tax-inclusive totals no longer add tax twice (`sale.taxIncluded`); returns
  share the invoice discount and reverse output tax (`ret.taxMinor`, Dr 2300);
  profit⇄cash recon includes 2030/3030 and journal `activities`;
  `money.parseDecimal` handles `12,5` / `1,250`.
- v5 A6 done (2026-11-17): `js/services/journalIntegrity.js` (integrity
  check #17), `js/services/yearEnd.js` (YEAR_CLOSE → 3040 retained earnings,
  card on the month-closing page), undated TB/GL stop at today,
  `stock.valueAsOf` sums changes (back-dated movements), journal balance sheet
  nets customers, `MemoryRepository` is linear (50k invoices ≈ 65 s).
  `tests/test-a6-integrity.js` holds the property and performance tests
  (`BEESTORE_PERF=50000` for the full-size run).
- Sales tax removed (2026-11-17): new invoices never carry tax; tax keys are
  stripped from settings; legacy taxed invoices still report/return correctly.
- v4 M4 write-off done: `customers.writeOff` (customer payment with method
  `write_off`, Dr 6410/Cr 1100) and `customers.applyCredit` (Dr 2030/Cr 1100).
  Reports tab «ضوابط ومراجعة» = `auditReview.anomalies` + `historicalErrors`.
- v4 M4 presentation + M5 done (2026-12-01): `ReportsService.breakdownFrom`
  (invoiced / collected at sale / credit / collected receivables / received)
  on dashboard (toggle), Day Report, closing wizard, days table, Month Review;
  invoices table with `sales.list` `customerDisplay`, payment chips, method
  filter, item/phone search, phone card layout.
- v4 M8 done (2026-12-01): `customers.ledger` / `suppliers.ledger`
  (chronological statement, item names in «البيان», closing = `balance()`),
  `js/ui/statementView.js` (item toggle, print/PDF, CSV), purchase lines
  snapshot item names, `stock.itemCard` + `js/ui/itemCard.js` (owner only,
  from products page and price check).
- v4 M9 done (2026-12-01): multi-line purchase dialog with size-run matrix,
  supplier quick-add/invoice no, line discount, landed `extraCostsMinor`
  (into inventory; returns refund `supplierValueMinor`), optional new price,
  `purchases.marginCheck` → «تحديث سعر البيع؟», `purchaseDrafts` (localStorage).
- v4 M10 done (2026-12-01): recurring templates with `frequency`/`basis`/
  `allocateDaily`, `expenses.dayShares` + `dayAllocation`, `reports.dayProfit`
  («ربح اليوم (تقدير إداري)» on Day Report, dashboard, days table); setting
  `dayViewAllocation.salaries` ('daily' | 'none'). Cash and month P&L unchanged.
- Stock gains split from expenses (2026-12-20): income statement shows real
  operating expenses → «ربح المبيعات» → «أرباح وفروقات لا تتعلق بالبيع» →
  net profit (also month review + PDF). Quantity edits/adjustments must say
  what the change means (`stock.adjust(..., {treatment:'opening'|'count'})`;
  «بضاعة جديدة» sends the user to a purchase invoice).
- Cost edits ask why (2026-12-21): `variants.update(..., {revaluationTreatment:
  'opening'|'value'})` (wrong old cost → 3030, IAS 8; real fall in value →
  5030, IAS 2; new batch → purchase invoice). Settings → الصيانة «تصنيف
  تعديلات التكلفة السابقة» moves chosen past revaluations 5030 → 3030.
- Month close (2026-12-31): the «اطّلعت على التحذيرات» box enables the close
  button live; a month cannot be closed before its last day (blocker); open
  days are listed by date.
- Node suite: 53 test files / 335 tests pass
  (`node --test --test-concurrency=1 tests/*.js`).
- Browser suites: `tests/smoke.html`, `idb-lazy.html`, `ui-*.html` (including
  `ui-purchases.html` 7/7, `ui-audit-tools.html` 7/7, `ui-invoices.html` 7/7, `ui-statements.html` 5/5, `ui-stock-adjust.html` 8/8); offline
  verifier `tests/verify-offline.py` (needs `chromedriver --port=9515` and
  `/tmp/opencode/` for its screenshot). `ui-days`, `ui-settlements`,
  `ui-unpaid-expenses` and `idb-lazy` use an iframe/IndexedDB and must be
  served over http (e.g. `python3 -m http.server --bind 127.0.0.1`) with a
  clean origin IndexedDB.
- After changing any shipped file run `node scripts/build-sw-list.js` to
  regenerate `sw.js`.

## Not yet done
- Nothing from the v4 plan (M12 was replaced by the v5 journal).

## Notes
- `implementation-summary.md` is a stale A4.3 snapshot; trust this file and
  `docs/CHANGELOG.md`.
- Keep UI text Arabic (RTL). Update `CLAUDE.md`, `docs/MAP.md`,
  `docs/CHANGELOG.md` after each task.
