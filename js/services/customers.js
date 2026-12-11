(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});


  // v4 R10 (M8): readable item summary for statement rows —
  // «اسم الصنف (مقاس/لون) × الكمية» for the first two lines, «+N أخرى» after.
  function itemsSummary(lines) {
    const list = (lines || []).filter(l => l && Number(l.qty));
    const name = (l) => {
      const variant = [l.size, l.color].filter(Boolean).join('/');
      return (l.productName || 'صنف') + (variant ? ' (' + variant + ')' : '') + ' × ' + l.qty;
    };
    const shown = list.slice(0, 2).map(name).join('، ');
    return list.length > 2 ? shown + ' + ' + (list.length - 2) + ' أخرى' : shown;
  }

  function itemDetails(lines, priceKey) {
    return (lines || []).filter(l => l && Number(l.qty)).map(l => {
      const qty = Number(l.qty) || 0;
      const unit = Math.round(Number(l[priceKey]) || 0);
      const total = l.lineTotalMinor != null ? Math.round(Number(l.lineTotalMinor) || 0)
        : l.lineRefundMinor != null ? Math.round(Number(l.lineRefundMinor) || 0)
          : l.inventoryValueMinor != null ? Math.round(Number(l.inventoryValueMinor) || 0)
            : unit * qty;
      return {
        name: l.productName || 'صنف',
        variant: [l.size, l.color].filter(Boolean).join('/'),
        code: l.itemCode || '',
        qty, unitPriceMinor: unit, lineTotalMinor: total,
      };
    });
  }

  // Chronological order: business date, then time, then creation.
  function byDateTime(a, b) {
    return String(a.date || '').localeCompare(String(b.date || '')) ||
      String(a.time || '').localeCompare(String(b.time || '')) ||
      String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
      (a.order || 0) - (b.order || 0);
  }

  // Running balance with opening (before `from`) and closing rows.
  function runLedger(rows, from, to, openingMinor) {
    rows.sort(byDateTime);
    let opening = openingMinor;
    const inRange = [];
    for (const r of rows) {
      if (to && r.date > to) continue;
      if (from && r.date < from) { opening += r.debitMinor - r.creditMinor; continue; }
      inRange.push(r);
    }
    let running = opening;
    for (const r of inRange) {
      running += r.debitMinor - r.creditMinor;
      r.balanceMinor = running;
    }
    return {
      from: from || null, to: to || null,
      openingMinor: opening,
      rows: inRange,
      debitMinor: inRange.reduce((s, r) => s + r.debitMinor, 0),
      creditMinor: inRange.reduce((s, r) => s + r.creditMinor, 0),
      closingMinor: running,
    };
  }

  class CustomersService {
    constructor(repo) {
      this.repo = repo;
    }

    /** Lists all customers.
     * @returns {Promise<Array>} All customer records. */
    async list() {
      return this.repo.list('customers');
    }

    /** Fetches a single customer by id.
     * @param {string} id Customer id.
     * @returns {Promise<Object|undefined>} Customer record or undefined. */
    async get(id) {
      return this.repo.get('customers', id);
    }

    /** Creates a customer with defaults and opening balance.
     * @param {Object} data Customer fields (name, phone, openingBalanceMinor).
     * @returns {Promise<Object>} Created customer record. */
    async create(data) {
      return this.repo.transaction(async (tx) => {
        const customer = {
          id: BeeStore.ids.randomId('cus'),
          name: data.name,
          phone: data.phone || '',
          address: data.address || '',
          notes: data.notes || '',
          openingBalanceMinor: BeeStore.money.roundMinor(data.openingBalanceMinor || 0),
          active: data.active !== false,
          createdAt: BeeStore.dates.now(),
          updatedAt: BeeStore.dates.now(),
        };
        tx.put('customers', customer);
        if (BeeStore.posting) {
          const entry = await BeeStore.posting.openingCustomer(tx, customer);
          if (entry) {
            BeeStore.posting.link(customer, entry);
            tx.put('customers', customer);
          }
        }
        return customer;
      });
    }

    /** Updates a customer by merging the patch.
     * @param {string} id Customer id. @param {Object} patch Fields to update.
     * @returns {Promise<Object>} Updated record. @throws {BeeError} NOT_FOUND if missing. */
    async update(id, patch) {
      return this.repo.transaction(async (tx) => {
        const c = await tx.get('customers', id);
        if (!c) throw BeeStore.errors.err('NOT_FOUND', 'الزبون غير موجود');
        const openingChanged = patch && patch.openingBalanceMinor !== undefined &&
          BeeStore.money.roundMinor(patch.openingBalanceMinor) !==
            (Number(c.openingBalanceMinor) || 0);
        const updated = { ...c, ...patch, id, updatedAt: BeeStore.dates.now() };
        tx.put('customers', updated);
        if (openingChanged && BeeStore.posting) {
          const entries = await BeeStore.posting.reverseDocument(tx, 'OPENING',
            'open:customer:' + id,
            { description: 'تعديل رصيد افتتاحي — ' + updated.name },
            { allowClosedDay: true });
          if (entries.length > 0) BeeStore.posting.linkAll([updated], entries);
          const entry = await BeeStore.posting.openingCustomer(tx, updated);
          if (entry) BeeStore.posting.link(updated, entry);
          tx.put('customers', updated);
        }
        return updated;
      });
    }

    // Balance now, or as of a date (v2 §8): opening + invoiced − collected
    // − return credits. FIFO affects WHICH invoice is settled, never the total.
    /** Computes customer balance now or as of a date (opening + invoiced − collected).
     * @param {string} customerId Customer id. @param {string} [asOf] YYYY-MM-DD cutoff.
     * @returns {Promise<number>} Balance in minor units (0 if customer missing). */
    async balance(customerId, asOf) {
      const customer = await this.repo.get('customers', customerId);
      if (!customer) return 0;
      if (!asOf) {
        let balance = customer.openingBalanceMinor || 0;
        // Indexed by customerId, so old invoices do not require a full scan.
        // Use the invoice total minus every receipt, not the capped dueMinor:
        // an overpayment is a real 2030 customer credit and must show as a
        // negative (credit) balance, exactly like the journal's AR + 2030.
        const sales = (await this.repo.query('sales', 'customerId', customerId))
          .filter(s => s.status !== 'void');
        for (const s of sales) {
          balance += s.totalMinor;
          for (const p of (s.payments || [])) {
            // v4 R2.2: only the portion applied to the invoice reduces AR.
            // Change and other-income excess are not customer credits.
            balance -= p.appliedMinor != null ? p.appliedMinor : p.amountMinor;
          }
          if (s.overpaymentMode === 'customer_credit') {
            balance -= Number(s.overpaymentMinor) || 0;
          }
        }
        const payments = await this.repo.query('customerPayments', 'customerId', customerId);
        for (const p of payments) balance -= p.amountMinor;
        const returns = await this.repo.query('salesReturns', 'customerId', customerId);
        for (const r of returns) {
          if (r.refundMode === 'customer_credit' || r.refundMode === 'exchange') {
            balance -= r.refundMinor;
          }
        }
        return balance;
      }
      let balance = customer.openingBalanceMinor || 0;
      const sales = (await this.repo.query('sales', 'customerId', customerId))
        .filter(s => s.status !== 'void' && s.date <= asOf);
      for (const s of sales) {
        balance += s.totalMinor;
        for (const p of (s.payments || [])) {
          if ((p.date || s.date) <= asOf) {
            balance -= p.appliedMinor != null ? p.appliedMinor : p.amountMinor;
          }
        }
        if (s.overpaymentMode === 'customer_credit' && s.date <= asOf) {
          balance -= Number(s.overpaymentMinor) || 0;
        }
      }
      const payments = (await this.repo.query('customerPayments', 'customerId', customerId))
        .filter(p => p.date <= asOf);
      for (const p of payments) balance -= p.amountMinor;
      const returns = (await this.repo.query('salesReturns', 'customerId', customerId))
        .filter(r => r.date <= asOf);
      for (const r of returns) {
        if (r.refundMode === 'customer_credit' || r.refundMode === 'exchange') {
          balance -= r.refundMinor;
        }
      }
      return balance;
    }

    /** Builds customer statement with sales, payments, returns and balance.
     * @param {string} customerId Customer id.
     * @returns {Promise<Object|null>} Statement bundle or null if missing. */
    async statement(customerId) {
      const customer = await this.repo.get('customers', customerId);
      if (!customer) return null;
      const sales = (await this.repo.query('sales', 'customerId', customerId))
        .filter(s => s.status !== 'void');
      const payments = await this.repo.query('customerPayments', 'customerId', customerId);
      const returns = await this.repo.query('salesReturns', 'customerId', customerId);
      sales.sort((a, b) => a.date.localeCompare(b.date));
      payments.sort((a, b) => a.date.localeCompare(b.date));
      return { customer, sales, payments, returns, balance: await this.balance(customerId) };
    }

    /**
     * v4 R10 (M8): customer statement as a chronological ledger —
     * التاريخ والوقت | النوع | رقم المستند | البيان | مدين | دائن | الرصيد —
     * with opening and closing balances. Debit = the customer owes more.
     * The closing balance equals balance(customerId, to). Each row carries
     * its item lines (`items`) for the "show items" toggle.
     * @param {string} customerId customer id
     * @param {object} [options] {from,to}
     * @returns {Promise<object|null>} {customer, openingMinor, rows, closingMinor, ...}
     */
    async ledger(customerId, options) {
      options = options || {};
      const customer = await this.repo.get('customers', customerId);
      if (!customer) return null;
      const settings = (await this.repo.get('meta', 'settings')) || {};
      const methodLabel = (m) => (BeeStore.settings && BeeStore.settings.methodLabel
        ? BeeStore.settings.methodLabel(settings, m) : m) || m || '';
      const rows = [];
      let order = 0;
      const push = (row) => rows.push({ debitMinor: 0, creditMinor: 0, items: [], order: order++, ...row });
      const sales = (await this.repo.query('sales', 'customerId', customerId)).filter(s => s.status !== 'void');
      for (const s of sales) {
        push({
          date: s.date, time: s.time, createdAt: s.createdAt, type: 'sale', typeLabel: 'فاتورة بيع',
          number: s.number, docId: s.id, description: itemsSummary(s.lines),
          items: itemDetails(s.lines, 'unitPriceMinor'), debitMinor: Math.round(Number(s.totalMinor) || 0),
        });
        for (const p of (s.payments || [])) {
          const applied = p.appliedMinor != null ? Number(p.appliedMinor) || 0 : Number(p.amountMinor) || 0;
          if (applied <= 0) continue;
          push({
            date: p.date || s.date, time: (p.date || s.date) === s.date ? s.time : (p.time || ''),
            createdAt: s.createdAt, type: 'sale_payment', typeLabel: 'دفعة على فاتورة',
            number: s.number, docId: s.id, description: 'دفعة ' + methodLabel(p.method), creditMinor: applied,
          });
        }
        if (s.overpaymentMode === 'customer_credit' && Number(s.overpaymentMinor) > 0) {
          push({
            date: s.date, time: s.time, createdAt: s.createdAt, type: 'credit', typeLabel: 'رصيد للزبون',
            number: s.number, docId: s.id, description: 'مبلغ زائد حُفظ رصيداً للزبون',
            creditMinor: Math.round(Number(s.overpaymentMinor) || 0),
          });
        }
      }
      for (const p of await this.repo.query('customerPayments', 'customerId', customerId)) {
        const writeOff = p.method === 'write_off';
        push({
          date: p.date, time: p.time, createdAt: p.createdAt,
          type: writeOff ? 'write_off' : 'payment', typeLabel: writeOff ? 'إعدام دين' : 'دفعة',
          number: '', docId: p.id,
          description: writeOff ? 'إعدام دين' + (p.note ? ' — ' + p.note : '')
            : 'دفعة ' + methodLabel(p.method) + (p.payerName ? ' — ' + p.payerName : ''),
          creditMinor: Math.round(Number(p.amountMinor) || 0),
        });
      }
      for (const r of await this.repo.query('salesReturns', 'customerId', customerId)) {
        const affects = r.refundMode === 'customer_credit' || r.refundMode === 'exchange';
        const mode = r.refundMode === 'customer_credit' ? 'رصيد للزبون'
          : r.refundMode === 'exchange' ? 'استبدال' : 'استرداد نقدي (لا يغيّر الرصيد)';
        push({
          date: r.date, time: r.time, createdAt: r.createdAt, type: 'return', typeLabel: 'مرتجع',
          number: r.number, docId: r.id, description: itemsSummary(r.lines) + ' — ' + mode,
          items: itemDetails(r.lines, 'unitPriceMinor'),
          creditMinor: affects ? Math.round(Number(r.refundMinor) || 0) : 0,
        });
      }
      const opening = Math.round(Number(customer.openingBalanceMinor) || 0);
      const ledger = runLedger(rows, options.from, options.to, opening);
      return { customer, partyType: 'customer', ...ledger };
    }

    async receivePayment(data) {
      const writeOff = data && data.method === 'write_off';
      if (writeOff && BeeStore.auth && BeeStore.auth.isCashier && BeeStore.auth.isCashier()) {
        throw BeeStore.errors.err('PERMISSION', 'إعدام الديون يتطلب صلاحية المالك');
      }
      return this.repo.transaction(async (tx) => {
        const paymentDate = data.date || BeeStore.dates.today();
        await BeeStore.periods.assertOpen(tx, paymentDate);
        // A write-off moves no money, so a closed cash day does not block it.
        if (!writeOff) await BeeStore.periods.assertDayOpen(tx, paymentDate);
        const customer = await tx.get('customers', data.customerId);
        if (!customer) throw BeeStore.errors.err('NOT_FOUND', 'الزبون غير موجود');
        const settings = await tx.get('meta', 'settings') || {};

        const payment = {
          id: BeeStore.ids.randomId('cpay'),
          customerId: data.customerId,
          saleId: data.saleId || null,
          date: data.date || BeeStore.dates.today(),
          amountMinor: BeeStore.money.roundMinor(data.amountMinor),
          method: data.method,
          methodKind: writeOff ? 'write_off' : BeeStore.settings.methodKind(settings, data.method),
          accountId: writeOff ? null
            : (data.accountId || BeeStore.settings.resolvePaymentAccount(settings, data.method)),
          payerName: (data.payerName || '').trim(),
          payerPhone: (data.payerPhone || '').trim(),
          note: data.note || '',
          time: data.time || BeeStore.dates.nowTime(),
          createdAt: BeeStore.dates.now(),
        };
        tx.put('customerPayments', payment);

        // Customer position before this collection. The opening receivable is
        // part of AR, and a credit return lowers the net position without
        // lowering an invoice's gross due. Both facts decide how much of this
        // payment clears AR and how much becomes a 2030 credit.
        let balanceBefore = Math.max(0,
          BeeStore.money.roundMinor(customer.openingBalanceMinor || 0));
        let invoiceDues = 0;
        const sales = (await tx.query('sales', 'customerId', data.customerId))
          .filter(s => s.status !== 'void');
        for (const s of sales) {
          balanceBefore += BeeStore.money.roundMinor(s.totalMinor || 0);
          for (const p of (s.payments || [])) {
            balanceBefore -= BeeStore.money.roundMinor(
              p.appliedMinor != null ? p.appliedMinor : (p.amountMinor || 0));
          }
          if (s.overpaymentMode === 'customer_credit') {
            balanceBefore -= BeeStore.money.roundMinor(s.overpaymentMinor || 0);
          }
          if (s.dueMinor > 0) {
            invoiceDues += BeeStore.money.roundMinor(s.dueMinor);
          }
        }
        const priorPayments = (await tx.query('customerPayments', 'customerId', data.customerId))
          .filter(p => p.id !== payment.id);
        for (const p of priorPayments) {
          balanceBefore -= BeeStore.money.roundMinor(p.amountMinor || 0);
        }
        const priorReturns = await tx.query('salesReturns', 'customerId', data.customerId);
        for (const r of priorReturns) {
          if (r.refundMode === 'customer_credit' || r.refundMode === 'exchange') {
            balanceBefore -= BeeStore.money.roundMinor(r.refundMinor || 0);
          }
        }
        const maxApply = Math.max(0, Math.min(payment.amountMinor, balanceBefore));
        if (writeOff) {
          if (!(payment.amountMinor > 0)) {
            throw BeeStore.errors.err('VALIDATION', 'مبلغ الإعدام يجب أن يكون أكبر من صفر');
          }
          const ceiling = data.saleId
            ? Math.min(maxApply, Math.max(0, ((await tx.get('sales', data.saleId)) || {}).dueMinor || 0))
            : maxApply;
          if (payment.amountMinor > ceiling) {
            throw BeeStore.errors.err('VALIDATION',
              'لا يمكن إعدام أكثر من الدين المستحق (' + BeeStore.money.format(ceiling) + ')');
          }
          payment.note = payment.note || data.reason || '';
        }

        let appliedMinor = 0;
        if (!data.saleId) {
          // An opening receivable is AR too: a general collection settles it
          // before any later invoice. Its remaining share is the position
          // that gross invoice dues do not already explain.
          let remaining = maxApply;
          const opening = Math.max(0, balanceBefore - invoiceDues);
          if (remaining > 0 && opening > 0) {
            const applyOpening = Math.min(remaining, opening);
            appliedMinor += applyOpening;
            remaining -= applyOpening;
          }
          // Indexed by customerId: allocating a payment must not scan old
          // invoices that live outside the memory window.
          const openSales = sales.filter(s => s.dueMinor > 0);
          openSales.sort((a, b) => a.date.localeCompare(b.date));
          for (const s of openSales) {
            if (remaining <= 0) break;
            const apply = Math.min(remaining, s.dueMinor);
            s.dueMinor -= apply;
            s.paidMinor += apply;
            this._applyInstallmentPayment(s, apply);
            if (s.dueMinor <= 0) s.status = 'paid';
            else if (s.paidMinor > 0) s.status = 'partial';
            s.updatedAt = BeeStore.dates.now();
            tx.put('sales', s);
            remaining -= apply;
            appliedMinor += apply;
          }
        } else {
          const sale = await tx.get('sales', data.saleId);
          if (sale && sale.customerId === data.customerId) {
            const apply = Math.max(0, Math.min(maxApply, sale.dueMinor));
            sale.dueMinor -= apply;
            sale.paidMinor += apply;
            this._applyInstallmentPayment(sale, apply);
            if (sale.dueMinor <= 0) sale.status = 'paid';
            else if (sale.paidMinor > 0) sale.status = 'partial';
            sale.updatedAt = BeeStore.dates.now();
            tx.put('sales', sale);
            appliedMinor = apply;
          }
        }

        // Persist the AR/credit split even when posting is unavailable; a
        // later replay then reproduces the exact same allocation.
        payment.appliedMinor = appliedMinor;
        tx.put('customerPayments', payment);

        if (BeeStore.posting) {
          // v5 §4 row 2: the collected amount clears AR; any excess becomes a
          // 2030 customer credit instead of disappearing.
          const entry = await BeeStore.posting.customerPayment(tx, payment, {
            appliedMinor,
          });
          if (entry) {
            BeeStore.posting.link(payment, entry);
            tx.put('customerPayments', payment);
          }
        }

        return payment;
      });
    }

    /**
     * v4 M4: writes off an uncollectible receivable (owner decision). Stored
     * as a customer "payment" with method `write_off` and no money account,
     * so invoice allocation, statements and replay behave like a collection;
     * the journal posts Dr 6410 bad debts / Cr 1100.
     * @param {object} data {customerId, saleId?, amountMinor?, date?, reason}
     * @returns {Promise<object>} the write-off record
     */
    async writeOff(data) {
      data = data || {};
      if (!data.customerId) throw BeeStore.errors.err('VALIDATION', 'اختر الزبون');
      let amount = BeeStore.money.roundMinor(data.amountMinor);
      if (!amount && data.saleId) {
        const sale = await this.repo.get('sales', data.saleId);
        amount = sale ? BeeStore.money.roundMinor(sale.dueMinor) : 0;
      }
      if (!String(data.reason || '').trim()) {
        throw BeeStore.errors.err('VALIDATION', 'سبب إعدام الدين مطلوب');
      }
      const rec = await this.receivePayment({
        customerId: data.customerId, saleId: data.saleId || null,
        date: data.date, time: data.time, amountMinor: amount, method: 'write_off',
        reason: String(data.reason).trim(), note: String(data.reason).trim(),
      });
      if (BeeStore.audit && BeeStore.audit.record) {
        BeeStore.audit.record('write_off', 'customer', data.customerId,
          'إعدام دين ' + amount + ' — ' + String(data.reason).trim());
      }
      return rec;
    }

    /**
     * Credit (2030) a customer still holds, from the journal.
     * @param {object} reader repo or transaction
     * @param {string} customerId customer id
     * @returns {Promise<number>} available credit in minor units (>= 0)
     */
    async availableCredit(reader, customerId) {
      const chart = await reader.list('chartOfAccounts');
      const credits = chart.find(a => a.systemKey === 'customer_credits');
      if (!credits) return 0;
      let balance = 0;
      for (const e of await reader.list('journalEntries')) {
        for (const l of (e.lines || [])) {
          if (l.accountId === credits.id && l.partyType === 'customer' && l.partyId === customerId) {
            balance += (Number(l.creditMinor) || 0) - (Number(l.debitMinor) || 0);
          }
        }
      }
      return Math.max(0, balance);
    }

    /**
     * Applies the customer's credit balance (2030) to open invoices, oldest
     * first: each invoice's due drops and the journal moves the amount from
     * 2030 to 1100 (Dr 2030 / Cr 1100). The customer's net balance does not
     * change.
     * @param {string} customerId customer id
     * @param {string} [date] YYYY-MM-DD (default today)
     * @returns {Promise<object>} {appliedMinor, invoices:[{saleId,number,amountMinor}]}
     */
    async applyCredit(customerId, date) {
      date = date || BeeStore.dates.today();
      return this.repo.transaction(async (tx) => {
        await BeeStore.periods.assertOpen(tx, date);
        const customer = await tx.get('customers', customerId);
        if (!customer) throw BeeStore.errors.err('NOT_FOUND', 'الزبون غير موجود');
        let credit = await this.availableCredit(tx, customerId);
        if (credit <= 0) throw BeeStore.errors.err('VALIDATION', 'لا يوجد رصيد دائن للزبون');
        const open = (await tx.query('sales', 'customerId', customerId))
          .filter(s => s.status !== 'void' && s.dueMinor > 0 && s.date <= date)
          .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        if (open.length === 0) throw BeeStore.errors.err('VALIDATION', 'لا توجد فواتير مفتوحة لهذا الزبون');
        const applied = [];
        let total = 0;
        for (const sale of open) {
          if (credit <= 0) break;
          const amount = Math.min(credit, sale.dueMinor);
          sale.dueMinor -= amount;
          sale.paidMinor += amount;
          sale.creditAppliedMinor = (Number(sale.creditAppliedMinor) || 0) + amount;
          // One record per application so a journal replay can rebuild it.
          const applicationId = BeeStore.ids.randomId('ca');
          sale.creditApplications = (sale.creditApplications || []).concat([{ id: applicationId, date, amountMinor: amount }]);
          this._applyInstallmentPayment(sale, amount);
          sale.status = sale.dueMinor <= 0 ? 'paid' : 'partial';
          sale.updatedAt = BeeStore.dates.now();
          if (BeeStore.posting) {
            const entry = await BeeStore.posting.creditApplication(tx, sale, amount, date, applicationId);
            if (entry) BeeStore.posting.link(sale, entry);
          }
          tx.put('sales', sale);
          applied.push({ saleId: sale.id, number: sale.number, amountMinor: amount });
          credit -= amount;
          total += amount;
        }
        tx.put('auditLog', BeeStore.audit.build('credit_apply', 'customer', customerId,
          'تطبيق رصيد دائن ' + total + ' على ' + applied.length + ' فاتورة'));
        return { appliedMinor: total, invoices: applied };
      });
    }

    _applyInstallmentPayment(sale, amount) {
      if (!sale.installmentPlan || !Array.isArray(sale.installmentPlan.schedule)) return;
      let remaining = amount;
      for (const inst of sale.installmentPlan.schedule) {
        if (remaining <= 0) break;
        if (inst.status === 'paid') continue;
        const dueNow = inst.amountMinor - (inst.paidMinor || 0);
        if (dueNow <= 0) { inst.status = 'paid'; continue; }
        const applied = Math.min(remaining, dueNow);
        inst.paidMinor = (inst.paidMinor || 0) + applied;
        remaining -= applied;
        if (inst.paidMinor >= inst.amountMinor) inst.status = 'paid';
      }
    }

    /** Collects overdue installment entries with customer contact info.
     * @returns {Promise<Array>} Overdue installment rows. */
    async getOverdueInstallments() {
      const today = BeeStore.dates.today();
      // The repository summary keeps only unpaid installments, so this no
      // longer scans 50k invoices on the dashboard / Month Review path.
      const summary = await this.repo.getSummary();
      const rows = BeeStore.summary.overdue(summary, today);
      const customers = {};
      const overdue = [];
      for (const inst of rows) {
        if (!inst.customerId) continue;
        if (!Object.prototype.hasOwnProperty.call(customers, inst.customerId)) {
          customers[inst.customerId] = await this.repo.get('customers', inst.customerId);
        }
        const customer = customers[inst.customerId];
        overdue.push({
          saleId: inst.saleId,
          saleNumber: inst.saleNumber,
          customerId: inst.customerId,
          customerName: customer ? customer.name : '',
          customerPhone: customer ? customer.phone : '',
          dueDate: inst.dueDate,
          amountMinor: inst.amountMinor,
          paidMinor: inst.paidMinor,
          remainingMinor: inst.amountMinor - inst.paidMinor,
        });
      }
      return overdue;
    }
  }

  BeeStore.customers = new CustomersService(null);
  BeeStore.CustomersService = CustomersService;
  if (typeof module !== 'undefined') module.exports = CustomersService;
})(typeof window !== 'undefined' ? window : globalThis);
