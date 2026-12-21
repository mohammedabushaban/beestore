(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  class ReportsService {
    constructor(repo) {
      this.repo = repo;
    }

    /**
     * Profit & loss. After the A3 parity report is approved the journal is the
     * source; before that (and for explicit legacy calls) the document-derived
     * report is used. `options.journal` forces the journal, `options.legacy`
     * forces the document scan.
     */
    async profitAndLoss(from, to, options) {
      options = options || {};
      if (!options.legacy && (options.journal || await this._journalReportsActive())) {
        return this._journalProfitAndLoss(from, to);
      }
      return this._documentProfitAndLoss(from, to, options);
    }

    async _documentProfitAndLoss(from, to, options) {
      // L2 §5: whole-month ranges are served from the materialized monthly
      // P&L buckets. This is what makes Month Review O(months) instead of
      // O(invoices). Arbitrary day ranges still use indexed range reads;
      // options.legacy forces the direct scan for validation/tests.
      if (!(options && options.legacy) &&
        from === BeeStore.dates.startOfMonth(from) && to === BeeStore.dates.endOfMonth(to)) {
        const summary = await this.repo.getSummary();
        const totals = BeeStore.summary.pnlRange(summary, from.slice(0, 7), to.slice(0, 7));
        return { from, to, ...totals };
      }
      const sales = await this.repo.listRange('sales', from, to, s => s.status !== 'void');
      const salesReturns = await this.repo.listRange('salesReturns', from, to);
      const expenses = await this.repo.list('expenses', e => !e.voided && e.categoryName !== 'رواتب');
      const payroll = await this.repo.listRange('payroll', from.slice(0, 7), to.slice(0, 7));
      const expenseCategories = await this.repo.list('expenseCategories');
      const stockMovements = await this.repo.listRange('stockMovements', from, to, m =>
        (m.type === 'adjustment' || m.type === 'stocktake' ||
          m.type === 'sale_return' || m.type === 'revaluation')
      );
      const purchaseReturns = await this.repo.listRange('purchaseReturns', from, to);
      const cashAdjustments = await this.repo.listRange('cashAdjustments', from, to,
        a => !a.voided);
      const cardSettlements = await this.repo.listRange('cardSettlements', from, to,
        settlement => !settlement.voided);

      let netSales = 0;
      let cogs = 0;
      let otherIncome = 0;
      for (const s of sales) {
        netSales += s.totalMinor - s.taxMinor;
        if (s.overpaymentMode === 'other_income') {
          otherIncome += Number(s.overpaymentMinor) || 0;
        }
        for (const line of s.lines) {
          cogs += line.cogsMinor != null
            ? Math.round(Number(line.cogsMinor) || 0)
            : line.unitCostMinor * line.qty;
        }
      }
      for (const r of salesReturns) {
        netSales -= r.refundMinor - (Number(r.taxMinor) || 0);
        for (const line of r.lines) {
          if (line.restock) {
            cogs -= line.restockCostMinor != null
              ? Math.round(Number(line.restockCostMinor) || 0)
              : line.unitCostMinor * line.qty;
          }
        }
      }

      const grossProfit = netSales - cogs;
      const margin = netSales > 0 ? (grossProfit / netSales * 100).toFixed(1) : '0.0';

      // Salary expense accrues by payroll month (spec §7): gross amounts for ALL
      // records of the month, paid or draft. Advance repayments never reduce
      // salary expense — they settle an asset (employee advances).
      let salaryExpense = 0;
      let employerExpense = 0;
      let endOfServiceExpense = 0;
      for (const p of payroll) {
        if (p.month >= from.slice(0, 7) && p.month <= to.slice(0, 7)) {
          salaryExpense += (p.baseMinor || 0) + (p.bonusMinor || 0) +
            (p.overtimeMinor || 0) - (p.deductionsMinor || 0);
          employerExpense += Number(p.employerCostMinor) || 0;
          endOfServiceExpense += Number(p.endOfServiceMinor) || 0;
        }
      }
      const assetAmounts = BeeStore.fixedAssets && BeeStore.fixedAssets.periodAmounts
        ? await BeeStore.fixedAssets.periodAmounts(from, to)
        : { depreciationMinor: 0, gainMinor: 0, lossMinor: 0 };
      const depreciationExpense = assetAmounts.depreciationMinor || 0;
      const assetSaleGain = assetAmounts.gainMinor || 0;
      const assetSaleLoss = assetAmounts.lossMinor || 0;

      let stockLosses = 0;
      let stockRevaluation = 0;
      for (const m of stockMovements) {
        // Equity corrections are initial-stock fixes, not P&L gains/losses.
        // The journal route moves them from 5020/5030 to 3030, so the
        // document route must exclude them for parity.
        if (m.pnlTreatment === 'equity') continue;
        if (m.type === 'adjustment' || m.type === 'stocktake') {
          if (m.valueChangeMinor != null) {
            // A3 aligns the derived P&L with 5020: a shortage is an expense
            // and a count gain is a negative expense (never silently dropped).
            stockLosses -= Number(m.valueChangeMinor) || 0;
          } else if (m.qtyChange < 0) {
            stockLosses += Math.abs(m.qtyChange) * (m.unitCostMinor || 0);
          }
        }
        if (m.type === 'revaluation') {
          stockRevaluation -= m.valueChangeMinor != null
            ? Number(m.valueChangeMinor) || 0
            : 0;
        }
      }
      // Purchase-return value differences post to 5030 (v5 §4 row 7). The
      // derived P&L must include them too, otherwise parity after A3 fails.
      for (const ret of purchaseReturns) {
        for (const line of (ret.lines || [])) {
          stockRevaluation -= Number(line.differenceMinor) || 0;
        }
      }

      // Profit attribution (v2 §4 + §6.3): single expenses hit their date's
      // month; spread expenses contribute one share per allocation month.
      const fromM = from.slice(0, 7), toM = to.slice(0, 7);
      const expensesByCategory = {};
      const catMap = {};
      for (const c of expenseCategories) catMap[c.id] = c.name;
      let singleTotal = 0;
      for (const e of expenses) {
        const key = BeeStore.expenseCategoryLabel(e.categoryName || catMap[e.categoryId]);
        if ((e.allocation || {}).mode === 'spread') {
          for (const s of BeeStore.expenses.spreadShares(e)) {
            if (s.month >= fromM && s.month <= toM) {
              singleTotal += s.amountMinor;
              expensesByCategory[key] = (expensesByCategory[key] || 0) + s.amountMinor;
            }
          }
        } else if (e.date >= from && e.date <= to) {
          singleTotal += e.amountMinor;
          expensesByCategory[key] = (expensesByCategory[key] || 0) + e.amountMinor;
        }
      }

      // v4 M4: written-off receivables are a bad-debt expense (6410).
      const writeOffs = await this.repo.listRange('customerPayments', from, to,
        p => p.method === 'write_off');
      for (const w of writeOffs) {
        const amount = Number(w.amountMinor) || 0;
        singleTotal += amount;
        expensesByCategory['ديون معدومة'] = (expensesByCategory['ديون معدومة'] || 0) + amount;
      }

      let cashDifference = 0;
      for (const a of cashAdjustments) cashDifference += Number(a.amountMinor) || 0;
      let cardFees = 0;
      for (const settlement of cardSettlements) cardFees += Number(settlement.feeMinor) || 0;
      if (cardFees) expensesByCategory['عمولات البطاقات والمحافظ'] = cardFees;
      // v3-Lite §4.3: shortages increase operating expenses, surpluses reduce
      // them. The signed line is returned for the Day/Period reports.
      const split = BeeStore.summary.expenseSplit({
        expensesTotal: singleTotal, salaryExpense, employerExpense,
        endOfServiceExpense, depreciationExpense, assetSaleLoss, assetSaleGain,
        stockLosses, stockRevaluation, cardFees, cashDifference,
      });
      const operatingExpenses = split.operatingExpenses;
      // v4 R2.2: rounding/gratuity excess is income, not sales revenue. It is
      // additive and never part of the manual cash-difference line.
      const salesProfit = grossProfit + otherIncome - split.expensesBeforeGains;
      const netProfit = grossProfit + otherIncome - operatingExpenses;

      return {
        from, to,
        netSales, cogs, grossProfit, margin,
        operatingExpenses, salaryExpense, employerExpense, endOfServiceExpense,
        depreciationExpense, assetSaleGain, assetSaleLoss,
        stockLosses, stockRevaluation, cardFees,
        cashDifference, otherIncome, expensesByCategory,
        expensesBeforeGains: split.expensesBeforeGains, gains: split.gains,
        salesProfit,
        netProfit,
      };
    }

    /**
     * v4 R6 (M4): invoiced sales versus money received, for a date range.
     * Accrual sales stay the revenue figure; this splits them from cash so
     * the owner never mistakes credit sales for collections.
     *  - grossInvoicedMinor: Σ invoice totals dated in the range
     *  - returnsMinor / invoicedMinor: returns and net sales after returns
     *  - collectedAtSaleMinor: paid on the invoice day (applied, net of change)
     *  - creditMinor (= newReceivablesMinor): left unpaid by those invoices
     *  - collectedReceivablesMinor: later payments of invoices / opening
     *    balances received in the range (applied part)
     *  - advancesMinor: received above what was owed (kept as credit)
     *  - receivedMinor: all money received from customers in the range
     *  - writtenOffMinor: receivables written off (not money)
     * @param {string} from YYYY-MM-DD
     * @param {string} to YYYY-MM-DD
     * @returns {Promise<object>} breakdown
     */
    async salesBreakdown(from, to) {
      const [sales, returns, payments] = await Promise.all([
        this.repo.listRange('sales', from, to, s => s.status !== 'void'),
        this.repo.listRange('salesReturns', from, to),
        this.repo.listRange('customerPayments', from, to),
      ]);
      return ReportsService.breakdownFrom(sales, returns, payments, from, to);
    }

    /**
     * v4 R5.2: «ربح اليوم (تقدير إداري)» per day = gross profit of the day −
     * day shares of allocated expenses − other expenses dated that day − day
     * share of salaries (setting `dayViewAllocation.salaries`: 'daily'
     * default | 'none'). A management view only: cash and month P&L never
     * change, and a month's allocated and direct expense lines sum to the
     * month's expenses.
     * @param {string} from YYYY-MM-DD
     * @param {string} to YYYY-MM-DD
     * @returns {Promise<object>} {days: [{date, grossProfitMinor, allocatedExpensesMinor, directExpensesMinor, salariesMinor, profitMinor, items}]}
     */
    async dayProfit(from, to) {
      to = to || from;
      const n = (v) => Math.round(Number(v) || 0);
      const settings = (await this.repo.get('meta', 'settings')) || {};
      const salaryMode = ((settings.dayViewAllocation || {}).salaries) === 'none' ? 'none' : 'daily';
      const days = {};
      const ensure = (d) => days[d] || (days[d] = {
        date: d, revenueMinor: 0, cogsMinor: 0, grossProfitMinor: 0,
        allocatedExpensesMinor: 0, directExpensesMinor: 0, salariesMinor: 0, profitMinor: 0, items: [],
      });
      for (let d = from; d <= to; d = BeeStore.dates.addDays(d, 1)) ensure(d);
      const [sales, returns] = await Promise.all([
        this.repo.listRange('sales', from, to, s => s.status !== 'void'),
        this.repo.listRange('salesReturns', from, to),
      ]);
      for (const s of sales) {
        const row = ensure(s.date);
        row.revenueMinor += n(s.totalMinor) - n(s.taxMinor);
        for (const l of (s.lines || [])) {
          row.cogsMinor += l.cogsMinor != null ? n(l.cogsMinor) : n(l.unitCostMinor) * (Number(l.qty) || 0);
        }
      }
      for (const r of returns) {
        const row = ensure(r.date);
        row.revenueMinor -= n(r.refundMinor) - n(r.taxMinor);
        for (const l of (r.lines || [])) {
          if (l.restock) row.cogsMinor -= l.restockCostMinor != null ? n(l.restockCostMinor) : n(l.unitCostMinor) * (Number(l.qty) || 0);
        }
      }
      const alloc = await BeeStore.expenses.dayAllocation(from, to);
      for (const d of Object.keys(alloc.byDay)) {
        const a = alloc.byDay[d];
        const row = ensure(d);
        row.allocatedExpensesMinor += a.allocatedMinor;
        row.directExpensesMinor += a.directMinor;
        row.items.push(...a.items);
      }
      if (salaryMode === 'daily') {
        const payroll = await this.repo.listRange('payroll', from.slice(0, 7), to.slice(0, 7));
        for (const p of payroll) {
          if (!p.month) continue;
          const total = n(p.baseMinor) + n(p.bonusMinor) + n(p.overtimeMinor) - n(p.deductionsMinor) +
            n(p.employerCostMinor) + n(p.endOfServiceMinor);
          if (total <= 0) continue;
          const range = BeeStore.dates.monthRange(p.month);
          const list = [];
          for (let d = range.from; d <= range.to; d = BeeStore.dates.addDays(d, 1)) list.push(d);
          const shares = BeeStore.expenses.dayShares(total, list.length);
          list.forEach((d, i) => {
            if (d < from || d > to) return;
            const row = ensure(d);
            row.salariesMinor += shares[i];
          });
        }
      }
      const out = Object.values(days).sort((a, b) => a.date.localeCompare(b.date));
      for (const row of out) {
        row.grossProfitMinor = row.revenueMinor - row.cogsMinor;
        row.profitMinor = row.grossProfitMinor - row.allocatedExpensesMinor -
          row.directExpensesMinor - row.salariesMinor;
      }
      return { from, to, salaryMode, days: out };
    }

    async salesReport(from, to, groupBy) {
      const sales = await this.repo.listRange('sales', from, to, s => s.status !== 'void');
      const returns = await this.repo.listRange('salesReturns', from, to);
      const saleById = {};
      for (const s of sales) saleById[s.id] = s;
      const groups = {};
      const ensure = (key) => {
        if (!groups[key]) groups[key] = { count: 0, total: 0, returns: 0, net: 0 };
        return groups[key];
      };
      const saleKey = (s) => {
        if (groupBy === 'customer') return s.customerName || 'نقدي';
        if (groupBy === 'employee') return s.soldByEmployeeId || 'غير محدد';
        if (groupBy === 'payment') return (s.payments && s.payments.length > 0) ? s.payments[0].method : 'نقدي';
        return s.date;
      };
      for (const s of sales) {
        const g = ensure(saleKey(s));
        g.count++;
        g.total += s.totalMinor;
      }
      // Returns subtract from the group in which the original sale was counted
      // (the money came in and goes back through the same channel), dated by the
      // return date so a return only ever hits the report range once.
      for (const r of returns) {
        const sale = saleById[r.saleId] || (await this.repo.get('sales', r.saleId));
        let key;
        if (groupBy === 'payment') {
          key = (sale && sale.payments && sale.payments.length > 0) ? sale.payments[0].method : 'نقدي';
        } else if (groupBy === 'customer') {
          key = (sale && sale.customerName) || 'نقدي';
        } else if (groupBy === 'employee') {
          key = (sale && sale.soldByEmployeeId) || 'غير محدد';
        } else {
          key = r.date;
        }
        ensure(key).returns += r.refundMinor;
      }
      for (const key of Object.keys(groups)) {
        groups[key].net = groups[key].total - groups[key].returns;
      }
      return groups;
    }

    /**
     * v4 R2.1 price variance: sales above and below the list price snapshot.
     * @param {string} from YYYY-MM-DD
     * @param {string} to YYYY-MM-DD
     * @param {string} [groupBy] day|customer|item
     * @returns {Promise<object>} grouped variance with totals
     */
    async priceVariance(from, to, groupBy) {
      groupBy = groupBy || 'day';
      const sales = await this.repo.listRange('sales', from, to, s => s.status !== 'void');
      const groups = {};
      const ensure = (key) => {
        if (!groups[key]) {
          groups[key] = { key, aboveMinor: 0, belowMinor: 0, netMinor: 0, lines: 0 };
        }
        return groups[key];
      };
      let aboveMinor = 0, belowMinor = 0;
      for (const sale of sales) {
        for (const line of (sale.lines || [])) {
          const list = line.listPriceMinor != null
            ? Math.round(Number(line.listPriceMinor) || 0)
            : Math.round(Number(line.unitPriceMinor) || 0);
          const actual = Math.round(Number(line.unitPriceMinor) || 0);
          const diff = BeeStore.money.mul(actual - list, Number(line.qty) || 0);
          if (!diff) continue;
          let key;
          if (groupBy === 'customer') key = sale.customerName || 'زبون عام';
          else if (groupBy === 'item') key = line.productName || line.variantId;
          else key = sale.date;
          const g = ensure(key);
          g.lines++;
          g.netMinor += diff;
          if (diff > 0) {
            g.aboveMinor += diff;
            aboveMinor += diff;
          } else {
            g.belowMinor += -diff;
            belowMinor += -diff;
          }
        }
      }
      const rows = Object.keys(groups).map(k => groups[k])
        .sort((a, b) => Math.abs(b.netMinor) - Math.abs(a.netMinor));
      return {
        from, to, groupBy, rows,
        aboveMinor, belowMinor, netMinor: aboveMinor - belowMinor,
      };
    }

    /**
     * v4 R9 audit report: returns without a linked invoice.
     * @param {string} from YYYY-MM-DD
     * @param {string} to YYYY-MM-DD
     * @returns {Promise<object>} rows and totals by day/profile
     */
    async unlinkedReturns(from, to) {
      const returns = await this.repo.listRange('salesReturns', from, to);
      const rows = [];
      const byDay = {};
      const byProfile = {};
      let totalRefundMinor = 0;
      for (const ret of returns) {
        const unlinked = ret.saleId == null ||
          (Array.isArray(ret.flags) && ret.flags.indexOf('NO_REFERENCE') >= 0) ||
          (ret.lines || []).some(l => l.saleLineIndex == null);
        if (!unlinked) continue;
        const profile = ret.createdByProfile || 'owner';
        totalRefundMinor += Number(ret.refundMinor) || 0;
        byDay[ret.date] = (byDay[ret.date] || 0) + (Number(ret.refundMinor) || 0);
        byProfile[profile] = (byProfile[profile] || 0) + (Number(ret.refundMinor) || 0);
        rows.push({
          id: ret.id,
          number: ret.number,
          date: ret.date,
          time: ret.time || '',
          refundMinor: Number(ret.refundMinor) || 0,
          reason: ret.reason || '',
          customerId: ret.customerId || null,
          createdByProfile: ret.createdByProfile || null,
          lines: ret.lines || [],
        });
      }
      rows.sort((a, b) => (b.date + (b.time || '')).localeCompare(a.date + (a.time || '')));
      return {
        from, to, count: rows.length, totalRefundMinor, rows, byDay, byProfile,
      };
    }

    async inventoryValuation() {
      const [variants, products] = await Promise.all([
        this.repo.list('variants'),
        this.repo.list('products'),
      ]);
      const productMap = new Map();
      for (const p of products) productMap.set(p.id, p);
      let totalCost = 0;
      let totalRetail = 0;
      const rows = variants.map(v => {
        const product = productMap.get(v.productId);
        const qty = Number(v.quantity) || 0;
        const valueMinor = v.valueMinor != null
          ? Math.round(Number(v.valueMinor) || 0)
          : BeeStore.money.mul(v.costMinor, qty);
        const avgCostMinor = BeeStore.stock && BeeStore.stock.averageCost
          ? BeeStore.stock.averageCost(qty, valueMinor, v.costMinor)
          : (Number(v.costMinor) || 0);
        totalCost += valueMinor;
        totalRetail += BeeStore.money.mul(v.priceMinor, qty);
        return {
          ...v,
          productName: product ? product.name : '',
          productItemCode: product ? (product.itemCode || '') : '',
          valueMinor,
          avgCostMinor,
        };
      });
      return {
        totalCost, totalRetail, potentialProfit: totalRetail - totalCost,
        variants: rows,
      };
    }

    async receivablesAging() {
      const customers = await this.repo.list('customers', c => c.active !== false);
      const today = BeeStore.dates.today();
      const result = [];
      for (const c of customers) {
        // Indexed customer lookup: no full-invoice scan per customer.
        const sales = (await this.repo.query('sales', 'customerId', c.id))
          .filter(s => s.status !== 'void' && s.dueMinor > 0);
        const buckets = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
        for (const s of sales) {
          const days = BeeStore.dates.diffDays(s.date, today);
          if (days <= 30) buckets['0-30'] += s.dueMinor;
          else if (days <= 60) buckets['31-60'] += s.dueMinor;
          else if (days <= 90) buckets['61-90'] += s.dueMinor;
          else buckets['90+'] += s.dueMinor;
        }
        const total = Object.values(buckets).reduce((a, b) => a + b, 0);
        if (total > 0) {
          result.push({ customerId: c.id, customerName: c.name, phone: c.phone, buckets, total });
        }
      }
      return result;
    }

    async payablesAging() {
      const suppliers = await this.repo.list('suppliers', s => s.active !== false);
      const today = BeeStore.dates.today();
      const result = [];
      for (const s of suppliers) {
        const purchases = (await this.repo.query('purchases', 'supplierId', s.id))
          .filter(p => p.status !== 'void' && p.dueMinor > 0);
        const buckets = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
        for (const p of purchases) {
          const days = BeeStore.dates.diffDays(p.date, today);
          if (days <= 30) buckets['0-30'] += p.dueMinor;
          else if (days <= 60) buckets['31-60'] += p.dueMinor;
          else if (days <= 90) buckets['61-90'] += p.dueMinor;
          else buckets['90+'] += p.dueMinor;
        }
        const total = Object.values(buckets).reduce((a, b) => a + b, 0);
        if (total > 0) {
          result.push({ supplierId: s.id, supplierName: s.name, phone: s.phone, buckets, total });
        }
      }
      return result;
    }

    /**
     * Unpaid expense aging as of a date (v5 §7.1, §10).
     * @param {string} [asOf] YYYY-MM-DD
     * @returns {Promise<{asOf:string,rows:Array,buckets:Object,totalMinor:number}>}
     */
    async unpaidExpensesAging(asOf) {
      return BeeStore.expenses.aging(asOf || BeeStore.dates.today());
    }

    // v2 §9.1 Month Review: the owner's main monthly report (data only).
    async monthReview(month) {
      const { from, to } = BeeStore.dates.monthRange(month);
      const prevMonth = BeeStore.dates.addMonths(month, -1);
      const prevRange = BeeStore.dates.monthRange(prevMonth);
      const pnl = await this.profitAndLoss(from, to);
      const prev = await this.profitAndLoss(prevRange.from, prevRange.to);
      const lastYear = await this.profitAndLoss(
        month.slice(0, 4) - 1 + month.slice(4) + '-01',
        month.slice(0, 4) - 1 + month.slice(4) + '-' + String(BeeStore.dates.daysInMonth(month)).padStart(2, '0'));
      const pct = (cur, base) => base ? +(((cur - base) / Math.abs(base)) * 100).toFixed(1) : null;

      const sales = await this.repo.listRange('sales', from, to, s => s.status !== 'void');
      let units = 0, paidAtSale = 0;
      const byDay = {}, byPayment = {}, byEmployee = {}, byProduct = {};
      for (const s of sales) {
        byDay[s.date] = (byDay[s.date] || 0) + s.totalMinor;
        for (const p of (s.payments || [])) {
          const net = (Number(p.amountMinor) || 0) - (Number(p.changeMinor) || 0);
          byPayment[p.method] = (byPayment[p.method] || 0) + net;
        }
        const emp = s.soldByEmployeeId || '—';
        byEmployee[emp] = (byEmployee[emp] || 0) + s.totalMinor;
        for (const l of s.lines) {
          units += l.qty;
          const k = l.variantId;
          if (!byProduct[k]) {
            byProduct[k] = { name: l.productName, size: l.size, color: l.color, qty: 0, revenue: 0, cost: 0 };
          }
          byProduct[k].qty += l.qty;
          byProduct[k].revenue += l.lineTotalMinor;
          byProduct[k].cost += l.cogsMinor != null
            ? Math.round(Number(l.cogsMinor) || 0)
            : l.unitCostMinor * l.qty;
        }
      }
      const products = Object.values(byProduct).map(p => ({ ...p, profit: p.revenue - p.cost }));
      const topByQty = [...products].sort((a, b) => b.qty - a.qty).slice(0, 10);
      const topByProfit = [...products].sort((a, b) => b.profit - a.profit).slice(0, 10);

      // Category breakdown via variant → product → category.
      const variants = await this.repo.list('variants');
      const vMap = {};
      for (const v of variants) vMap[v.id] = v;
      const prods = await this.repo.list('products');
      const pMap = {};
      for (const p of prods) pMap[p.id] = p;
      const cats = await this.repo.list('categories');
      const cMap = {};
      for (const c of cats) cMap[c.id] = c.name;
      const byCategory = {};
      for (const s of sales) {
        for (const l of s.lines) {
          const v = vMap[l.variantId];
          const cat = (v && pMap[v.productId] && (cMap[pMap[v.productId].categoryId] || 'بدون تصنيف')) || '—';
          if (!byCategory[cat]) byCategory[cat] = { revenue: 0, cost: 0 };
          byCategory[cat].revenue += l.lineTotalMinor;
          byCategory[cat].cost += l.cogsMinor != null
            ? Math.round(Number(l.cogsMinor) || 0)
            : l.unitCostMinor * l.qty;
        }
      }

      // Cash flow from the materialized month buckets (cash basis, this month).
      const summary = await this.repo.getSummary();
      const accounts = await this.repo.list('accounts');
      const cashflow = { opening: {}, inflows: {}, outflows: {}, closing: {} };
      let cfOpen = 0, cfClose = 0;
      for (const a of accounts) {
        const open = BeeStore.summary.accountBalanceAt(summary, a, month, true);
        const close = BeeStore.summary.accountBalanceAt(summary, a, month, false);
        cashflow.opening[a.name] = open;
        cashflow.closing[a.name] = close;
        cfOpen += open; cfClose += close;
      }
      const flowTypes = BeeStore.summary.accountFlowTypes(summary, month);
      for (const key of Object.keys(flowTypes)) {
        if (flowTypes[key].in) cashflow.inflows[key] = flowTypes[key].in;
        if (flowTypes[key].out) cashflow.outflows[key] = flowTypes[key].out;
      }

      // Balances opening → closing.
      const snapOpen = await this.balanceSnapshot(BeeStore.dates.addDays(from, -1));
      const snapClose = await this.balanceSnapshot(to);
      const balances = {
        inventory: [snapOpen.assets.inventoryValue, snapClose.assets.inventoryValue],
        receivables: [snapOpen.assets.receivables, snapClose.assets.receivables],
        payables: [snapOpen.liabilities.payables, snapClose.liabilities.payables],
        unpaidExpenses: [snapOpen.liabilities.unpaidExpenses, snapClose.liabilities.unpaidExpenses],
        prepaid: [snapOpen.assets.prepaid, snapClose.assets.prepaid],
        accrued: [snapOpen.liabilities.accruedSalaries, snapClose.liabilities.accruedSalaries],
        advances: [snapOpen.assets.advancesOutstanding, snapClose.assets.advancesOutstanding],
      };

      // Inventory movement in units and cost.
      const moves = await this.repo.listRange('stockMovements', from, to);
      const inv = { purchasedUnits: 0, purchasedValue: 0, soldUnits: 0, soldCost: 0, adjustedUnits: 0, adjustedCost: 0 };
      for (const m of moves) {
        const q = m.qtyChange || 0;
        const tracked = m.valueChangeMinor != null;
        const moveValue = tracked
          ? Number(m.valueChangeMinor) || 0
          : q * (m.avgCostAfterMinor != null ? m.avgCostAfterMinor : (m.unitCostMinor || 0));
        if (m.type === 'purchase' || m.type === 'opening') {
          inv.purchasedUnits += q;
          inv.purchasedValue += tracked ? moveValue : q * (m.unitCostMinor || 0);
        } else if (m.type === 'sale' || m.type === 'void_purchase') {
          inv.soldUnits += -q;
          inv.soldCost += tracked ? -moveValue
            : -q * (m.avgCostAfterMinor != null ? m.avgCostAfterMinor : (m.unitCostMinor || 0));
        } else if (m.type === 'sale_return' || m.type === 'void_sale' || m.type === 'purchase_return') {
          inv.adjustedUnits += q;
          inv.adjustedCost += tracked ? moveValue
            : q * (m.avgCostAfterMinor != null ? m.avgCostAfterMinor : (m.unitCostMinor || 0));
        } else {
          inv.adjustedUnits += q;
          inv.adjustedCost += tracked ? moveValue
            : q * (m.avgCostAfterMinor != null ? m.avgCostAfterMinor : (m.unitCostMinor || 0));
        }
      }

      // Customers (v4 R6 / M4): invoiced versus received. New credit is what
      // the month's invoices left unpaid on their own day (not today's due,
      // which shrinks as they are collected later); collections include later
      // payments of older invoices and money kept as customer credit.
      const breakdownSales = await this.repo.listRange('sales',
        BeeStore.dates.addDays(from, -120), to, s => s.status !== 'void');
      const breakdownReturns = await this.repo.listRange('salesReturns', from, to);
      const collections = await this.repo.listRange('customerPayments', from, to);
      const salesBreakdown = ReportsService.breakdownFrom(
        breakdownSales, breakdownReturns, collections, from, to);
      const newCredit = salesBreakdown.newReceivablesMinor;
      const collected = salesBreakdown.collectedReceivablesMinor + salesBreakdown.advancesMinor;
      const writtenOff = salesBreakdown.writtenOffMinor;
      const overdue = await BeeStore.customers.getOverdueInstallments();

      // Payroll rows for the month.
      const payroll = await this.repo.listRange('payroll', month, month);

      const closed = await BeeStore.periods.isClosed(month);
      return {
        month, from, to, closed,
        kpis: {
          netSales: pnl.netSales, grossProfit: pnl.grossProfit, margin: pnl.margin,
          expenses: pnl.operatingExpenses,
          grossExpenses: pnl.expensesBeforeGains,
          gains: pnl.gains,
          salesProfit: pnl.salesProfit,
          netProfit: pnl.netProfit,
          invoices: sales.length,
          avgInvoice: sales.length ? Math.round(pnl.netSales / sales.length) : 0,
          units,
        },
        pnl: {
          current: pnl, previous: prev, lastYear: lastYear,
          changePct: {
            netSales: pct(pnl.netSales, prev.netSales),
            netProfit: pct(pnl.netProfit, prev.netProfit),
            expenses: pct(pnl.operatingExpenses, prev.operatingExpenses),
          },
        },
        sales: { byDay, byCategory, topByQty, topByProfit, byPayment, byEmployee },
        expenses: { byCategory: pnl.expensesByCategory, previous: prev.expensesByCategory, salary: pnl.salaryExpense, stockLosses: pnl.stockLosses },
        cashflow: { ...cashflow, openTotal: cfOpen, closeTotal: cfClose },
        balances, inventory: { ...inv, closingValue: snapClose.assets.inventoryValue },
        customers: { newCredit, collected, writtenOff, overdue },
        salesBreakdown,
        payroll,
      };
    }
    // receivables + prepaid + advances. Liabilities = payables + customer
    // credits + accrued salaries (+ tax). Equity = opening equity + capital
    // in − withdrawals + cumulative net profit. Must balance.
    async balanceSnapshot(asOf, options) {
      options = options || {};
      if (!options.legacy && (options.journal || await this._journalReportsActive())) {
        return this._journalBalanceSnapshot(asOf);
      }
      return this._documentBalanceSnapshot(asOf, options);
    }

    /**
     * Gross receipts still held by card/wallet providers (A4 clearing).
     * Document reports keep clearing-method receipts out of legacy money
     * accounts, so the balance sheet adds the unsettled amount back as a
     * cash-equivalent asset. Derived only from document snapshots so parity
     * with the journal stays meaningful.
     * @param {string} asOf YYYY-MM-DD
     * @returns {Promise<number>} outstanding clearing in minor units
     */
    async _documentClearingOutstanding(asOf, summary) {
      // L2: a month-end date reads the materialized per-method buckets; any
      // other date scans the documents (same components, same result).
      if (summary && BeeStore.summary.clearingThrough &&
        BeeStore.dates.endOfMonth(asOf) === asOf) {
        return BeeStore.money.roundMinor(BeeStore.summary.clearingThrough(summary, asOf.slice(0, 7)));
      }
      let clearing = 0;
      const sales = await this.repo.listRange('sales', '0000-01-01', asOf);
      for (const sale of sales) {
        if (sale.status === 'void') continue;
        for (const p of (sale.payments || [])) {
          if (p.methodKind !== 'clearing') continue;
          const date = p.date || sale.date;
          if (!date || date > asOf) continue;
          const amount = (Number(p.amountMinor) || 0) - (Number(p.changeMinor) || 0);
          if (amount > 0) clearing += amount;
        }
      }
      const collections = await this.repo.listRange('customerPayments', '0000-01-01', asOf);
      for (const p of collections) {
        if (p.methodKind !== 'clearing') continue;
        const amount = Number(p.amountMinor) || 0;
        if (amount > 0) clearing += amount;
      }
      const returns = await this.repo.listRange('salesReturns', '0000-01-01', asOf);
      for (const ret of returns) {
        if (ret.refundMode !== 'cash_refund' || ret.refundMethodKind !== 'clearing') continue;
        clearing -= Number(ret.refundMinor) || 0;
      }
      const settlements = await this.repo.listRange('cardSettlements', '0000-01-01', asOf,
        doc => !doc.voided);
      for (const doc of settlements) clearing -= Number(doc.grossMinor) || 0;
      // A4.2: an expense paid through a clearing method credits that same
      // waiting asset. Keep document parity with the journal route.
      const expenses = await this.repo.listRange('expenses', '0000-01-01', asOf,
        e => !e.voided && e.methodKind === 'clearing');
      for (const expense of expenses) clearing -= BeeStore.expenses._initialPaid(expense);
      const expensePayments = await this.repo.listRange('expensePayments', '0000-01-01', asOf,
        p => !p.voided && p.methodKind === 'clearing');
      for (const payment of expensePayments) clearing -= Number(payment.amountMinor) || 0;
      return BeeStore.money.roundMinor(clearing);
    }

    async _documentBalanceSnapshot(asOf, options) {
      const settings = await this.repo.get('meta', 'settings') || {};
      const startDate = settings.systemStartDate || '0000-01-01';
      const accounts = await this.repo.list('accounts');
      const customers = await this.repo.list('customers');
      const suppliers = await this.repo.list('suppliers');
      const summary = await this.repo.getSummary();
      const month = String(asOf).slice(0, 7);
      const monthEnd = BeeStore.dates.endOfMonth(asOf) === asOf;
      const useSummary = monthEnd && !(options && options.legacy);

      let cashBalance = 0;
      const cashByAccount = {};
      if (useSummary) {
        for (const a of accounts) {
          const bal = BeeStore.summary.accountBalanceAt(summary, a, month, false);
          cashByAccount[a.id] = bal;
          cashBalance += bal;
        }
      } else {
        for (const a of accounts) {
          const bal = await BeeStore.accounts.balanceAsOf(a.id, asOf);
          cashByAccount[a.id] = bal;
          cashBalance += bal;
        }
      }
      const clearingOutstanding = await this._documentClearingOutstanding(asOf, useSummary ? summary : null);
      if (clearingOutstanding) {
        cashByAccount.clearing = clearingOutstanding;
        cashBalance += clearingOutstanding;
      }

      const inventory = await BeeStore.stock.valueAsOf(asOf);
      const inventoryValue = inventory.totalCost;

      let receivables = 0, customerCredits = 0;
      if (useSummary) {
        const totals = BeeStore.summary.customerTotals(summary, customers, month);
        receivables = totals.receivables;
        customerCredits = totals.credits;
      } else {
        for (const c of customers) {
          const b = await BeeStore.customers.balance(c.id, asOf);
          if (b >= 0) receivables += b;
          else customerCredits += -b;
        }
      }

      let payables = 0;
      if (useSummary) {
        payables = BeeStore.summary.supplierTotals(summary, suppliers, month).payables;
      } else {
        for (const s of suppliers) {
          payables += await BeeStore.suppliers.balance(s.id, asOf);
        }
      }

      const prepaid = await BeeStore.expenses.prepaidAsOf(asOf);
      const accrued = await BeeStore.payroll.accruedAsOf(asOf);
      const advancesOutstanding = await BeeStore.payroll.advancesOutstandingAsOf(asOf);
      const payrollLiabilities = BeeStore.payroll.liabilityBalancesAsOf
        ? await BeeStore.payroll.liabilityBalancesAsOf(asOf)
        : { withholding: 0, employer: 0, endOfService: 0 };
      const fixedRegister = BeeStore.fixedAssets && BeeStore.fixedAssets.registerAsOf
        ? await BeeStore.fixedAssets.registerAsOf(asOf)
        : { costMinor: 0, accumulatedMinor: 0, netMinor: 0, rows: [] };
      const unpaidFixedAssets = BeeStore.fixedAssets && BeeStore.fixedAssets.unpaidAsOf
        ? await BeeStore.fixedAssets.unpaidAsOf(asOf) : 0;
      let unpaidExpenses = 0;
      if (useSummary) {
        unpaidExpenses = BeeStore.summary.unpaidExpensesThrough(summary, month);
      } else {
        unpaidExpenses = await BeeStore.expenses.unpaidAsOf(asOf);
      }

      // Only historical taxed invoices carry tax (new ones never do).
      let taxPayable = 0;
      if (useSummary) {
        taxPayable = BeeStore.summary.taxThrough(summary, month);
      } else {
        const sales = await this.repo.listRange('sales', '0000-01-01', asOf, s => s.status !== 'void');
        for (const s of sales) taxPayable += s.taxMinor || 0;
        const returns = await this.repo.listRange('salesReturns', '0000-01-01', asOf);
        for (const r of returns) taxPayable -= Number(r.taxMinor) || 0;
      }

      let capitalIn = 0, withdrawals = 0;
      if (useSummary) {
        const capital = BeeStore.summary.capitalThrough(summary, month);
        capitalIn = capital.capitalIn;
        withdrawals = capital.withdrawals;
      } else {
        const ownerTx = await this.repo.listRange('ownerTransactions', '0000-01-01', asOf);
        for (const t of ownerTx) {
          if (t.type === 'capital_in') capitalIn += t.amountMinor;
          else withdrawals += t.amountMinor;
        }
      }

      // Opening equity (v2 §8): static opening balances (never period flows)
      // plus opening-type stock contributions (owner-contributed inventory,
      // dated and auditable). Advances start at zero — no document can
      // predate systemStartDate, so none exist before the first day.
      let openingCash = 0;
      for (const a of accounts) openingCash += a.openingBalanceMinor || 0;
      let openReceivables = 0;
      for (const c of customers) openReceivables += c.openingBalanceMinor || 0;
      let openPayables = 0;
      for (const s of suppliers) openPayables += s.openingBalanceMinor || 0;
      let openInventory = 0;
      if (useSummary) {
        openInventory = BeeStore.summary.openingInventoryThrough(summary, month);
      } else {
        const openMoves = await this.repo.listRange('stockMovements', '0000-01-01', asOf,
          m => m.type === 'opening' || m.pnlTreatment === 'equity');
        for (const m of openMoves) {
          const qty = Number(m.qtyChange) || 0;
          const unit = m.avgCostAfterMinor != null
            ? Number(m.avgCostAfterMinor) : (Number(m.unitCostMinor) || 0);
          if (m.type === 'opening') {
            openInventory += qty * unit;
          } else {
            // Equity correction: its offset is opening equity, not P&L.
            openInventory += m.valueChangeMinor != null
              ? Number(m.valueChangeMinor) || 0 : qty * unit;
          }
        }
      }
      const openingEquity = (openingCash + openReceivables + openInventory) - openPayables;

      // Cumulative net profit from the start date through asOf.
      let cumulativeProfit;
      if (useSummary) {
        cumulativeProfit = BeeStore.summary.pnlRange(
          summary, String(startDate).slice(0, 7), month).netProfit;
      } else {
        const pnl = await this._documentProfitAndLoss(startDate, asOf, { legacy: true });
        cumulativeProfit = pnl.netProfit;
      }

      const assets = cashBalance + inventoryValue + receivables + prepaid.total +
        advancesOutstanding + fixedRegister.netMinor;
      const liabilities = payables + customerCredits + accrued.total + taxPayable +
        unpaidExpenses + unpaidFixedAssets + payrollLiabilities.withholding +
        payrollLiabilities.employer + payrollLiabilities.endOfService;
      const equityTotal = openingEquity + capitalIn - withdrawals + cumulativeProfit;
      const retained = equityTotal - (capitalIn - withdrawals) - openingEquity;
      const balanced = Math.abs(assets - (liabilities + equityTotal)) < 1;

      return {
        asOf,
        assets: {
          cashBalance, cashByAccount, clearingOutstanding, inventoryValue,
          receivables, prepaid: prepaid.total, advancesOutstanding,
          fixedAssetsCost: fixedRegister.costMinor,
          accumulatedDepreciation: fixedRegister.accumulatedMinor,
          fixedAssetsNet: fixedRegister.netMinor,
          total: assets,
        },
        liabilities: {
          payables, customerCredits, unpaidExpenses, unpaidFixedAssets,
          accruedSalaries: accrued.total,
          accruedWithholdings: payrollLiabilities.withholding,
          accruedEmployer: payrollLiabilities.employer,
          endOfService: payrollLiabilities.endOfService,
          taxPayable, total: liabilities,
        },
        equity: {
          openingEquity, capitalIn, withdrawals,
          retained: cumulativeProfit, cumulativeProfit, total: equityTotal,
        },
        balanced,
      };
    }

    // ---------------------------------------------------------------------
    // A3: journal-derived reports, parity report and cut-over approval.
    // ---------------------------------------------------------------------

    async _journalReportsActive() {
      const meta = await this.repo.get('meta', 'meta');
      if (!meta || !meta.journalApproval) return false;
      if (meta.journalApproval.status !== 'approved') return false;
      if (meta.journalReplay && meta.journalReplay.needed) return false;
      if (meta.journalReplay && meta.journalReplay.ok === false) return false;
      return true;
    }

    /**
     * Reads every journal line up to `to` once and aggregates balances by
     * account and by account+party. All report calculations below use it.
     * @param {string} from YYYY-MM-DD
     * @param {string} to YYYY-MM-DD
     * @returns {Promise<object>} {entries, chart, byId, balances, party}
     */
    async _journalContext(from, to) {
      const [entries, chart] = await Promise.all([
        this.repo.listRange('journalEntries', from || '0000-01-01', to || '9999-12-31'),
        this.repo.list('chartOfAccounts'),
      ]);
      const byId = new Map(chart.map(a => [a.id, a]));
      const balances = new Map();
      const party = new Map();
      // Year-end closing entries move P&L balances into 3040. Reports measure
      // performance and equity from the underlying postings, so they are kept
      // aside and only used to present retained earnings separately.
      const closingEntries = entries.filter(e => e.sourceType === 'YEAR_CLOSE');
      for (const entry of entries) {
        if (entry.sourceType === 'YEAR_CLOSE') continue;
        for (const line of (entry.lines || [])) {
          const amount = (Number(line.debitMinor) || 0) - (Number(line.creditMinor) || 0);
          if (!amount) continue;
          balances.set(line.accountId, (balances.get(line.accountId) || 0) + amount);
          if (line.partyType && line.partyId) {
            const key = line.accountId + '\u0000' + line.partyType + '\u0000' + line.partyId;
            party.set(key, (party.get(key) || 0) + amount);
          }
        }
      }
      return {
        entries: entries.filter(e => e.sourceType !== 'YEAR_CLOSE'),
        closingEntries, chart, byId, balances, party,
      };
    }

    _ctxAccountBalance(ctx, accountId) {
      return ctx.balances.get(accountId) || 0;
    }

    _ctxSystemBalance(ctx, systemKey, code) {
      let total = 0;
      for (const account of ctx.chart) {
        if (account.systemKey === systemKey ||
          (code && String(account.code) === String(code))) {
          total += this._ctxAccountBalance(ctx, account.id);
        }
      }
      return total;
    }

    /**
     * Journal P&L using the v5 account mapping. Debit-positive account
     * balances are converted back to report signs (revenue credits positive).
     * @param {object} ctx journal context
     * @returns {object} same shape as the document profitAndLoss
     */
    _journalPnlFromContext(ctx) {
      // `0 - x` (not unary minus) keeps an empty month at +0, never -0.
      const netSales = 0 - (this._ctxSystemBalance(ctx, 'sales_revenue', '4010') +
        this._ctxSystemBalance(ctx, 'sales_returns', '4020'));
      const cogs = this._ctxSystemBalance(ctx, 'cogs', '5010');
      const salaryExpense = this._ctxSystemBalance(ctx, 'salaries', '6100');
      const employerExpense = this._ctxSystemBalance(ctx, 'employer_costs', '6110');
      const endOfServiceExpense = this._ctxSystemBalance(ctx, 'end_of_service_expense', '6120');
      const depreciationExpense = this._ctxSystemBalance(ctx, 'depreciation', '6300');
      const assetSaleLoss = this._ctxSystemBalance(ctx, 'asset_sale_loss', '6350');
      const assetSaleGain = -this._ctxSystemBalance(ctx, 'asset_sale_gain', '4110');
      const stockLosses = this._ctxSystemBalance(ctx, 'inventory_loss', '5020');
      const stockRevaluation = this._ctxSystemBalance(ctx, 'inventory_revaluation', '5030');
      const cardFees = this._ctxSystemBalance(ctx, 'card_fees', '6200');
      const cashShortage = this._ctxSystemBalance(ctx, 'cash_shortage', '6400');
      const otherIncomeAll = -this._ctxSystemBalance(ctx, 'other_income', '4100');
      // 4100 also carries manual cash surpluses. Split them out so
      // `cashDifference` stays manual-only and `otherIncome` reports rounding
      // and gratuities from overpayments (v4 R2.2).
      let cashSurplus = 0;
      for (const entry of ctx.entries) {
        if (entry.sourceType !== 'CASH_ADJUSTMENT' &&
          String(entry.event || '').indexOf('CASH_DIFFERENCE') !== 0) continue;
        for (const line of (entry.lines || [])) {
          const account = ctx.byId.get(line.accountId);
          if (!account || (account.systemKey !== 'other_income' &&
            String(account.code) !== '4100')) continue;
          cashSurplus += (Number(line.creditMinor) || 0) - (Number(line.debitMinor) || 0);
        }
      }
      const otherIncome = otherIncomeAll - cashSurplus;
      const cashDifference = cashSurplus - cashShortage;

      const special = new Set([
        'cogs', 'inventory_loss', 'inventory_revaluation',
        'salaries', 'employer_costs', 'end_of_service_expense', 'depreciation',
        'asset_sale_gain', 'asset_sale_loss', 'card_fees', 'cash_shortage',
      ]);
      const expensesByCategory = {};
      let otherExpenses = 0;
      for (const account of ctx.chart) {
        if (account.type !== 'expense') continue;
        if (special.has(account.systemKey)) continue;
        if (['5010', '5020', '5030', '6100', '6110', '6120', '6200', '6300',
          '6350', '6400'].indexOf(String(account.code)) >= 0) continue;
        const amount = this._ctxAccountBalance(ctx, account.id);
        if (!amount) continue;
        const key = account.nameAr || account.code || 'أخرى';
        expensesByCategory[key] = (expensesByCategory[key] || 0) + amount;
        otherExpenses += amount;
      }
      if (cardFees) expensesByCategory['عمولات البطاقات والمحافظ'] = cardFees;

      const grossProfit = (netSales - cogs) || 0;
      const margin = netSales > 0 ? (grossProfit / netSales * 100).toFixed(1) : '0.0';
      const split = BeeStore.summary.expenseSplit({
        expensesTotal: otherExpenses, salaryExpense, employerExpense,
        endOfServiceExpense, depreciationExpense, assetSaleLoss, assetSaleGain,
        stockLosses, stockRevaluation, cardFees, cashDifference,
      });
      const operatingExpenses = split.operatingExpenses;
      return {
        netSales, cogs, grossProfit, margin,
        operatingExpenses, salaryExpense, employerExpense, endOfServiceExpense,
        depreciationExpense, assetSaleGain, assetSaleLoss,
        stockLosses, stockRevaluation, cardFees,
        cashDifference, otherIncome, expensesByCategory,
        expensesBeforeGains: split.expensesBeforeGains, gains: split.gains,
        salesProfit: (grossProfit + otherIncome - split.expensesBeforeGains) || 0,
        netProfit: (grossProfit + otherIncome - operatingExpenses) || 0,
        source: 'journal',
      };
    }

    async _journalProfitAndLoss(from, to) {
      const ctx = await this._journalContext(from, to);
      return { from, to, ...this._journalPnlFromContext(ctx) };
    }

    _isMoneyChartAccount(account) {
      if (!account) return false;
      if (account.systemKey === 'cash') return true;
      if (account.clearing) return true;
      return !!account.legacyAccountId;
    }

    /**
     * Balance sheet straight from the journal. Control accounts are used as
     * stored; the report is balanced by construction unless a mapped account
     * is missing from the chart.
     * @param {string} asOf YYYY-MM-DD
     * @returns {Promise<object>} same shape as the document balanceSnapshot
     */
    async _journalBalanceSnapshot(asOf) {
      const settings = await this.repo.get('meta', 'settings') || {};
      const ctx = await this._journalContext('0000-01-01', asOf);
      const pnl = this._journalPnlFromContext(ctx);

      let cashBalance = 0;
      let clearingOutstanding = 0;
      const cashByAccount = {};
      for (const account of ctx.chart) {
        if (!this._isMoneyChartAccount(account)) continue;
        const balance = this._ctxAccountBalance(ctx, account.id);
        if (account.clearing) {
          // Same key as the document snapshot: one line for money still in
          // card/wallet clearing, whatever the number of clearing accounts.
          clearingOutstanding += balance;
          if (balance) cashByAccount.clearing = (cashByAccount.clearing || 0) + balance;
        } else {
          cashByAccount[account.legacyAccountId || account.id] = balance;
        }
        cashBalance += balance;
      }

      const inventoryValue = this._ctxSystemBalance(ctx, 'inventory', '1200');
      // Present each customer's net position (AR 1100 + credits 2030), like
      // the customer statement: a customer who owes 100 and holds a 30 credit
      // is a 70 receivable, not a 100 asset and a 30 liability (set-off
      // within the same counterparty). Lines without a party stay as booked.
      const arTotal = this._ctxSystemBalance(ctx, 'ar', '1100');
      const creditsTotal = this._ctxSystemBalance(ctx, 'customer_credits', '2030');
      let receivables = 0;
      let customerCredits = 0;
      let taggedNet = 0;
      for (const net of this._journalCustomerBalances(ctx).values()) {
        taggedNet += net;
        if (net >= 0) receivables += net;
        else customerCredits += -net;
      }
      const untagged = arTotal + creditsTotal - taggedNet;
      if (untagged >= 0) receivables += untagged;
      else customerCredits += -untagged;
      const payables = -this._ctxSystemBalance(ctx, 'ap', '2010');
      const prepaid = this._ctxSystemBalance(ctx, 'prepaid', '1300');
      const accruedExpensesTotal = -this._ctxSystemBalance(ctx, 'accrued_expenses', '2020');
      const accruedSalaries = -this._ctxSystemBalance(ctx, 'accrued_salaries', '2100');
      const accruedWithholdings = -this._ctxSystemBalance(ctx, 'accrued_withholdings', '2110');
      const accruedEmployer = -this._ctxSystemBalance(ctx, 'accrued_employer', '2120');
      const endOfService = -this._ctxSystemBalance(ctx, 'end_of_service', '2200');
      const fixedAssetsCost = this._ctxSystemBalance(ctx, 'fixed_assets', '1500');
      const accumulatedDepreciation = -this._ctxSystemBalance(ctx, 'accumulated_depreciation', '1590');
      const fixedAssetsNet = fixedAssetsCost - accumulatedDepreciation;
      // 2020 also carries unpaid fixed-asset purchases. Split that portion by
      // source so the document and journal snapshots compare like with like.
      const accruedAccountIds = new Set(ctx.chart
        .filter(a => a.systemKey === 'accrued_expenses' || String(a.code) === '2020')
        .map(a => a.id));
      let unpaidFixedAssets = 0;
      for (const entry of ctx.entries) {
        if (entry.sourceType !== 'FIXED_ASSET' &&
          entry.sourceType !== 'FIXED_ASSET_PAYMENT') continue;
        for (const line of (entry.lines || [])) {
          if (!accruedAccountIds.has(line.accountId)) continue;
          unpaidFixedAssets += (Number(line.creditMinor) || 0) -
            (Number(line.debitMinor) || 0);
        }
      }
      const unpaidExpenses = accruedExpensesTotal - unpaidFixedAssets;
      const taxPayable = -this._ctxSystemBalance(ctx, 'tax_payable', '2300');
      const advancesOutstanding = this._ctxSystemBalance(ctx, 'employee_advances', '1150');
      const openingEquity = -this._ctxSystemBalance(ctx, 'opening_equity', '3030');
      const capitalIn = -this._ctxSystemBalance(ctx, 'capital', '3010');
      const withdrawals = this._ctxSystemBalance(ctx, 'drawings', '3020');
      const cumulativeProfit = pnl.netProfit;

      const assets = cashBalance + inventoryValue + receivables + prepaid +
        advancesOutstanding + fixedAssetsNet;
      const liabilities = payables + customerCredits + accruedSalaries +
        accruedWithholdings + accruedEmployer + endOfService + taxPayable +
        unpaidExpenses + unpaidFixedAssets;
      const equityTotal = openingEquity + capitalIn - withdrawals + cumulativeProfit;
      // Retained earnings of closed fiscal years (3040, from closing entries
      // up to asOf) and the result of the years still open.
      let retainedEarnings = 0;
      for (const entry of ctx.closingEntries || []) {
        for (const line of (entry.lines || [])) {
          const account = ctx.byId.get(line.accountId);
          if (!account || account.systemKey !== 'retained_earnings') continue;
          retainedEarnings += (Number(line.creditMinor) || 0) - (Number(line.debitMinor) || 0);
        }
      }
      const currentProfit = cumulativeProfit - retainedEarnings;
      return {
        asOf,
        assets: {
          cashBalance, cashByAccount, clearingOutstanding, inventoryValue,
          receivables, prepaid, advancesOutstanding,
          fixedAssetsCost, accumulatedDepreciation, fixedAssetsNet,
          total: assets,
        },
        liabilities: {
          payables, customerCredits, unpaidExpenses, unpaidFixedAssets,
          accruedSalaries, accruedWithholdings, accruedEmployer, endOfService,
          taxPayable, total: liabilities,
        },
        equity: {
          openingEquity, capitalIn, withdrawals,
          retained: cumulativeProfit, cumulativeProfit,
          retainedEarnings, currentProfit, total: equityTotal,
        },
        balanced: assets === liabilities + equityTotal,
        source: 'journal',
      };
    }

    /**
     * Net per-customer position from AR + customer credits. Positive means the
     * customer owes; negative is a credit balance. AR lines are debit-positive,
     * while a 2030 credit is a negative balance, so both are summed as stored.
     * @param {object} ctx journal context
     * @returns {Map<string,number>} customerId → balance
     */
    _journalCustomerBalances(ctx) {
      const out = new Map();
      for (const account of ctx.chart) {
        if (account.systemKey !== 'ar' && account.systemKey !== 'customer_credits') continue;
        for (const [key, amount] of ctx.party) {
          const parts = key.split('\u0000');
          if (parts[0] !== account.id || parts[1] !== 'customer') continue;
          const id = parts[2];
          out.set(id, (out.get(id) || 0) + amount);
        }
      }
      return out;
    }

    _journalSupplierBalances(ctx) {
      const out = new Map();
      for (const account of ctx.chart) {
        if (account.systemKey !== 'ap') continue;
        for (const [key, amount] of ctx.party) {
          const parts = key.split('\u0000');
          if (parts[0] !== account.id || parts[1] !== 'supplier') continue;
          out.set(parts[2], (out.get(parts[2]) || 0) - amount);
        }
      }
      return out;
    }

    /**
     * Traceable §3.2 residual per stock movement: tracked value minus the old
     * quantity × unit-cost formula. Used to explain the only permitted parity
     * difference.
     * @param {string} asOf YYYY-MM-DD
     * @returns {Promise<object>} {netMinor, movements}
     */
    async _inventoryRounding(asOf) {
      const movements = await this.repo.listRange('stockMovements', '0000-01-01', asOf);
      const round = (v) => Math.round(Number(v) || 0);
      const traced = [];
      let netMinor = 0;
      for (const m of movements) {
        const qty = Number(m.qtyChange) || 0;
        const legacyMinor = round(qty * (Number(m.unitCostMinor) || 0));
        const trackedMinor = m.valueChangeMinor != null
          ? round(m.valueChangeMinor) : legacyMinor;
        const residualMinor = trackedMinor - legacyMinor;
        if (residualMinor === 0) continue;
        netMinor += residualMinor;
        traced.push({
          id: m.id, date: m.date, type: m.type, variantId: m.variantId,
          qtyChange: qty, unitCostMinor: round(m.unitCostMinor),
          trackedMinor, legacyMinor, residualMinor,
        });
      }
      traced.sort((a, b) => String(a.date).localeCompare(String(b.date)) ||
        String(a.id).localeCompare(String(b.id)));
      return { netMinor, movements: traced };
    }

    _pnlDifferences(documentPnl, journalPnl) {
      const keys = ['netSales', 'cogs', 'grossProfit', 'operatingExpenses',
        'salaryExpense', 'employerExpense', 'endOfServiceExpense',
        'depreciationExpense', 'assetSaleGain', 'assetSaleLoss',
        'stockLosses', 'stockRevaluation', 'cardFees', 'cashDifference',
        'otherIncome', 'salesProfit', 'netProfit'];
      const differences = {};
      const failures = [];
      for (const key of keys) {
        const value = (Number(journalPnl[key]) || 0) - (Number(documentPnl[key]) || 0);
        differences[key] = value;
        if (value !== 0) {
          failures.push({
            scope: 'pnl', field: key,
            documentMinor: Number(documentPnl[key]) || 0,
            journalMinor: Number(journalPnl[key]) || 0,
            differenceMinor: value,
          });
        }
      }
      const categories = new Set([
        ...Object.keys(documentPnl.expensesByCategory || {}),
        ...Object.keys(journalPnl.expensesByCategory || {}),
      ]);
      differences.expensesByCategory = {};
      for (const key of categories) {
        const value = (journalPnl.expensesByCategory[key] || 0) -
          (documentPnl.expensesByCategory[key] || 0);
        differences.expensesByCategory[key] = value;
        if (value !== 0) {
          failures.push({
            scope: 'pnl-category', field: key,
            documentMinor: documentPnl.expensesByCategory[key] || 0,
            journalMinor: journalPnl.expensesByCategory[key] || 0,
            differenceMinor: value,
          });
        }
      }
      return { differences, failures };
    }

    _snapshotDifferences(documentSnap, journalSnap) {
      const fields = [
        ['assets.cashBalance', documentSnap.assets.cashBalance, journalSnap.assets.cashBalance],
        ['assets.inventoryValue', documentSnap.assets.inventoryValue, journalSnap.assets.inventoryValue],
        ['assets.receivables', documentSnap.assets.receivables, journalSnap.assets.receivables],
        ['assets.prepaid', documentSnap.assets.prepaid, journalSnap.assets.prepaid],
        ['assets.advancesOutstanding', documentSnap.assets.advancesOutstanding, journalSnap.assets.advancesOutstanding],
        ['assets.fixedAssetsNet', documentSnap.assets.fixedAssetsNet, journalSnap.assets.fixedAssetsNet],
        ['assets.accumulatedDepreciation', documentSnap.assets.accumulatedDepreciation, journalSnap.assets.accumulatedDepreciation],
        ['assets.total', documentSnap.assets.total, journalSnap.assets.total],
        ['liabilities.payables', documentSnap.liabilities.payables, journalSnap.liabilities.payables],
        ['liabilities.customerCredits', documentSnap.liabilities.customerCredits, journalSnap.liabilities.customerCredits],
        ['liabilities.unpaidExpenses', documentSnap.liabilities.unpaidExpenses, journalSnap.liabilities.unpaidExpenses],
        ['liabilities.unpaidFixedAssets', documentSnap.liabilities.unpaidFixedAssets, journalSnap.liabilities.unpaidFixedAssets],
        ['liabilities.accruedSalaries', documentSnap.liabilities.accruedSalaries, journalSnap.liabilities.accruedSalaries],
        ['liabilities.accruedWithholdings', documentSnap.liabilities.accruedWithholdings, journalSnap.liabilities.accruedWithholdings],
        ['liabilities.accruedEmployer', documentSnap.liabilities.accruedEmployer, journalSnap.liabilities.accruedEmployer],
        ['liabilities.endOfService', documentSnap.liabilities.endOfService, journalSnap.liabilities.endOfService],
        ['liabilities.taxPayable', documentSnap.liabilities.taxPayable, journalSnap.liabilities.taxPayable],
        ['liabilities.total', documentSnap.liabilities.total, journalSnap.liabilities.total],
        ['equity.openingEquity', documentSnap.equity.openingEquity, journalSnap.equity.openingEquity],
        ['equity.capitalIn', documentSnap.equity.capitalIn, journalSnap.equity.capitalIn],
        ['equity.withdrawals', documentSnap.equity.withdrawals, journalSnap.equity.withdrawals],
        ['equity.cumulativeProfit', documentSnap.equity.cumulativeProfit, journalSnap.equity.cumulativeProfit],
        ['equity.total', documentSnap.equity.total, journalSnap.equity.total],
      ];
      const differences = {};
      const failures = [];
      for (const row of fields) {
        const value = (Number(row[2]) || 0) - (Number(row[1]) || 0);
        differences[row[0]] = value;
        if (value !== 0) {
          failures.push({
            scope: 'balance-sheet', field: row[0],
            documentMinor: Number(row[1]) || 0,
            journalMinor: Number(row[2]) || 0,
            differenceMinor: value,
          });
        }
      }
      if (documentSnap.balanced !== journalSnap.balanced) {
        failures.push({
          scope: 'balance-sheet', field: 'balanced',
          document: documentSnap.balanced, journal: journalSnap.balanced,
        });
      }
      return { differences, failures };
    }

    /**
     * v5 §12.9 migration parity report. Replays documents when the schema-6
     * flag says so, then compares journal and document-derived P&L per month,
     * month-end balance sheets, money-account balances, customer/supplier
     * sub-ledgers and inventory. Any unexplained difference is a failure and
     * blocks the report cut-over.
     * @param {object} [options] {from,to,replay}
     * @returns {Promise<object>} report
     */
    async parityReport(options) {
      options = options || {};
      let replay = null;
      let meta = await this.repo.get('meta', 'meta');
      if (BeeStore.posting && BeeStore.posting.replayAll &&
        (options.replay || (meta && meta.journalReplay && meta.journalReplay.needed))) {
        if (!BeeStore.posting.repo) BeeStore.posting.repo = this.repo;
        replay = await BeeStore.posting.replayAll();
        meta = await this.repo.get('meta', 'meta');
      }

      const settings = await this.repo.get('meta', 'settings') || {};
      const entries = await this.repo.list('journalEntries');
      let from = options.from || settings.systemStartDate;
      if (!from) {
        from = entries.length
          ? entries.reduce((min, e) => (e.date < min ? e.date : min), entries[0].date)
          : BeeStore.dates.startOfMonth(BeeStore.dates.today());
      }
      let to = options.to || BeeStore.dates.today();
      for (const entry of entries) {
        if (entry.date && entry.date > to) to = entry.date;
      }
      if (from > to) {
        throw BeeStore.errors.err('VALIDATION', 'تاريخ بداية تقرير المطابقة بعد نهايته');
      }

      const failures = [];
      const months = [];
      const monthEnd = (m) => m + '-' + String(BeeStore.dates.daysInMonth(m)).padStart(2, '0');
      let cursor = BeeStore.dates.startOfMonth(from);
      while (cursor <= to) {
        const month = cursor.slice(0, 7);
        const mFrom = month + '-01';
        const mTo = monthEnd(month);
        const documentPnl = await this._documentProfitAndLoss(mFrom, mTo, { legacy: true });
        const journalPnl = await this._journalProfitAndLoss(mFrom, mTo);
        const diff = this._pnlDifferences(documentPnl, journalPnl);
        const monthFailures = diff.failures.map(f => ({ ...f, month }));
        failures.push(...monthFailures);
        months.push({
          month, from: mFrom, to: mTo,
          document: documentPnl, journal: journalPnl,
          differences: diff.differences,
          ok: monthFailures.length === 0,
        });
        const next = BeeStore.dates.addMonths(month + '-01', 1);
        cursor = BeeStore.dates.startOfMonth(next);
      }

      const snapshotDates = [];
      for (const row of months) {
        if (row.to <= to) snapshotDates.push(row.to);
      }
      if (snapshotDates.length === 0 || snapshotDates[snapshotDates.length - 1] !== to) {
        snapshotDates.push(to);
      }

      const snapshots = [];
      let lastDocument = null;
      let lastJournal = null;
      for (const asOf of snapshotDates) {
        const documentSnap = await this._documentBalanceSnapshot(asOf, { legacy: true });
        const journalSnap = await this._journalBalanceSnapshot(asOf);
        const diff = this._snapshotDifferences(documentSnap, journalSnap);
        failures.push(...diff.failures.map(f => ({ ...f, asOf })));
        snapshots.push({
          asOf, document: documentSnap, journal: journalSnap,
          differences: diff.differences, ok: diff.failures.length === 0,
        });
        lastDocument = documentSnap;
        lastJournal = journalSnap;
      }

      // Per-money-account balances at the report end date.
      const asOf = to;
      const accounts = [];
      const documentCash = (lastDocument && lastDocument.assets.cashByAccount) || {};
      const journalCash = (lastJournal && lastJournal.assets.cashByAccount) || {};
      const legacyAccounts = await this.repo.list('accounts');
      const names = new Map(legacyAccounts.map(a => [a.id, a.name]));
      const cashKeys = new Set([...Object.keys(documentCash), ...Object.keys(journalCash)]);
      for (const key of cashKeys) {
        const documentMinor = Number(documentCash[key]) || 0;
        const journalMinor = Number(journalCash[key]) || 0;
        const differenceMinor = journalMinor - documentMinor;
        accounts.push({
          accountId: key, name: names.get(key) || key,
          documentMinor, journalMinor, differenceMinor,
        });
        if (differenceMinor !== 0) {
          failures.push({
            scope: 'account', asOf, field: key,
            documentMinor, journalMinor, differenceMinor,
          });
        }
      }

      // Customer and supplier sub-ledgers at the report end date.
      const ctx = await this._journalContext('0000-01-01', asOf);
      const journalCustomers = this._journalCustomerBalances(ctx);
      const journalSuppliers = this._journalSupplierBalances(ctx);
      const customers = [];
      for (const c of (await this.repo.list('customers'))) {
        const documentMinor = await BeeStore.customers.balance(c.id, asOf);
        const journalMinor = journalCustomers.get(c.id) || 0;
        const differenceMinor = journalMinor - documentMinor;
        customers.push({
          customerId: c.id, name: c.name,
          documentMinor, journalMinor, differenceMinor,
        });
        if (differenceMinor !== 0) {
          failures.push({
            scope: 'customer', asOf, field: c.id,
            documentMinor, journalMinor, differenceMinor,
          });
        }
      }
      const suppliers = [];
      for (const s of (await this.repo.list('suppliers'))) {
        const documentMinor = await BeeStore.suppliers.balance(s.id, asOf);
        const journalMinor = journalSuppliers.get(s.id) || 0;
        const differenceMinor = journalMinor - documentMinor;
        suppliers.push({
          supplierId: s.id, name: s.name,
          documentMinor, journalMinor, differenceMinor,
        });
        if (differenceMinor !== 0) {
          failures.push({
            scope: 'supplier', asOf, field: s.id,
            documentMinor, journalMinor, differenceMinor,
          });
        }
      }

      // Inventory control 1200 vs the stock sub-ledger, with §3.2 traces.
      const documentInventory = lastDocument ? lastDocument.assets.inventoryValue : 0;
      const journalInventory = lastJournal ? lastJournal.assets.inventoryValue : 0;
      const inventoryDiff = journalInventory - documentInventory;
      const rounding = await this._inventoryRounding(asOf);
      const roundingAllowed = inventoryDiff !== 0 &&
        Math.abs(inventoryDiff) === Math.abs(rounding.netMinor);
      const inventory = {
        asOf, documentMinor: documentInventory, journalMinor: journalInventory,
        differenceMinor: inventoryDiff,
        roundingAllowed,
        roundingNetMinor: rounding.netMinor,
        roundingTraces: rounding.movements.slice(0, 200),
      };
      if (inventoryDiff !== 0 && !roundingAllowed) {
        failures.push({
          scope: 'inventory', asOf, field: 'inventory',
          documentMinor: documentInventory, journalMinor: journalInventory,
          differenceMinor: inventoryDiff,
        });
      }

      const replayOk = !(meta && meta.journalReplay && meta.journalReplay.needed) &&
        !(meta && meta.journalReplay && meta.journalReplay.ok === false);
      return {
        generatedAt: BeeStore.dates.now(),
        from, to,
        replay,
        replayOk,
        months,
        snapshots,
        accounts,
        customers,
        suppliers,
        inventory,
        failures,
        ok: failures.length === 0 && replayOk,
        canApprove: failures.length === 0 && replayOk,
        approval: meta ? meta.journalApproval || null : null,
      };
    }

    /**
     * Stores the owner/accountant approval only when the parity report has no
     * unexplained differences. Reports switch to the journal afterwards.
     * @param {object} [options] {approvedBy,from,to}
     * @returns {Promise<object>} approval record
     */
    async approveJournal(options) {
      options = options || {};
      const report = await this.parityReport(options);
      if (!report.ok) {
        throw BeeStore.errors.err('VALIDATION',
          'لا يمكن اعتماد التقارير من اليومية: توجد ' + report.failures.length +
          ' فروقات غير مفسّرة في تقرير المطابقة');
      }
      const now = BeeStore.dates.now();
      const approval = {
        status: 'approved',
        approvedAt: now,
        approvedBy: options.approvedBy || 'owner',
        from: report.from,
        to: report.to,
        parity: {
          ok: report.ok,
          months: report.months.length,
          snapshots: report.snapshots.length,
          failures: report.failures.length,
        },
      };
      await this.repo.transaction(async (tx) => {
        const meta = (await tx.get('meta', 'meta')) || { id: 'meta' };
        meta.journalApproval = approval;
        tx.put('meta', meta);
      });
      return approval;
    }

    /**
     * Revokes the journal cut-over approval; future reports fall back to the
     * document-derived calculation until a new parity run is approved.
     * @param {string} [reason]
     * @returns {Promise<object>} revoked approval record
     */
    async revokeJournalApproval(reason) {
      const now = BeeStore.dates.now();
      let revoked = null;
      await this.repo.transaction(async (tx) => {
        const meta = (await tx.get('meta', 'meta')) || { id: 'meta' };
        revoked = {
          ...(meta.journalApproval || {}),
          status: 'revoked',
          revokedAt: now,
          revokeReason: reason || '',
        };
        meta.journalApproval = revoked;
        tx.put('meta', meta);
      });
      return revoked;
    }

    async journalReportStatus() {
      const meta = await this.repo.get('meta', 'meta') || {};
      return {
        active: await this._journalReportsActive(),
        approval: meta.journalApproval || null,
        replay: meta.journalReplay || null,
      };
    }

    // v2 §9.3: why profit differs from cash. Must equal actual cash change.
    async profitCashReconciliation(month) {
      const { from, to } = BeeStore.dates.monthRange(month);
      const openDay = BeeStore.dates.addDays(from, -1);
      const pnl = await this.profitAndLoss(from, to);
      const snapOpen = await this.balanceSnapshot(openDay);
      const snapClose = await this.balanceSnapshot(to);
      const d = (a, b) => b - a;
      const dInv = d(snapOpen.assets.inventoryValue, snapClose.assets.inventoryValue);
      const dRec = d(snapOpen.assets.receivables, snapClose.assets.receivables);
      const dPre = d(snapOpen.assets.prepaid, snapClose.assets.prepaid);
      const dPay = d(snapOpen.liabilities.payables, snapClose.liabilities.payables);
      const dAcc = d(snapOpen.liabilities.accruedSalaries, snapClose.liabilities.accruedSalaries);
      const dWithholding = d(snapOpen.liabilities.accruedWithholdings || 0,
        snapClose.liabilities.accruedWithholdings || 0);
      const dEmployer = d(snapOpen.liabilities.accruedEmployer || 0,
        snapClose.liabilities.accruedEmployer || 0);
      const dEos = d(snapOpen.liabilities.endOfService || 0,
        snapClose.liabilities.endOfService || 0);
      const dUnpaid = d(snapOpen.liabilities.unpaidExpenses || 0,
        snapClose.liabilities.unpaidExpenses || 0);
      const dUnpaidFixed = d(snapOpen.liabilities.unpaidFixedAssets || 0,
        snapClose.liabilities.unpaidFixedAssets || 0);
      const dFixed = d(snapOpen.assets.fixedAssetsNet || 0,
        snapClose.assets.fixedAssetsNet || 0);
      const dAdv = d(snapOpen.assets.advancesOutstanding, snapClose.assets.advancesOutstanding);
      const dTax = d(snapOpen.liabilities.taxPayable, snapClose.liabilities.taxPayable);
      // 2030 customer credits are cash received and owed back to customers
      // (prepayments, overpayments kept as credit): an increase is cash in.
      const dCredits = d(snapOpen.liabilities.customerCredits || 0,
        snapClose.liabilities.customerCredits || 0);
      const cashFromOperations = pnl.netProfit - dInv - dRec - dPre + dPay +
        dAcc + dWithholding + dEmployer + dEos + dUnpaid + dUnpaidFixed -
        dFixed - dAdv + dTax + dCredits;
      const capitalIn = snapClose.equity.capitalIn - snapOpen.equity.capitalIn;
      const withdrawals = snapClose.equity.withdrawals - snapOpen.equity.withdrawals;
      // Opening balances entered during the month (cash, stock, receivables,
      // payables) change equity 3030 without being profit or capital.
      const openingBalances = d(snapOpen.equity.openingEquity || 0,
        snapClose.equity.openingEquity || 0);
      const cashChange = cashFromOperations + capitalIn - withdrawals + openingBalances;
      const actualCashChange = snapClose.assets.cashBalance - snapOpen.assets.cashBalance;
      const activities = await this._cashFlowByActivity(from, to);
      return {
        month, from, to,
        netProfit: pnl.netProfit,
        deltas: {
          inventory: dInv, receivables: dRec, prepaid: dPre, payables: dPay,
          accrued: dAcc, withholding: dWithholding, employer: dEmployer,
          endOfService: dEos, unpaidExpenses: dUnpaid,
          unpaidFixedAssets: dUnpaidFixed, fixedAssets: dFixed,
          advances: dAdv, tax: dTax, customerCredits: dCredits,
        },
        cashFromOperations, capitalIn, withdrawals, openingBalances,
        cashChange, actualCashChange,
        activities,
        matches: Math.abs(cashChange - actualCashChange) < 1,
      };
    }

    /**
     * Direct cash flow by IAS 7 activity, read from the journal: every line
     * on a money account (cash, bank, wallet clearing) is classified by its
     * entry's source document. Transfers between money accounts net to zero.
     * Returns null while journal reports are not active (legacy data not yet
     * replayed), because the journal would then be incomplete.
     * @param {string} from YYYY-MM-DD
     * @param {string} to YYYY-MM-DD
     * @returns {Promise<object|null>} {operating,investing,financing,opening,total}
     */
    async _cashFlowByActivity(from, to) {
      if (!(await this._journalReportsActive())) return null;
      const ctx = await this._journalContext(from, to);
      const out = { operating: 0, investing: 0, financing: 0, opening: 0, total: 0 };
      const investing = ['FIXED_ASSET', 'FIXED_ASSET_PAYMENT'];
      const financing = ['OWNER_TRANSACTION'];
      for (const entry of ctx.entries) {
        let delta = 0;
        for (const line of (entry.lines || [])) {
          if (!this._isMoneyChartAccount(ctx.byId.get(line.accountId))) continue;
          delta += (Number(line.debitMinor) || 0) - (Number(line.creditMinor) || 0);
        }
        if (!delta) continue;
        const type = entry.sourceType;
        if (investing.indexOf(type) >= 0) out.investing += delta;
        else if (financing.indexOf(type) >= 0) out.financing += delta;
        else if (type === 'OPENING') out.opening += delta;
        else out.operating += delta;
        out.total += delta;
      }
      return out;
    }

    // v2 §9.4: two months side by side with differences.
    async compareMonths(a, b) {
      const ra = BeeStore.dates.monthRange(a), rb = BeeStore.dates.monthRange(b);
      const pa = await this.profitAndLoss(ra.from, ra.to);
      const pb = await this.profitAndLoss(rb.from, rb.to);
      const keys = ['netSales', 'cogs', 'grossProfit', 'operatingExpenses', 'salaryExpense', 'stockLosses', 'netProfit'];
      const diff = {};
      for (const k of keys) diff[k] = pb[k] - pa[k];
      const catKeys = new Set([...Object.keys(pa.expensesByCategory), ...Object.keys(pb.expensesByCategory)]);
      const catDiff = {};
      for (const k of catKeys) {
        catDiff[k] = (pb.expensesByCategory[k] || 0) - (pa.expensesByCategory[k] || 0);
      }
      return { a: { month: a, ...pa }, b: { month: b, ...pb }, diff, catDiff };
    }

    // v2 §9.2: twelve monthly columns + totals + open/closed status.
    async yearOverview(year) {
      const y = String(year);
      if (!/^\d{4}$/.test(y)) throw BeeStore.errors.err('VALIDATION', 'سنة غير صالحة');
      const months = [];
      const totals = { netSales: 0, cogs: 0, grossProfit: 0, expenses: 0, salary: 0, netProfit: 0, cashChange: 0 };
      let best = null, worst = null;
      for (let m = 1; m <= 12; m++) {
        const month = y + '-' + String(m).padStart(2, '0');
        const { from, to } = BeeStore.dates.monthRange(month);
        const pnl = await this.profitAndLoss(from, to);
        const rec = await this.profitCashReconciliation(month);
        const closed = await BeeStore.periods.isClosed(month);
        const row = {
          month, netSales: pnl.netSales, cogs: pnl.cogs, grossProfit: pnl.grossProfit,
          expenses: pnl.operatingExpenses, salary: pnl.salaryExpense,
          netProfit: pnl.netProfit, cashChange: rec.actualCashChange, closed,
        };
        months.push(row);
        for (const k of Object.keys(totals)) totals[k] += row[k] || 0;
        if (!best || row.netProfit > best.netProfit) best = row;
        if (!worst || row.netProfit < worst.netProfit) worst = row;
      }
      return { year: y, months, totals, best: best.month, worst: worst.month };
    }

    async dailyClosing(date) {
      const sales = await this.repo.listRange('sales', date, date, s => s.status !== 'void');
      const expenses = await this.repo.listRange('expenses', date, date, e => !e.voided);
      const refunds = await this.repo.listRange('salesReturns', date, date,
        r => r.refundMode === 'cash_refund');
      const salesByMethod = {};
      let totalSales = 0;
      let refundMinor = 0;
      for (const s of sales) {
        totalSales += s.totalMinor;
        for (const p of (s.payments || [])) {
          const add = (Number(p.amountMinor) || 0) - (Number(p.changeMinor) || 0);
          if (add <= 0) continue;
          salesByMethod[p.method] = (salesByMethod[p.method] || 0) + add;
        }
      }
      for (const r of refunds) refundMinor += r.refundMinor;
      if (refundMinor > 0) {
        salesByMethod['cash'] = Math.max(0, (salesByMethod['cash'] || 0) - refundMinor);
      }
      const totalExpenses = BeeStore.money.sum(expenses.map(e => e.amountMinor));
      const expectedCashMinor = (salesByMethod['cash'] || 0) - totalExpenses;
      return { date, salesByMethod, totalSales, totalExpenses, refundMinor, expectedCashMinor };
    }
  }

  /**
   * Pure M4 breakdown over already-loaded documents (shared by reports,
   * dashboard and the daily closing). Embedded invoice payments dated after
   * the invoice day count as collections on their own date.
   */
  ReportsService.breakdownFrom = function (sales, returns, payments, from, to) {
    const n = (v) => Math.round(Number(v) || 0);
    const inRange = (d) => (!from || d >= from) && (!to || d <= to);
    const out = {
      grossInvoicedMinor: 0, returnsMinor: 0, invoicedMinor: 0,
      collectedAtSaleMinor: 0, creditMinor: 0, newReceivablesMinor: 0,
      collectedReceivablesMinor: 0, advancesMinor: 0, receivedMinor: 0,
      writtenOffMinor: 0, invoiceCount: 0, creditInvoiceCount: 0,
    };
    for (const s of (sales || [])) {
      if (s.status === 'void') continue;
      const total = n(s.totalMinor);
      let atSale = 0;
      for (const p of (s.payments || [])) {
        const net = n(p.amountMinor) - n(p.changeMinor);
        const applied = p.appliedMinor != null ? n(p.appliedMinor) : Math.max(0, net);
        const day = p.date || s.date;
        if (day === s.date) {
          atSale += applied;
          // An overpayment kept as customer credit is money received too.
          if (s.overpaymentMode === 'customer_credit') out.advancesMinor += Math.max(0, net - applied);
        } else if (inRange(day)) {
          out.collectedReceivablesMinor += applied;
        }
      }
      if (!inRange(s.date)) continue;
      atSale = Math.min(atSale, total);
      out.invoiceCount++;
      out.grossInvoicedMinor += total;
      out.collectedAtSaleMinor += atSale;
      out.creditMinor += total - atSale;
      if (total - atSale > 0) out.creditInvoiceCount++;
    }
    for (const r of (returns || [])) {
      if (inRange(r.date)) out.returnsMinor += n(r.refundMinor);
    }
    for (const p of (payments || [])) {
      if (!inRange(p.date)) continue;
      if (p.method === 'write_off') { out.writtenOffMinor += n(p.amountMinor); continue; }
      const amount = n(p.amountMinor);
      const applied = p.appliedMinor != null ? Math.min(amount, n(p.appliedMinor)) : amount;
      out.collectedReceivablesMinor += applied;
      out.advancesMinor += amount - applied;
    }
    out.invoicedMinor = out.grossInvoicedMinor - out.returnsMinor;
    out.newReceivablesMinor = out.creditMinor;
    out.receivedMinor = out.collectedAtSaleMinor + out.collectedReceivablesMinor + out.advancesMinor;
    return out;
  };

  BeeStore.reports = new ReportsService(null);
  BeeStore.ReportsService = ReportsService;
  if (typeof module !== 'undefined') module.exports = ReportsService;
})(typeof window !== 'undefined' ? window : globalThis);
