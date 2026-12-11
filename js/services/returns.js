(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  class ReturnsService {
    constructor(repo) {
      this.repo = repo;
    }

    /**
     * List sale returns enriched with sale number and customer name.
     * @param {object} [filters] {from?, to?}
     * @returns {Promise<object[]>} returns sorted newest-first
     */
    async list(filters) {
      const from = filters && filters.from;
      const to = filters && filters.to;
      const returns = (from || to)
        ? await this.repo.listRange('salesReturns', from, to)
        : await this.repo.list('salesReturns');
      // Only the small set of referenced sales is fetched (lazily for months
      // older than the memory window) instead of loading every invoice.
      const saleMap = new Map();
      for (const r of returns) {
        let sale = null;
        if (r.saleId) {
          if (!saleMap.has(r.saleId)) {
            saleMap.set(r.saleId, await this.repo.get('sales', r.saleId));
          }
          sale = saleMap.get(r.saleId) || null;
        }
        r.saleNumber = sale ? sale.number : '';
        r.customerName = sale ? (sale.customerName || '') : (r.customerName || '');
      }
      returns.sort(BeeStore.dates.compareDocsDesc);
      return returns;
    }

    /**
     * Get a sale return by id.
     * @param {string} id return id
     * @returns {Promise<object|null>} the return or null when missing
     */
    async get(id) {
      return this.repo.get('salesReturns', id);
    }

    /**
     * Post a sale return: restocks, updates returnedQty, refunds or exchanges.
     * @param {object} data {saleId, date?, lines[{saleLineIndex,qty}], refundMode?, exchangeLines?}
     * @returns {Promise<object>} the created return
     * @throws {BeeError} NOT_FOUND | SALE_VOID | INVALID_LINE | EXCEEDS_SOLD | INSUFFICIENT_STOCK | PERIOD_CLOSED
     */
    /**
     * Refund quote for one linked sale line (v5 §3.1): the line discount is
     * allocated across returned units with the remainder taken by the final
     * return, so the refunded discounts always sum exactly to the line
     * discount. Shared with the cashier preview so both paths agree.
     * @param {object} saleLine stored sale line
     * @param {number} qty quantity being returned
     * @param {object} [sale] the invoice, to share its invoice discount and tax
     * @param {number} [index] the line's index in sale.lines
     * @returns {object} {discountMinor,invoiceDiscountMinor,taxMinor,refundMinor,already*}
     */
    quoteRefund(saleLine, qty, sale, index) {
      const qtySold = Number(saleLine.qty) || 0;
      const requested = Math.floor(Number(qty) || 0);
      const empty = {
        discountMinor: 0, invoiceDiscountMinor: 0, taxMinor: 0, refundMinor: 0,
        alreadyDiscountMinor: 0, alreadyInvoiceDiscountMinor: 0, alreadyTaxMinor: 0,
      };
      if (qtySold <= 0 || requested <= 0) return empty;
      const returnedQty = Number(saleLine.returnedQty) || 0;
      const remainingQty = Math.max(0, qtySold - returnedQty);
      // Splits one line-level amount across returned units; the final return
      // takes the remainder so the refunded parts sum exactly to the total.
      const share = (total, trackedValue) => {
        const lineTotal = Math.max(0, Math.round(Number(total) || 0));
        const tracked = Number(trackedValue);
        const already = Math.min(lineTotal, Math.max(0,
          Number.isFinite(tracked) && trackedValue != null
            ? tracked
            : Math.round(lineTotal * returnedQty / qtySold)));
        const remaining = lineTotal - already;
        const now = requested >= remainingQty
          ? remaining
          : Math.round(remaining * requested / remainingQty);
        return { already, now };
      };
      const lineDisc = share(saleLine.lineDiscountMinor, saleLine.returnedDiscountMinor);
      // v5 §3.1: the invoice-level discount and the tax belong to every line
      // in proportion to its value, so a return gives back the price the
      // customer actually paid for those units — never the pre-discount price.
      const shares = sale && index != null ? this.invoiceShares(sale)[Number(index)] : null;
      const invDisc = share(shares ? shares.invoiceDiscountMinor : 0,
        saleLine.returnedInvoiceDiscountMinor);
      const tax = share(shares ? shares.taxMinor : 0, saleLine.returnedTaxMinor);
      const netMinor = BeeStore.money.mul(saleLine.unitPriceMinor, requested) -
        lineDisc.now - invDisc.now;
      // Tax is no longer supported, but historical taxed invoices charged it
      // on top of the price: their returns give back that tax as well.
      const refundMinor = netMinor + tax.now;
      return {
        discountMinor: lineDisc.now,
        invoiceDiscountMinor: invDisc.now,
        taxMinor: tax.now,
        refundMinor,
        alreadyDiscountMinor: lineDisc.already,
        alreadyInvoiceDiscountMinor: invDisc.already,
        alreadyTaxMinor: tax.already,
      };
    }

    /**
     * Per-line share of the invoice-level discount and of the tax, allocated
     * with the largest-remainder method so the shares sum exactly to the
     * invoice amounts. Tax is allocated on each line's value after discount.
     * @param {object} sale stored sale
     * @returns {Array<{invoiceDiscountMinor:number,taxMinor:number}>}
     */
    invoiceShares(sale) {
      const lines = (sale && sale.lines) || [];
      const values = lines.map(l => Math.max(0, Math.round(Number(l.lineTotalMinor) || 0)));
      const discount = Math.max(0, Math.round(Number(sale && sale.discountMinor) || 0));
      const taxTotal = Math.max(0, Math.round(Number(sale && sale.taxMinor) || 0));
      const discounts = discount > 0 ? BeeStore.money.allocate(discount, values) : values.map(() => 0);
      const taxable = values.map((v, i) => Math.max(0, v - discounts[i]));
      const taxes = taxTotal > 0 ? BeeStore.money.allocate(taxTotal, taxable) : values.map(() => 0);
      return values.map((_, i) => ({ invoiceDiscountMinor: discounts[i], taxMinor: taxes[i] }));
    }

    async create(data) {
      const ret = await this.repo.transaction(async (tx) => {
        const returnDate = data.date || BeeStore.dates.today();
        await BeeStore.periods.assertOpen(tx, returnDate);
        await BeeStore.periods.assertDayOpen(tx, returnDate);

        // v4 R9: the invoice is optional. A line is linked when it carries a
        // saleLineIndex; otherwise it is an item-only return.
        let sale = null;
        if (data.saleId) {
          sale = await tx.get('sales', data.saleId);
          if (!sale) throw BeeStore.errors.err('NOT_FOUND', 'الفاتورة غير موجودة');
          if (sale.status === 'void') {
            throw BeeStore.errors.err('SALE_VOID', 'لا يمكن إرجاع فاتورة ملغاة');
          }
        }
        if (!Array.isArray(data.lines) || data.lines.length === 0) {
          throw BeeStore.errors.err('INVALID', 'أضف بنداً واحداً على الأقل للمرتجع');
        }
        const profile = data.createdByProfile || 'owner';
        const unlinkedCount = data.lines.filter(line =>
          !sale || line.saleLineIndex === undefined || line.saleLineIndex === null ||
          line.saleLineIndex === '').length;
        if (!sale && data.refundMode === 'exchange') {
          throw BeeStore.errors.err('INVALID', 'الاستبدال يتطلب ربط المرتجع بفاتورة');
        }

        const settings = await tx.get('meta', 'settings') || {};
        const number = (settings.returnPrefix || 'RET') + '-' + String(await tx.nextCounter('return')).padStart(6, '0');
        const refundMode = data.refundMode || 'cash_refund';
        let refundPaymentMethod = null;
        let refundMethodKind = null;
        let refundAccountId = null;
        if (refundMode === 'cash_refund') {
          const requestedMethod = data.refundPaymentMethod || null;
          const byAccount = !requestedMethod && data.refundMethod
            ? BeeStore.settings.methodForAccount(settings, data.refundMethod)
            : null;
          refundPaymentMethod = requestedMethod || (byAccount && byAccount.id) || 'cash';
          const definition = BeeStore.settings.paymentMethod(settings, refundPaymentMethod);
          if (!definition || definition.kind === 'customer_credit') {
            throw BeeStore.errors.err('VALIDATION', 'طريقة الاسترداد غير صالحة');
          }
          refundMethodKind = definition.kind;
          refundAccountId = (!requestedMethod && data.refundMethod) ||
            definition.accountId ||
            BeeStore.settings.resolvePaymentAccount(settings, 'cash');
        }

        const lines = [];
        let refundMinor = 0;
        let taxRefundMinor = 0;
        let unlinkedRefundMinor = 0;
        let priceOverride = false;
        const seenLines = new Set();
        for (const line of data.lines) {
          const linked = sale && line.saleLineIndex !== undefined &&
            line.saleLineIndex !== null && line.saleLineIndex !== '';
          if (linked) {
            const index = Number(line.saleLineIndex);
            const saleLine = sale.lines[index];
            if (!saleLine) throw BeeStore.errors.err('INVALID_LINE', 'بند غير صالح');
            if (seenLines.has(index)) {
              throw BeeStore.errors.err('INVALID_LINE', 'لا يمكن تكرار بند الفاتورة في المرتجع نفسه');
            }
            seenLines.add(index);
            const qty = Math.floor(Number(line.qty) || 0);
            if (qty <= 0) throw BeeStore.errors.err('INVALID', 'كمية المرتجع يجب أن تكون أكبر من صفر');
            const alreadyReturned = saleLine.returnedQty || 0;
            const maxReturn = saleLine.qty - alreadyReturned;
            if (qty > maxReturn) {
              throw BeeStore.errors.err('EXCEEDS_SOLD', 'كمية المرتجع تتجاوز الكمية المباعة المتبقية');
            }
            const unitPriceMinor = saleLine.unitPriceMinor;
            const quote = this.quoteRefund(saleLine, qty, sale, index);
            const lineRefund = quote.refundMinor;
            refundMinor += lineRefund;
            taxRefundMinor += quote.taxMinor;
            saleLine.returnedDiscountMinor =
              quote.alreadyDiscountMinor + quote.discountMinor;
            saleLine.returnedInvoiceDiscountMinor =
              quote.alreadyInvoiceDiscountMinor + quote.invoiceDiscountMinor;
            saleLine.returnedTaxMinor = quote.alreadyTaxMinor + quote.taxMinor;
            // v5 §3.2: a returned unit comes back at the exact cost that was
            // charged to COGS when it sold. Track the already-returned cost so
            // the final return takes the remaining value exactly.
            const soldCost = saleLine.cogsMinor != null
              ? Math.round(Number(saleLine.cogsMinor) || 0)
              : BeeStore.money.mul(saleLine.unitCostMinor, saleLine.qty);
            const alreadyQty = Number(saleLine.returnedQty) || 0;
            const alreadyCost = Number(saleLine.returnedCostMinor) || 0;
            const remainingQty = saleLine.qty - alreadyQty;
            let returnedCostMinor;
            if (qty === remainingQty) {
              returnedCostMinor = soldCost - alreadyCost;
            } else if (alreadyQty === 0) {
              returnedCostMinor = Math.round(soldCost * qty / saleLine.qty);
            } else {
              returnedCostMinor = Math.round(
                (soldCost - alreadyCost) * qty / remainingQty);
            }
            saleLine.returnedCostMinor = alreadyCost + returnedCostMinor;
            lines.push({
              saleLineIndex: index,
              reference: sale.id,
              variantId: saleLine.variantId,
              itemCode: saleLine.itemCode || '',
              productName: saleLine.productName,
              size: saleLine.size,
              color: saleLine.color,
              qty,
              unitPriceMinor,
              listPriceMinor: saleLine.listPriceMinor != null
                ? saleLine.listPriceMinor : saleLine.unitPriceMinor,
              unitCostMinor: saleLine.unitCostMinor,
              restock: line.restock !== false,
              lineRefundMinor: lineRefund,
              invoiceDiscountMinor: quote.invoiceDiscountMinor,
              taxMinor: quote.taxMinor,
              returnedCostMinor,
              restockCostMinor: line.restock !== false ? returnedCostMinor : 0,
              valueChangeMinor: 0,
            });
            continue;
          }

          // Item-only line: no invoice reference. The refund price defaults
          // to the current list price and is capped for the cashier; COGS is
          // reversed at the current weighted-average cost.
          const variant = await tx.get('variants', line.variantId);
          if (!variant) throw BeeStore.errors.err('NOT_FOUND', 'الصنف غير موجود: ' + line.variantId);
          const product = await tx.get('products', variant.productId);
          const qty = Math.floor(Number(line.qty) || 0);
          if (qty <= 0) {
            throw BeeStore.errors.err('INVALID', 'كمية المرتجع يجب أن تكون أكبر من صفر');
          }
          const listPriceMinor = BeeStore.money.roundMinor(variant.priceMinor);
          const unitPriceMinor = line.unitPriceMinor != null
            ? BeeStore.money.roundMinor(line.unitPriceMinor) : listPriceMinor;
          if (unitPriceMinor < 0) {
            throw BeeStore.errors.err('INVALID', 'سعر الاسترداد لا يمكن أن يكون سالباً');
          }
          if (unitPriceMinor > listPriceMinor && profile === 'cashier') {
            throw BeeStore.errors.err('PERMISSION',
              'سعر الاسترداد يتجاوز سعر القائمة. اطلب من المالك تنفيذ المرتجع.');
          }
          if (unitPriceMinor > listPriceMinor) priceOverride = true;
          const avgCostMinor = BeeStore.stock && BeeStore.stock.averageCost
            ? BeeStore.stock.averageCost(variant.quantity, variant.valueMinor, variant.costMinor)
            : (Number(variant.costMinor) || 0);
          const lineRefund = BeeStore.money.mul(unitPriceMinor, qty);
          const restockCost = line.restock !== false
            ? BeeStore.money.mul(avgCostMinor, qty) : 0;
          refundMinor += lineRefund;
          unlinkedRefundMinor += lineRefund;
          lines.push({
            saleLineIndex: null,
            reference: null,
            variantId: variant.id,
            itemCode: variant.itemCode || variant.sku || '',
            productName: product ? product.name : '',
            size: variant.size,
            color: variant.color,
            qty,
            unitPriceMinor,
            listPriceMinor,
            unitCostMinor: avgCostMinor,
            restock: line.restock !== false,
            lineRefundMinor: lineRefund,
            returnedCostMinor: restockCost,
            restockCostMinor: restockCost,
            valueChangeMinor: 0,
          });
        }

        // v4 R9.2: cashier unlinked-return limit (default 0 = not allowed).
        if (unlinkedCount > 0 && profile === 'cashier') {
          const limit = Math.max(0, Number(settings.cashierUnlinkedReturnLimitMinor) || 0);
          if (unlinkedRefundMinor > limit) {
            throw BeeStore.errors.err('PERMISSION',
              'مرتجع بدون فاتورة يتجاوز حد الكاشير (' +
              BeeStore.money.format(limit) + '). اطلب من المالك تنفيذ المرتجع.');
          }
        }

        const customerId = sale ? sale.customerId : (data.customerId || null);
        if (refundMode === 'customer_credit' && !customerId) {
          throw BeeStore.errors.err('CUSTOMER_REQUIRED', 'رصيد الزبون يتطلب اختيار زبون');
        }
        const flags = [];
        if (unlinkedCount > 0) flags.push('NO_REFERENCE');
        if (priceOverride) flags.push('PRICE_OVERRIDE');
        const ret = {
          id: BeeStore.ids.randomId('ret'),
          number,
          date: returnDate,
          time: data.time || BeeStore.dates.nowTime(),
          saleId: sale ? sale.id : null,
          customerId,
          customerName: sale ? (sale.customerName || null) : (data.customerName || null),
          mode: !sale ? 'unlinked' : (unlinkedCount > 0 ? 'mixed' : 'linked'),
          flags,
          lines,
          refundMinor,
          // Output tax reversed by this return (part of refundMinor).
          taxMinor: taxRefundMinor,
          restockCostMinor: 0,
          refundMode,
          refundMethod: refundAccountId,
          refundPaymentMethod,
          refundMethodKind,
          reason: data.reason || '',
          exchangeSaleId: null,
          createdByProfile: data.createdByProfile || null,
          journalEntryIds: [],
          createdAt: BeeStore.dates.now(),
          updatedAt: BeeStore.dates.now(),
        };

        tx.put('salesReturns', ret);

        let restockCostMinor = 0;
        const returnMovements = [];
        for (const line of lines) {
          if (line.saleLineIndex !== null && sale) {
            const saleLine = sale.lines[line.saleLineIndex];
            if (saleLine) saleLine.returnedQty = (saleLine.returnedQty || 0) + line.qty;
          }
          if (line.restock) {
            const variant = await tx.get('variants', line.variantId);
            let change = {
              valueChangeMinor: line.restockCostMinor,
              valueAfterMinor: 0,
              avgCostAfterMinor: line.unitCostMinor,
            };
            if (variant) {
              // Linked lines restore the exact original COGS (§3.2); unlinked
              // lines restore value at today's weighted-average cost (R9.2).
              change = BeeStore.stock.restore(variant, line.qty, line.restockCostMinor);
              tx.put('variants', variant);
            }
            line.valueChangeMinor = change.valueChangeMinor;
            const movement = {
              id: BeeStore.ids.randomId('stm'),
              variantId: line.variantId,
              date: ret.date,
              time: ret.time,
              type: 'sale_return',
              qtyChange: line.qty,
              unitCostMinor: line.qty > 0
                ? Math.round(line.restockCostMinor / line.qty)
                : line.unitCostMinor,
              valueChangeMinor: change.valueChangeMinor,
              valueAfterMinor: change.valueAfterMinor,
              avgCostAfterMinor: change.avgCostAfterMinor,
              refType: 'sale_return',
              refId: ret.id,
              note: 'مرتجع ' + ret.number,
              balanceAfter: variant ? variant.quantity : 0,
              journalEntryIds: [],
              createdAt: BeeStore.dates.now(),
            };
            tx.put('stockMovements', movement);
            returnMovements.push(movement);
            restockCostMinor += line.restockCostMinor;
          }
        }
        ret.restockCostMinor = restockCostMinor;

        if (BeeStore.posting) {
          const entry = await BeeStore.posting.saleReturnCost(tx, ret, restockCostMinor);
          if (entry) {
            BeeStore.posting.linkAll([ret].concat(returnMovements), entry);
            for (const movement of returnMovements) tx.put('stockMovements', movement);
          }
          // v5 §4 row 3: refund value against 4020 and the refund channel.
          const refundEntry = await BeeStore.posting.saleReturn(tx, ret);
          if (refundEntry) BeeStore.posting.link(ret, refundEntry);
        }
        tx.put('salesReturns', ret);

        if (sale) {
          const totalReturned = sale.lines.reduce((sum, l) => sum + (l.returnedQty || 0), 0);
          const totalSold = sale.lines.reduce((sum, l) => sum + l.qty, 0);
          sale.returnStatus = totalReturned >= totalSold ? 'full' : 'partial';
          sale.updatedAt = BeeStore.dates.now();
          tx.put('sales', sale);
        }

        if (ret.refundMode === 'cash_refund' && ret.refundMethod) {
          const account = await tx.get('accounts', ret.refundMethod);
          if (account) {
            account.updatedAt = BeeStore.dates.now();
            tx.put('accounts', account);
          }
        }

        if (data.refundMode === 'exchange' && data.exchangeLines && sale) {
          const exchangeSale = await this._createExchangeSale(tx, sale, data.exchangeLines, ret);
          ret.exchangeSaleId = exchangeSale.id;
          tx.put('salesReturns', ret);
        }

        return ret;
      });
      if (BeeStore.audit) {
        BeeStore.audit.record('return', ret.saleId ? 'sale' : 'return',
          ret.saleId || ret.id,
          'مرتجع ' + ret.number + ' بمبلغ ' + ret.refundMinor + ' (' + ret.refundMode + ')' +
          (ret.flags && ret.flags.indexOf('NO_REFERENCE') >= 0 ? ' بدون فاتورة' : ''));
      }
      return ret;
    }

    async _createExchangeSale(tx, originalSale, exchangeLines, ret) {
      const settings = await tx.get('meta', 'settings') || {};
      const number = (settings.invoicePrefix || 'INV') + '-' + String(await tx.nextCounter('invoice')).padStart(6, '0');
      const lines = [];
      for (const line of exchangeLines) {
        const variant = await tx.get('variants', line.variantId);
        if (!variant) continue;
        const product = await tx.get('products', variant.productId);
        const unitPriceMinor = BeeStore.money.roundMinor(line.unitPriceMinor);
        const qty = line.qty;
        if (!settings.allowNegativeStock && variant.quantity < qty) {
          throw BeeStore.errors.err('INSUFFICIENT_STOCK', 'الكمية المتوفرة من "' + (product ? product.name : '') + ' - ' + variant.size + ' - ' + variant.color + '" غير كافية. المتوفر: ' + variant.quantity);
        }
        lines.push({
          variantId: variant.id,
          productName: product ? product.name : '',
          size: variant.size,
          color: variant.color,
          barcode: variant.barcode,
          qty,
          unitPriceMinor,
          unitCostMinor: variant.costMinor,
          lineDiscountMinor: 0,
          lineTotalMinor: BeeStore.money.mul(unitPriceMinor, qty),
          returnedQty: 0,
          returnedCostMinor: 0,
          returnedDiscountMinor: 0,
          cogsMinor: 0,
          costEstimated: false,
          costFlag: null,
        });
      }
      if (lines.length === 0) {
        throw BeeStore.errors.err('INVALID_LINE', 'لا توجد أصناف للاستبدال');
      }
      const subtotalMinor = BeeStore.money.sum(lines.map(l => l.lineTotalMinor));
      const totalMinor = subtotalMinor;
      const creditMinor = Math.min(ret.refundMinor, totalMinor);
      const dueMinor = totalMinor - creditMinor;
      let status = 'paid';
      if (creditMinor === 0) status = originalSale.customerId ? 'unpaid' : 'paid';
      else if (creditMinor < totalMinor) status = 'partial';
      if ((status === 'unpaid' || status === 'partial') && !originalSale.customerId) {
        throw BeeStore.errors.err('CUSTOMER_REQUIRED', 'الاستبدال بقيمة أعلى من المرتجع يتطلب زبوناً');
      }
      const sale = {
        id: BeeStore.ids.randomId('sal'),
        number,
        date: ret.date,
        time: BeeStore.dates.nowTime(),
        customerId: originalSale.customerId,
        customerName: originalSale.customerName,
        soldByEmployeeId: null,
        lines,
        subtotalMinor,
        discount: null,
        discountMinor: 0,
        taxMinor: 0,
        totalMinor,
        payments: [],
        paidMinor: creditMinor,
        dueMinor,
        status,
        returnStatus: 'none',
        installmentPlan: null,
        notes: 'استبدال من ' + ret.number,
        createdByProfile: ret.createdByProfile || originalSale.createdByProfile || null,
        cogsMinor: 0,
        costEstimated: false,
        costFlag: null,
        journalEntryIds: [],
        createdAt: BeeStore.dates.now(),
        updatedAt: BeeStore.dates.now(),
      };
      tx.put('sales', sale);
      let totalCogsMinor = 0;
      let costEstimated = false;
      const saleMovements = [];
      for (const line of lines) {
        const variant = await tx.get('variants', line.variantId);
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
          note: 'فاتورة استبدال ' + sale.number,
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
        // The exchange sale is a real sale: post its revenue and AR. Its credit
        // is carried by the return's AR credit, so it has no embedded receipts.
        const revenue = await BeeStore.posting.saleRevenue(tx, sale);
        if (revenue) BeeStore.posting.link(sale, revenue);
      }
      tx.put('sales', sale);
      return sale;
    }
  }

  BeeStore.returns = new ReturnsService(null);
  BeeStore.ReturnsService = ReturnsService;
  if (typeof module !== 'undefined') module.exports = ReturnsService;
})(typeof window !== 'undefined' ? window : globalThis);
