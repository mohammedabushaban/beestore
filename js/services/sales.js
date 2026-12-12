(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  class SalesService {
    constructor(repo) {
      this.repo = repo;
    }

    /**
     * List sale invoices, optionally filtered by status/customer/date/search.
     * @param {object} [filters] {status?, customerId?, from?, to?, search?}
     * @returns {Promise<object[]>} sales sorted newest-first
     */
    async list(filters) {
      // L2 §5: month-scoped pages must not read years of invoices into memory.
      // listRange uses the IndexedDB date index for documents outside the
      // memory window; the memory repository filters the same way.
      filters = filters || {};
      const from = filters.from;
      const to = filters.to;
      let sales = (from || to)
        ? await this.repo.listRange('sales', from, to)
        : await this.repo.list('sales');
      // v4 R7: the customer column shows the customer's current name and
      // phone (a renamed customer is not frozen at the invoice-time name; a
      // sale stored without a name snapshot is no longer shown as walk-in).
      const customers = new Map((await this.repo.list('customers')).map(c => [c.id, c]));
      sales = sales.map(s => ({ ...s, customerDisplay: SalesService.customerDisplay(s, customers) }));
      if (filters.status) sales = sales.filter(s => s.status === filters.status);
      if (filters.customerId) sales = sales.filter(s => s.customerId === filters.customerId);
      if (filters.method) {
        const m = filters.method;
        sales = sales.filter(s => (m === 'credit')
          ? s.status !== 'void' && Number(s.dueMinor) > 0
          : (s.payments || []).some(p => p.method === m && Number(p.amountMinor) > 0));
      }
      if (filters.search) {
        const q = String(filters.search).trim().toLowerCase();
        sales = sales.filter(s => String(s.number || '').toLowerCase().includes(q) ||
          String(s.customerDisplay.name || '').toLowerCase().includes(q) ||
          String(s.customerName || '').toLowerCase().includes(q) ||
          String(s.customerDisplay.phone || '').includes(q) ||
          String(s.contactPhone || '').includes(q) ||
          (s.lines || []).some(l => String(l.productName || '').toLowerCase().includes(q) ||
            String(l.itemCode || '').toLowerCase().includes(q)));
      }
      // Newest first by business date, then time, then creation, then number.
      sales.sort((a, b) =>
        String(b.date || '').localeCompare(String(a.date || '')) ||
        String(b.time || '').localeCompare(String(a.time || '')) ||
        String(b.createdAt || '').localeCompare(String(a.createdAt || '')) ||
        String(b.number || '').localeCompare(String(a.number || '')));
      return sales;
    }

    /**
     * Get a sale invoice by id.
     * @param {string} id sale id
     * @returns {Promise<object|null>} the sale or null when missing
     */
    async get(id) {
      return this.repo.get('sales', id);
    }

    /**
     * Find a sale invoice by its human-readable number.
     * @param {string} number invoice number (e.g. INV-000123)
     * @returns {Promise<object|null>} the sale or null when not found
     */
    async getByNumber(number) {
      const results = await this.repo.query('sales', 'number', number);
      return results.length > 0 ? results[0] : null;
    }

    /**
     * Search posted sales for the returns dialog by number/customer/phone.
     * @param {string} query free-text search string
     * @returns {Promise<object[]>} matching sales sorted newest-first
     */
    async searchForReturn(query) {
      const q = String(query || '').trim().toLowerCase();
      if (!q) return [];
      let sales = await this.repo.list('sales');
      const customers = await this.repo.list('customers');
      const phoneMatchIds = new Set(
        customers.filter(c => (c.phone || '').toLowerCase().includes(q)).map(c => c.id)
      );
      sales = sales.filter(s =>
        (s.number || '').toLowerCase().includes(q) ||
        (s.customerName || '').toLowerCase().includes(q) ||
        (s.customerId && phoneMatchIds.has(s.customerId))
      );
      sales.sort((a, b) => (b.date + b.number).localeCompare(a.date + a.number));
      return sales;
    }

    /**
     * Post a sale invoice in one transaction: stock moves (avg cost), cash
     * ledger entries, customer debt, optional installments.
     * @param {object} data {date, lines[{variantId,qty,unitPriceMinor,...}], payments[], customerId?, discount?, installmentPlan?, clientKey?}
     * @returns {Promise<object>} the sale (with `duplicate:true` when a
     *   repeated clientKey echoes an already-posted invoice)
     * @throws {BeeError} VALIDATION | PERIOD_CLOSED | NOT_FOUND | INSUFFICIENT_STOCK | CUSTOMER_REQUIRED
     */
    async create(data) {
      return this.repo.transaction(async (tx) => {
        const saleDate = data.date || BeeStore.dates.today();
        await BeeStore.periods.assertOpen(tx, saleDate);
        await BeeStore.periods.assertDayOpen(tx, saleDate);
        // A payment row may be dated differently from its invoice.
        for (const p of (data.payments || [])) {
          if (p.date && p.date !== saleDate) await BeeStore.periods.assertDayOpen(tx, p.date);
        }
        // v2 §12.1.3 double-submit: a clientKey identifies one user intent.
        // A repeated create with the same key returns the original invoice
        // instead of posting twice (checked inside the same transaction).
        if (data.clientKey) {
          // Indexed lookup instead of scanning every invoice: saving must stay
          // under the L2 100 ms budget even with 50k historical invoices.
          const dup = (await tx.query('sales', 'clientKey', data.clientKey))
            .filter(s => s.status !== 'void');
          if (dup.length > 0) return { ...dup[0], duplicate: true };
        }
        const settings = await tx.get('meta', 'settings') || {};
        const number = (settings.invoicePrefix || 'INV') + '-' + String(await tx.nextCounter('invoice')).padStart(6, '0');

        if (!Array.isArray(data.lines) || data.lines.length === 0) {
          throw BeeStore.errors.err('VALIDATION', 'الفاتورة يجب أن تحتوي على صنف واحد على الأقل');
        }
        const lines = [];
        for (const line of data.lines) {
          const variant = await tx.get('variants', line.variantId);
          if (!variant) throw BeeStore.errors.err('NOT_FOUND', 'الصنف غير موجود: ' + line.variantId);
          const product = await tx.get('products', variant.productId);
          const qty = Number(BeeStore.money.normalizeDigits(line.qty));
          if (!Number.isInteger(qty) || qty <= 0) {
            throw BeeStore.errors.err('VALIDATION', 'الكمية يجب أن تكون عدداً صحيحاً أكبر من صفر');
          }
          if (!settings.allowNegativeStock && variant.quantity < qty) {
            throw BeeStore.errors.err('INSUFFICIENT_STOCK', 'الكمية المتوفرة من "' + (product ? product.name : '') + ' - ' + variant.size + ' - ' + variant.color + '" غير كافية. المتوفر: ' + variant.quantity);
          }
          const unitPriceMinor = BeeStore.money.roundMinor(line.unitPriceMinor);
          if (unitPriceMinor < 0) {
            throw BeeStore.errors.err('VALIDATION', 'سعر الصنف لا يمكن أن يكون سالباً');
          }
          const lineDiscountMinor = BeeStore.money.roundMinor(line.lineDiscountMinor || 0);
          const grossMinor = BeeStore.money.mul(unitPriceMinor, qty);
          if (lineDiscountMinor < 0 || lineDiscountMinor > grossMinor) {
            throw BeeStore.errors.err('VALIDATION', 'خصم البند لا يمكن أن يتجاوز قيمته');
          }
          const lineTotalMinor = grossMinor - lineDiscountMinor;
          // v4 R2.1: keep the list price as a snapshot so price differences
          // stay explainable even after the catalog price changes. Revenue
          // always uses the actual unit price above.
          const listPriceMinor = BeeStore.money.roundMinor(
            line.listPriceMinor != null ? line.listPriceMinor : variant.priceMinor);
          lines.push({
            variantId: variant.id,
            productName: product ? product.name : '',
            itemCode: variant.itemCode || '',
            size: variant.size,
            color: variant.color,
            barcode: variant.barcode,
            qty,
            listPriceMinor,
            unitPriceMinor,
            priceDiffMinor: BeeStore.money.mul(unitPriceMinor - listPriceMinor, qty),
            unitCostMinor: variant.costMinor,
            lineDiscountMinor,
            lineTotalMinor,
            returnedQty: 0,
            returnedCostMinor: 0,
            returnedDiscountMinor: 0,
            cogsMinor: 0,
            costEstimated: false,
            costFlag: null,
          });
        }

        const subtotalMinor = BeeStore.money.sum(lines.map(l => l.lineTotalMinor));
        let discountMinor = 0;
        if (data.discount) {
          if (data.discount.type === 'percent') {
            discountMinor = Math.round(subtotalMinor * data.discount.value / 100);
          } else {
            discountMinor = BeeStore.money.fromMajor(data.discount.value);
          }
          if (!isFinite(discountMinor) || discountMinor < 0) {
            throw BeeStore.errors.err('VALIDATION', 'قيمة الخصم غير صالحة');
          }
          if (discountMinor > subtotalMinor) discountMinor = subtotalMinor;
        }

        // No sales tax: the invoice total is the lines net of discounts.
        // taxMinor stays on the record (always 0) for schema compatibility
        // with historical taxed invoices.
        const taxMinor = 0;
        const totalMinor = subtotalMinor - discountMinor;

        if (totalMinor <= 0) {
          throw BeeStore.errors.err('INVALID', 'لا يمكن حفظ فاتورة بمبلغ صفر - تأكد من سعر الصُنف أو قيمة الخصم');
        }

        const payments = [];
        const payerName = (data.payerName || '').trim();
        const contactPhone = (data.contactPhone || '').trim();
        if (data.payments) {
          for (const p of data.payments) {
            const amt = BeeStore.money.roundMinor(p.amountMinor);
            if (!isFinite(amt) || amt < 0) {
              throw BeeStore.errors.err('VALIDATION', 'مبلغ الدفعة غير صالح');
            }
            const accountId = p.accountId || BeeStore.settings.resolvePaymentAccount(settings, p.method);
            const entry = {
              method: p.method,
              methodKind: BeeStore.settings.methodKind(settings, p.method),
              accountId: accountId,
              amountMinor: amt,
              appliedMinor: 0,
              changeMinor: 0,
              date: p.date || data.date || BeeStore.dates.today(),
            };
            if (payerName) entry.payerName = payerName;
            if (contactPhone) entry.payerPhone = contactPhone;
            payments.push(entry);
          }
        }

        // v4 R2.2: never cap or drop money received above the invoice total.
        // The excess is explicitly allocated to change, customer credit or
        // other income. `amountMinor` stays the physical receipt; the portion
        // that clears the invoice is `appliedMinor`.
        let remaining = totalMinor;
        for (const payment of payments) {
          payment.appliedMinor = Math.max(0, Math.min(payment.amountMinor, remaining));
          remaining -= payment.appliedMinor;
        }
        const tenderedMinor = payments.reduce((sum, p) => sum + p.amountMinor, 0);
        const overpaymentMinor = Math.max(0, tenderedMinor - totalMinor);
        const paidMinor = Math.min(tenderedMinor, totalMinor);
        const dueMinor = Math.max(0, totalMinor - tenderedMinor);
        const allowedModes = ['change', 'customer_credit', 'other_income'];
        let overpaymentMode = overpaymentMinor > 0
          ? (data.overpaymentMode || 'change') : null;
        if (overpaymentMode && allowedModes.indexOf(overpaymentMode) < 0) {
          throw BeeStore.errors.err('VALIDATION', 'طريقة معالجة المبلغ الزائد غير صالحة');
        }
        if (overpaymentMode === 'customer_credit' && !data.customerId) {
          throw BeeStore.errors.err('CUSTOMER_REQUIRED', 'تحويل المبلغ الزائد إلى رصيد يتطلب اختيار زبون');
        }
        if (overpaymentMode === 'other_income' && data.createdByProfile === 'cashier') {
          throw BeeStore.errors.err('PERMISSION', 'تسجيل المبلغ الزائد كإيراد آخر يتطلب صلاحية المالك');
        }
        let changeGivenMinor = 0;
        if (overpaymentMode === 'change' && overpaymentMinor > 0) {
          // Change leaves the cash drawer, never a card/bank/wallet channel:
          // a card is charged the exact amount the customer authorised. The
          // change is taken from cash receipts (last first) and may not exceed
          // what was tendered in cash, otherwise the drawer, the clearing
          // account and the daily closing would all disagree with reality.
          changeGivenMinor = overpaymentMinor;
          const cashIndexes = [];
          for (let i = payments.length - 1; i >= 0; i--) {
            if (payments[i].amountMinor > 0 && (payments[i].methodKind || 'cash') === 'cash') {
              cashIndexes.push(i);
            }
          }
          const cashTendered = cashIndexes.reduce((sum, i) => sum + payments[i].amountMinor, 0);
          if (cashTendered < changeGivenMinor) {
            throw BeeStore.errors.err('VALIDATION',
              'لا يمكن إعادة باقٍ أكبر من المبلغ المدفوع نقداً — قلّل مبلغ البطاقة/التحويل أو اختر رصيداً للزبون');
          }
          let left = changeGivenMinor;
          for (const i of cashIndexes) {
            if (left <= 0) break;
            const take = Math.min(left, payments[i].amountMinor);
            payments[i].changeMinor = take;
            left -= take;
          }
          // Re-apply the invoice so that cash receipts net of change and the
          // other channels together clear exactly the invoice total.
          let toApply = totalMinor;
          for (const payment of payments) {
            const net = payment.amountMinor - payment.changeMinor;
            payment.appliedMinor = Math.max(0, Math.min(net, toApply));
            toApply -= payment.appliedMinor;
          }
        }

        let status = 'paid';
        if (dueMinor > 0) status = paidMinor > 0 ? 'partial' : 'unpaid';

        if ((status === 'unpaid' || status === 'partial') && !data.customerId) {
          throw BeeStore.errors.err('CUSTOMER_REQUIRED', 'البيع الآجل أو الجزئي يتطلب اختيار زبون');
        }

        const customerRecord = data.customerId ? await tx.get('customers', data.customerId) : null;
        if (data.customerId && !customerRecord) {
          throw BeeStore.errors.err('NOT_FOUND', 'الزبون غير موجود');
        }
        const sale = {
          id: BeeStore.ids.randomId('sal'),
          number,
          clientKey: data.clientKey || null,
          date: data.date || BeeStore.dates.today(),
          time: data.time || BeeStore.dates.nowTime(),
          customerId: data.customerId || null,
          // Snapshot the customer's name even when the caller did not pass it.
          customerName: data.customerId
            ? (data.customerName || (customerRecord && customerRecord.name) || null)
            : null,
          contactPhone: (data.contactPhone || '').trim() || null,
          payerName: (data.payerName || '').trim() || null,
          soldByEmployeeId: data.soldByEmployeeId || null,
          lines,
          subtotalMinor,
          discount: data.discount || null,
          discountMinor,
          taxMinor,
          totalMinor,
          payments,
          paidMinor,
          dueMinor,
          overpaymentMinor,
          overpaymentMode,
          changeGivenMinor,
          status,
          returnStatus: 'none',
          installmentPlan: null,
          notes: data.notes || '',
          // v3-Lite §7: the cashier's own day summary filters on this field.
          createdByProfile: data.createdByProfile || null,
          cogsMinor: 0,
          costEstimated: false,
          costFlag: null,
          journalEntryIds: [],
          createdAt: BeeStore.dates.now(),
          updatedAt: BeeStore.dates.now(),
        };

        if (data.installmentPlan && data.customerId) {
          sale.installmentPlan = this._buildInstallmentPlan(data.installmentPlan, totalMinor, paidMinor, data.date || BeeStore.dates.today());
        }

        tx.put('sales', sale);

        let totalCogsMinor = 0;
        let costEstimated = false;
        const saleMovements = [];
        for (const line of lines) {
          const variant = await tx.get('variants', line.variantId);
          // v5 §3.2: exact tracked-value issue; the last unit takes the
          // remaining value and the line stores its own exact COGS.
          const change = BeeStore.stock.issue(variant, line.qty);
          line.cogsMinor = change.cogsMinor;
          line.costEstimated = change.estimated;
          line.costFlag = change.estimated ? 'COST_ESTIMATED' : null;
          totalCogsMinor += change.cogsMinor;
          if (change.estimated) costEstimated = true;
          tx.put('variants', variant);
          const movement = {
            id: BeeStore.ids.randomId('stm'),
            variantId: line.variantId,
            date: sale.date,
            time: sale.time,
            type: 'sale',
            qtyChange: -line.qty,
            unitCostMinor: line.qty > 0
              ? Math.round(Math.abs(change.cogsMinor) / line.qty)
              : line.unitCostMinor,
            valueChangeMinor: change.valueChangeMinor,
            valueAfterMinor: change.valueAfterMinor,
            avgCostAfterMinor: change.avgCostAfterMinor,
            estimated: !!change.estimated,
            costFlag: change.estimated ? 'COST_ESTIMATED' : null,
            refType: 'sale',
            refId: sale.id,
            note: 'فاتورة ' + sale.number,
            balanceAfter: variant.quantity,
            journalEntryIds: [],
            createdAt: BeeStore.dates.now(),
          };
          tx.put('stockMovements', movement);
          saleMovements.push(movement);
        }
        sale.cogsMinor = totalCogsMinor;
        sale.costEstimated = costEstimated;
        sale.costFlag = costEstimated ? 'COST_ESTIMATED' : null;
        if (BeeStore.posting) {
          const entry = await BeeStore.posting.saleCost(tx, sale, totalCogsMinor);
          if (entry) {
            BeeStore.posting.linkAll([sale].concat(saleMovements), entry);
            for (const movement of saleMovements) tx.put('stockMovements', movement);
          }
          // v5 §4 row 1: revenue/AR first, then each embedded receipt on its
          // own date (cash-bank-clearing / AR, excess to customer credit).
          const revenue = await BeeStore.posting.saleRevenue(tx, sale);
          if (revenue) BeeStore.posting.link(sale, revenue);
          const receipts = await BeeStore.posting.salePayments(tx, sale);
          BeeStore.posting.linkAll([sale], receipts);
        }
        tx.put('sales', sale);

        if (data.customerId) {
          const customer = await tx.get('customers', data.customerId);
          if (customer) {
            customer.updatedAt = BeeStore.dates.now();
            tx.put('customers', customer);
          }
        }

        return sale;
      });
    }

    _buildInstallmentPlan(plan, totalMinor, paidMinor, date) {
      const downPaymentMinor = paidMinor;
      const remaining = totalMinor - downPaymentMinor;
      const count = plan.count;
      const frequency = plan.frequency || 'monthly';
      const firstDueDate = plan.firstDueDate || BeeStore.dates.addMonths(date, 1);
      const schedule = [];
      const baseAmount = Math.floor(remaining / count);
      let allocated = 0;
      for (let i = 0; i < count; i++) {
        let dueDate;
        if (frequency === 'weekly') dueDate = BeeStore.dates.addDays(firstDueDate, i * 7);
        else if (frequency === 'biweekly') dueDate = BeeStore.dates.addDays(firstDueDate, i * 14);
        else dueDate = BeeStore.dates.addMonths(firstDueDate, i);
        const amountMinor = i === count - 1 ? remaining - allocated : baseAmount;
        allocated += amountMinor;
        schedule.push({
          n: i + 1,
          dueDate,
          amountMinor,
          paidMinor: 0,
          status: 'pending',
        });
      }
      return { downPaymentMinor, count, frequency, firstDueDate, schedule };
    }

    /**
     * Void a sale: restores stock and marks the invoice void.
     * @param {string} id sale id
     * @param {string} [reason] audit reason recorded in the audit log
     * @returns {Promise<object>} the voided sale
     * @throws {BeeError} NOT_FOUND | ALREADY_VOID | HAS_RETURNS | PERIOD_CLOSED
     */
    async void(id, reason) {
      const sale = await this.repo.transaction(async (tx) => {
        const s = await tx.get('sales', id);
        if (!s) throw BeeStore.errors.err('NOT_FOUND', 'الفاتورة غير موجودة');
        if (s.status === 'void') throw BeeStore.errors.err('ALREADY_VOID', 'الفاتورة ملغاة مسبقاً');
        if (s.returnStatus !== 'none') {
          throw BeeStore.errors.err('HAS_RETURNS', 'لا يمكن إلغاء فاتورة لها مرتجعات. قم بإلغاء المرتجعات أولاً');
        }
        // Voiding a closed-month/day invoice is forbidden — use a return dated today.
        await BeeStore.periods.assertOpen(tx, s.date);
        await BeeStore.periods.assertOpen(tx, BeeStore.dates.today());
        await BeeStore.periods.assertDayOpen(tx, s.date);

        const voidMovements = [];
        for (const line of s.lines) {
          const variant = await tx.get('variants', line.variantId);
          // Restore the exact value that left inventory when the sale posted,
          // not today's average (v5 §3.2, §4 row 21).
          const restoreValue = line.cogsMinor != null
            ? Math.round(Number(line.cogsMinor) || 0)
            : BeeStore.money.mul(line.unitCostMinor, line.qty);
          let change = {
            valueChangeMinor: restoreValue,
            valueAfterMinor: variant ? BeeStore.stock.ensureValue(variant) + restoreValue : 0,
            avgCostAfterMinor: variant ? variant.costMinor : line.unitCostMinor,
          };
          if (variant) {
            change = BeeStore.stock.restore(variant, line.qty, restoreValue);
            tx.put('variants', variant);
          }
          const movement = {
            id: BeeStore.ids.randomId('stm'),
            variantId: line.variantId,
            date: s.date,
            time: s.time,
            type: 'void_sale',
            qtyChange: line.qty,
            unitCostMinor: line.qty > 0
              ? Math.round(restoreValue / line.qty)
              : line.unitCostMinor,
            valueChangeMinor: change.valueChangeMinor,
            valueAfterMinor: change.valueAfterMinor,
            avgCostAfterMinor: change.avgCostAfterMinor,
            refType: 'void_sale',
            refId: s.id,
            note: 'إلغاء فاتورة ' + s.number,
            balanceAfter: variant ? variant.quantity : 0,
            journalEntryIds: [],
            createdAt: BeeStore.dates.now(),
          };
          tx.put('stockMovements', movement);
          voidMovements.push(movement);
        }

        for (const p of s.payments) {
          tx.put('stockMovements', {
            id: BeeStore.ids.randomId('stm'),
            variantId: null,
            date: s.date,
            time: s.time,
            type: 'void_sale',
            qtyChange: 0,
            unitCostMinor: 0,
            valueChangeMinor: 0,
            valueAfterMinor: 0,
            avgCostAfterMinor: 0,
            refType: 'void_sale_payment',
            refId: s.id,
            note: 'عكس دفع فاتورة ' + s.number,
            balanceAfter: 0,
            journalEntryIds: [],
            createdAt: BeeStore.dates.now(),
          });
        }

        if (BeeStore.posting) {
          const reversals = await BeeStore.posting.reverseDocument(
            tx, 'SALE', s.id,
            { description: 'إلغاء فاتورة ' + s.number, reason: reason || '' },
            { allowClosedDay: true });
          // Credit applied to this invoice goes back to the customer's 2030.
          const creditReversals = await BeeStore.journal.reverseActiveSourceTx(
            tx, 'CREDIT_APPLICATION', s.id,
            { description: 'إلغاء تطبيق رصيد على فاتورة ملغاة ' + s.number },
            { allowClosedDay: true });
          if (creditReversals.length > 0) BeeStore.posting.linkAll([s], creditReversals);
          if (reversals.length > 0) {
            BeeStore.posting.linkAll([s].concat(voidMovements), reversals);
            // Re-persist after linking: IndexedDB structured-clones at put
            // time, so a later mutation of the staged object is not saved.
            for (const movement of voidMovements) tx.put('stockMovements', movement);
          }
        }

        s.status = 'void';
        s.updatedAt = BeeStore.dates.now();
        tx.put('sales', s);
        return s;
      });
      if (BeeStore.audit) {
        BeeStore.audit.record('void', 'sale', sale.id, 'إلغاء فاتورة ' + sale.number + (reason ? ' - ' + reason : ''));
      }
      return sale;
    }

    /**
     * Build print payload for a sale: settings, customer, merged payments,
     * and the sale's returns.
     * @param {string} id sale id
     * @returns {Promise<object|null>} {sale, settings, customer, payments, returns} or null
     */
    async printData(id) {
      const sale = await this.repo.get('sales', id);
      if (!sale) return null;
      const settings = await this.repo.get('meta', 'settings') || {};
      const customer = sale.customerId ? await this.repo.get('customers', sale.customerId) : null;
      const collections = await this.repo.list('customerPayments', p => p.saleId === id);
      const payments = [];
      for (const p of (sale.payments || [])) {
        payments.push({
          date: p.date || sale.date,
          method: p.method,
          amountMinor: p.amountMinor,
          payerName: p.payerName || '',
          payerPhone: p.payerPhone || '',
        });
      }
      for (const p of collections) {
        payments.push({
          date: p.date || sale.date,
          method: p.method,
          amountMinor: p.amountMinor,
          payerName: p.payerName || '',
          payerPhone: p.payerPhone || '',
        });
      }
      payments.sort((a, b) => String(a.date).localeCompare(String(b.date)));
      const returns = await this.repo.list('salesReturns', r => r.saleId === id);
      returns.sort((a, b) => String(a.date).localeCompare(String(b.date)));
      // An exchange is a separate sale linked from the return. The original
      // invoice stays immutable, so expose the exchange invoices here for the
      // view/print screens to show why a replacement is not an extra line.
      const exchanges = [];
      for (const ret of returns) {
        if (!ret.exchangeSaleId) continue;
        const exchangeSale = await this.repo.get('sales', ret.exchangeSaleId);
        if (exchangeSale) {
          exchanges.push({
            returnId: ret.id,
            returnNumber: ret.number,
            sale: exchangeSale,
          });
        }
      }
      return { sale, settings, customer, payments, returns, exchanges };
    }
  }

  /**
   * v4 R7: who the invoice belongs to, for lists and print.
   * @param {object} sale stored sale
   * @param {Map<string,object>} customers id → customer
   * @returns {{kind:string,name:string,phone:string}} kind = registered | walk_in | deleted
   */
  SalesService.customerDisplay = function (sale, customers) {
    if (!sale || !sale.customerId) {
      return { kind: 'walk_in', name: 'زبون عام', phone: (sale && sale.contactPhone) || '' };
    }
    const c = customers && customers.get(sale.customerId);
    if (c) {
      return {
        kind: c.active === false ? 'inactive' : 'registered',
        name: c.name || sale.customerName || 'زبون',
        phone: c.phone || sale.contactPhone || '',
      };
    }
    return { kind: 'deleted', name: (sale.customerName || 'زبون') + ' (محذوف)', phone: sale.contactPhone || '' };
  };

  BeeStore.sales = new SalesService(null);
  BeeStore.SalesService = SalesService;
  if (typeof module !== 'undefined') module.exports = SalesService;
})(typeof window !== 'undefined' ? window : globalThis);
