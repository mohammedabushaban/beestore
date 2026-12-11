(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});
  const { el, formatMoney, formatDate, formatDocDate, statusBadge, emptyState, table, toast, confirmDialog } = BeeStore.ui;
  const { input, select, formField } = BeeStore.dialogs;

  async function render(container) {
    container.innerHTML = '';
    container.appendChild(el('h2', { class: 'page-title' }, 'الفواتير'));
    // v2 §5: period-scoped flows — the selected period applies automatically.
    if (BeeStore.period) await BeeStore.period.scopeBar(container);
    let showAll = false;

    const searchInput = el('input', { type: 'text', class: 'form-input', placeholder: 'رقم الفاتورة، الزبون أو جواله، أو اسم الصنف...' });
    const settingsRes = await BeeStore.api.settings.get();
    const settings = settingsRes.ok ? settingsRes.data : {};
    const methodSelect = el('select', { class: 'form-input', 'aria-label': 'طريقة الدفع' }, [
      el('option', { value: '' }, 'كل طرق الدفع'),
      ...((settings.paymentMethods || []).map(m => el('option', { value: m.id }, m.name))),
      el('option', { value: 'credit' }, 'آجل (عليه متبقٍ)'),
    ]);
    const statusSelect = el('select', { class: 'form-input' }, [
      el('option', { value: '' }, 'كل الحالات'),
      el('option', { value: 'paid' }, 'مدفوع'),
      el('option', { value: 'partial' }, 'مدفوع جزئياً'),
      el('option', { value: 'unpaid' }, 'غير مدفوع'),
      el('option', { value: 'void' }, 'ملغي'),
    ]);
    const scopeBtn = el('button', { class: 'btn btn-secondary', onclick: async () => {
      showAll = !showAll;
      scopeBtn.textContent = showAll ? 'عرض ' + BeeStore.period.label() : 'عرض الكل';
      await _load();
    } }, 'عرض الكل');

    const filterRow = el('div', { class: 'filter-row' }, [
      searchInput,
      statusSelect,
      methodSelect,
      scopeBtn,
      el('button', { class: 'btn btn-secondary', onclick: () => _load() }, 'تصفية'),
    ]);
    container.appendChild(filterRow);

    const listDiv = el('div', { id: 'invoices-list' });
    container.appendChild(listDiv);

    async function _load() {
      const filters = { search: searchInput.value.trim() };
      if (statusSelect.value) filters.status = statusSelect.value;
      if (methodSelect.value) filters.method = methodSelect.value;
      if (BeeStore.period && !showAll) {
        const range = BeeStore.period.getRange();
        filters.from = range.from; filters.to = range.to;
      }
      const res = await BeeStore.api.sales.list(filters);
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      _renderList(listDiv, res.data, settings);
    }

    searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') _load(); });
    statusSelect.addEventListener('change', _load);
    methodSelect.addEventListener('change', _load);
    await _load();
  }

  function _returnBadge(sale) {
    if (!sale.returnStatus || sale.returnStatus === 'none') return null;
    const full = sale.returnStatus === 'full';
    return el('span', {
      class: 'badge ' + (full ? 'badge-info' : 'badge-warning'),
      title: full ? 'تم إرجاع كامل الفاتورة' : 'تم إرجاع جزء من الفاتورة',
    }, full ? 'مرتجع كامل' : 'مرتجع جزئي');
  }

  // v4 R2: what happened to money received above the invoice total. Older
  // sales without `overpaymentMinor` are derived from their payments; the
  // 9→10 migration tagged those historical excesses as customer credit.
  const OVERPAYMENT_LABELS = {
    change: 'أُعيد باقياً للزبون',
    customer_credit: 'رصيد للزبون',
    other_income: 'إيراد آخر / تقريب',
  };

  function _overpayment(sale) {
    let amount = Number(sale.overpaymentMinor) || 0;
    if (!amount && Array.isArray(sale.payments)) {
      const tendered = sale.payments.reduce((sum, p) => sum + (Number(p.amountMinor) || 0), 0);
      amount = Math.max(0, tendered - (Number(sale.totalMinor) || 0));
    }
    if (amount <= 0) return null;
    const mode = sale.overpaymentMode || 'customer_credit';
    return {
      amountMinor: amount,
      mode,
      label: OVERPAYMENT_LABELS[mode] || OVERPAYMENT_LABELS.change,
      tenderedMinor: (Number(sale.totalMinor) || 0) + amount,
    };
  }

  // Payments embedded in the sale carry no time of their own; one dated on
  // the sale's day was taken at the sale's time.
  function _paymentWithTime(p, sale) {
    if (p.time || p.createdAt) return p;
    return p.date === sale.date ? { ...p, time: sale.time, createdAt: sale.createdAt } : p;
  }

  // An exchange is posted as a separate sale linked from the return. Build a
  // per-variant summary so the original invoice can show the replacement
  // quantity without pretending the original document changed.
  function _exchangeInfo(exchanges) {
    const byVariant = {};
    const byReturnId = {};
    for (const entry of exchanges || []) {
      const sale = entry && entry.sale;
      if (!sale) continue;
      byReturnId[entry.returnId] = sale;
      for (const line of sale.lines || []) {
        const key = line.variantId;
        if (!byVariant[key]) {
          byVariant[key] = { qty: 0, returnedQty: 0, invoices: [] };
        }
        byVariant[key].qty += Number(line.qty) || 0;
        byVariant[key].returnedQty += Number(line.returnedQty) || 0;
        if (byVariant[key].invoices.indexOf(sale.number) < 0) {
          byVariant[key].invoices.push(sale.number);
        }
      }
    }
    return { byVariant, byReturnId };
  }

  function _exchangeStatus(sale) {
    if (sale.status === 'void') return 'ملغي';
    if (sale.returnStatus === 'full') return 'مرتجع كامل';
    if (sale.returnStatus === 'partial') return 'مرتجع جزئي';
    return 'نشط';
  }

  // Keep the original quantity visible, then explain the return/exchange
  // movements and show the resulting net quantity for the line.
  function _quantityCell(line, exchange) {
    const qty = Number(line.qty) || 0;
    const returned = Number(line.returnedQty) || 0;
    const added = exchange ? Number(exchange.qty) || 0 : 0;
    const addedReturned = exchange ? Number(exchange.returnedQty) || 0 : 0;
    if (!returned && !added && !addedReturned) return String(qty);
    const parts = [String(qty)];
    if (returned) parts.push('− ' + returned + ' مرتجع');
    if (added) {
      parts.push('+ ' + added + ' استبدال' +
        (exchange.invoices.length ? ' (' + exchange.invoices.join('، ') + ')' : ''));
    }
    if (addedReturned) parts.push('− ' + addedReturned + ' مرتجع استبدال');
    const net = qty - returned + added - addedReturned;
    return el('div', {}, [
      el('div', {}, parts.join(' ')),
      el('div', { class: 'form-hint', style: 'font-weight:600' }, 'الصافي: ' + net),
    ]);
  }

  function _overpaymentBadge(sale) {
    const over = _overpayment(sale);
    if (!over) return null;
    return el('span', {
      class: 'badge badge-info',
      title: 'دُفع ' + formatMoney(over.tenderedMinor) + ' — الزائد ' + formatMoney(over.amountMinor) + ': ' + over.label,
    }, 'دفع زائد ' + formatMoney(over.amountMinor) + ' · ' + over.label);
  }

  // v4 R7: payment as chips — methods actually used (split shown as
  // «نقدي + بطاقة» with amounts on hover), «آجل» for unpaid and «جزئي (مدفوع
  // X من Y)» for partly paid invoices.
  function _paymentChips(inv, settings) {
    const byMethod = {};
    for (const p of (inv.payments || [])) {
      const amount = (Number(p.amountMinor) || 0) - (Number(p.changeMinor) || 0);
      if (amount <= 0) continue;
      byMethod[p.method || 'cash'] = (byMethod[p.method || 'cash'] || 0) + amount;
    }
    const methods = Object.keys(byMethod);
    const chips = [];
    if (methods.length) {
      const label = methods.map(m => BeeStore.settings.methodLabel(settings, m) || m).join(' + ');
      const detail = methods.map(m => (BeeStore.settings.methodLabel(settings, m) || m) + ': ' +
        formatMoney(byMethod[m])).join(' • ');
      chips.push(el('span', { class: 'chip chip-method', title: detail }, label));
    }
    if (inv.status !== 'void' && Number(inv.dueMinor) > 0) {
      chips.push(Number(inv.paidMinor) > 0
        ? el('span', { class: 'chip chip-partial' }, 'جزئي (مدفوع ' + BeeStore.money.toMajor(inv.paidMinor) +
          ' من ' + BeeStore.money.toMajor(inv.totalMinor) + ')')
        : el('span', { class: 'chip chip-credit' }, 'آجل'));
    }
    if (!chips.length) chips.push(el('span', { class: 'chip' }, '—'));
    return el('div', { class: 'chips' }, chips);
  }

  function _customerCell(inv) {
    const c = inv.customerDisplay || { name: inv.customerName || 'زبون عام', phone: '' };
    return el('div', { class: 'customer-cell' + (c.kind === 'walk_in' ? ' is-walk-in' : '') }, [
      el('div', {}, c.name),
      c.phone ? el('div', { class: 'cell-sub' }, c.phone) : null,
    ]);
  }

  function _renderList(container, invoices, settings) {
    container.innerHTML = '';
    if (invoices.length === 0) {
      container.appendChild(emptyState('لا توجد فواتير'));
      return;
    }
    settings = settings || {};
    // v3-Lite §7: the cashier may print and collect payments, never void.
    const isCashier = !!(BeeStore.auth && BeeStore.auth.isCashier());
    const statusCell = (inv) => el('div', { class: 'chips' }, [
      statusBadge(inv.status), _returnBadge(inv), _overpaymentBadge(inv),
    ]);
    const actions = (inv) => el('div', { class: 'row-actions' }, [
      el('button', { class: 'btn btn-sm btn-secondary', onclick: () => _viewInvoice(inv.id) }, 'عرض'),
      BeeStore.journalView.button(inv, { title: 'قيود الفاتورة ' + inv.number }),
      (inv.status !== 'void' && inv.dueMinor > 0 && inv.customerId)
        ? el('button', { class: 'btn btn-sm btn-success', onclick: () => _receiveInvoicePayment(inv) }, 'دفعة')
        : null,
      el('button', { class: 'btn btn-sm btn-primary', onclick: () => BeeStore.print.printInvoice(inv.id) }, 'طباعة'),
      el('button', { class: 'btn btn-sm btn-secondary', onclick: () => BeeStore.print.shareInvoice(inv.id) }, 'مشاركة'),
      (isCashier || inv.status === 'void' || inv.returnStatus !== 'none')
        ? null
        : el('button', { class: 'btn btn-sm btn-danger', onclick: () => _voidInvoice(inv.id, inv.number) }, 'إلغاء'),
    ]);
    const paid = (inv) => (inv.status === 'void' ? '—' : formatMoney(inv.paidMinor || 0));
    const due = (inv) => (inv.status !== 'void' && inv.dueMinor > 0 ? formatMoney(inv.dueMinor) : '—');

    // Desktop: one fact per column so sorting and filtering stay clear.
    const headers = ['رقم الفاتورة', 'التاريخ والوقت', 'الزبون', 'الإجمالي', 'طريقة الدفع',
      'المدفوع', 'المتبقي', 'الحالة', 'إجراءات'];
    const tableEl = el('table', { class: 'data-table invoices-table' }, [
      el('thead', {}, el('tr', {}, headers.map(h => el('th', {}, h)))),
      el('tbody', {}, invoices.map(inv => el('tr', {
        class: inv.status === 'void' ? 'row-void' : '', 'data-invoice': inv.number,
      }, [
        el('td', { class: 'num' }, inv.number),
        el('td', { class: 'num' }, formatDocDate(inv)),
        el('td', {}, _customerCell(inv)),
        el('td', { class: 'num' }, formatMoney(inv.totalMinor)),
        el('td', {}, _paymentChips(inv, settings)),
        el('td', { class: 'num' }, paid(inv)),
        el('td', { class: 'num' }, due(inv)),
        el('td', {}, statusCell(inv)),
        el('td', {}, actions(inv)),
      ]))),
    ]);
    container.appendChild(el('div', { class: 'table-wrapper invoices-desktop' }, tableEl));

    // Phone: cards — number + date/time, customer, then payment + total + status.
    container.appendChild(el('div', { class: 'invoices-cards' }, invoices.map(inv => el('div', {
      class: 'card invoice-card' + (inv.status === 'void' ? ' row-void' : ''), 'data-invoice': inv.number,
    }, [
      el('div', { class: 'invoice-card-line' }, [
        el('strong', { class: 'num' }, inv.number),
        el('span', { class: 'num cell-sub' }, formatDocDate(inv)),
      ]),
      el('div', { class: 'invoice-card-line' }, [_customerCell(inv)]),
      el('div', { class: 'invoice-card-line' }, [
        _paymentChips(inv, settings),
        el('strong', { class: 'num' }, formatMoney(inv.totalMinor)),
        statusCell(inv),
      ]),
      actions(inv),
    ]))));
  }

  async function _receiveInvoicePayment(sale) {
    const settingsRes = await BeeStore.api.settings.get();
    const s = settingsRes.ok ? settingsRes.data : {};
    const amountInput = input('number', BeeStore.money.toMajor(sale.dueMinor), { placeholder: 'المبلغ', min: 0, step: 0.01 });
    const dateInput = input('date', BeeStore.dates.today());
    const dateNotice = el('p', { class: 'period-notice', style: 'display:none' });
    if (BeeStore.period) BeeStore.period.applyDefaultDate(dateInput, dateNotice);
    const methodSelect = select(BeeStore.settings.methodOptions(s), 'cash');
    const payerNameInput = input('text', '', { placeholder: 'اسم المحوِّل / الدافع' });
    const payerPhoneInput = input('text', '', { placeholder: 'رقم الجوال أو المحفظة' });

    const { overlay } = BeeStore.dialogs.openDialog('استلام دفعة - فاتورة ' + sale.number, [
      el('p', {}, 'الزبون: ' + (sale.customerName || 'نقدي') + ' • المتبقي: ' + formatMoney(sale.dueMinor)),
      formField('التاريخ', dateInput, true),
      dateNotice,
      formField('المبلغ', amountInput, true),
      formField('طريقة الدفع', methodSelect),
      formField('اسم المحوِّل', payerNameInput),
      formField('رقم الجوال / المحفظة', payerPhoneInput),
      el('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          const amount = BeeStore.money.fromMajor(amountInput.value);
          if (amount <= 0) { toast('أدخل مبلغاً صحيحاً', 'error'); return; }
          if (amount > sale.dueMinor) { toast('المبلغ أكبر من المتبقي (' + formatMoney(sale.dueMinor) + ')', 'error'); return; }
          const res = await BeeStore.api.customers.receivePayment({
            customerId: sale.customerId,
            saleId: sale.id,
            amountMinor: amount,
            method: methodSelect.value,
            payerName: payerNameInput.value,
            payerPhone: payerPhoneInput.value,
            date: dateInput.value || BeeStore.dates.today(),
          });
          if (res.ok) { toast('تم استلام الدفعة'); overlay.remove(); render(document.getElementById('page-content')); }
          else toast(res.error.message, 'error');
        },
      }, 'حفظ'),
    ]);
  }

  async function _viewInvoice(id) {
    const res = await BeeStore.api.sales.printData(id);
    if (!res.ok) { toast(res.error.message, 'error'); return; }
    const { sale, customer, settings, payments, returns, exchanges } = res.data;
    const overlay = el('div', { class: 'dialog-overlay' });
    const refundedMinor = (returns || []).reduce((sum, r) => sum + (r.refundMinor || 0), 0);
    const exchangeInfo = _exchangeInfo(exchanges);
    const openExchange = (saleId) => {
      overlay.remove();
      _viewInvoice(saleId);
    };
    const exchangeRows = [];
    for (const ex of exchanges || []) {
      for (const line of (ex.sale.lines || [])) {
        exchangeRows.push(el('tr', {}, [
          el('td', {}, ex.sale.number),
          el('td', { class: 'num' }, formatDocDate(ex.sale)),
          el('td', {}, line.productName),
          el('td', {}, line.size || '-'),
          el('td', {}, line.color || '-'),
          el('td', {}, line.returnedQty
            ? line.qty + ' (مرتجع ' + line.returnedQty + ')' : String(line.qty)),
          el('td', {}, formatMoney(line.unitPriceMinor)),
          el('td', {}, formatMoney(line.lineTotalMinor)),
          el('td', {}, _exchangeStatus(ex.sale)),
          el('td', {}, el('button', {
            class: 'btn btn-sm btn-secondary',
            onclick: () => openExchange(ex.sale.id),
          }, 'عرض')),
        ]));
      }
    }
    const content = el('div', { class: 'dialog dialog-lg' }, [
      el('div', { class: 'dialog-header' }, [
        el('h3', {}, 'فاتورة ' + sale.number),
        _returnBadge(sale),
        el('button', { class: 'btn-close', onclick: () => overlay.remove() }, '×'),
      ]),
      el('div', { class: 'dialog-body' }, [
        el('p', {}, 'التاريخ: ' + formatDocDate(sale)),
        // v4 R8: a back-dated invoice keeps its real creation time visible.
        sale.createdAt && BeeStore.dates.formatDate(sale.createdAt) !== sale.date
          ? el('p', { class: 'form-hint' }, 'سُجّلت في: ' + BeeStore.dates.formatDateTime(sale.createdAt))
          : null,
        customer ? el('p', {}, 'الزبون: ' + customer.name) : null,
        (sale.contactPhone || (customer && customer.phone)) ? el('p', {}, 'الجوال: ' + (sale.contactPhone || customer.phone)) : null,
        sale.payerName ? el('p', {}, 'المحوِّل: ' + sale.payerName) : null,
        sale.notes ? el('p', {}, 'ملاحظة: ' + sale.notes) : null,
        el('table', { class: 'data-table' }, [
          el('thead', {}, el('tr', {}, [
            el('th', {}, 'المنتج'), el('th', {}, 'المقاس'), el('th', {}, 'اللون'),
            el('th', {}, 'الكمية'), el('th', {}, 'السعر'), el('th', {}, 'الإجمالي'),
          ])),
          el('tbody', {}, sale.lines.map(line => el('tr', {}, [
            el('td', {}, line.productName),
            el('td', {}, line.size),
            el('td', {}, line.color),
            el('td', {}, _quantityCell(line, exchangeInfo.byVariant[line.variantId])),
            el('td', {}, formatMoney(line.unitPriceMinor)),
            el('td', {}, formatMoney(line.lineTotalMinor)),
          ]))),
        ]),
        el('div', { class: 'invoice-totals' }, [
          el('p', {}, 'المجموع الفرعي: ' + formatMoney(sale.subtotalMinor)),
          sale.discountMinor > 0 ? el('p', {}, 'الخصم: -' + formatMoney(sale.discountMinor)) : null,
          el('p', { class: 'total-final' }, 'الإجمالي: ' + formatMoney(sale.totalMinor)),
          el('p', {}, 'المدفوع: ' + formatMoney(sale.paidMinor)),
          ...(() => {
            const over = _overpayment(sale);
            if (!over) return [];
            return [
              el('p', {}, 'المبلغ المستلم: ' + formatMoney(over.tenderedMinor)),
              el('p', { style: 'font-weight:600' },
                'المبلغ الزائد: ' + formatMoney(over.amountMinor) + ' (' + over.label + ')'),
              over.mode === 'customer_credit'
                ? el('p', { class: 'form-hint' }, 'أُضيف الزائد إلى رصيد الزبون الدائن ويمكن استخدامه في فاتورة لاحقة.')
                : over.mode === 'other_income'
                  ? el('p', { class: 'form-hint' }, 'سُجّل الزائد كإيراد آخر (4100).')
                  : el('p', { class: 'form-hint' }, 'أُعيد الزائد للزبون نقداً؛ الصندوق يحتفظ بقيمة الفاتورة فقط.'),
            ];
          })(),
          el('p', {}, 'المتبقي: ' + formatMoney(sale.dueMinor)),
          refundedMinor > 0 ? el('p', { style: 'color:#856404; font-weight:600' }, 'المرتجع: -' + formatMoney(refundedMinor)) : null,
        ]),
        (returns && returns.length) ? el('div', { class: 'card' }, [
          el('h4', {}, 'المرتجعات'),
          el('table', { class: 'data-table' }, [
            el('thead', {}, el('tr', {}, [
              el('th', {}, 'الرقم'), el('th', {}, 'التاريخ'), el('th', {}, 'المبلغ'),
              el('th', {}, 'الطريقة'), el('th', {}, 'فاتورة الاستبدال'), el('th', {}, 'السبب'),
            ])),
            el('tbody', {}, returns.map(r => {
              const exchangeSale = exchangeInfo.byReturnId[r.id];
              return el('tr', {}, [
                el('td', {}, r.number),
                el('td', { class: 'num' }, formatDocDate(r)),
                el('td', {}, formatMoney(r.refundMinor)),
                el('td', {}, r.refundMode === 'cash_refund' ? 'استرداد نقدي' : r.refundMode === 'customer_credit' ? 'رصيد زبون' : 'استبدال'),
                el('td', {}, exchangeSale ? el('button', {
                  class: 'btn btn-sm btn-secondary',
                  onclick: () => openExchange(exchangeSale.id),
                }, exchangeSale.number) : '-'),
                el('td', {}, r.reason || '-'),
              ]);
            })),
          ]),
        ]) : null,
        (exchanges && exchanges.length) ? el('div', { class: 'card' }, [
          el('h4', {}, 'الاستبدال'),
          el('p', { class: 'form-hint' },
            'الفاتورة الأصلية لا تتغير. كل استبدال يُسجَّل بفاتورة مستقلة، وقد تكون مرتجعة لاحقاً؛ لذلك يظهر صافي الكمية أعلى.'),
          el('table', { class: 'data-table' }, [
            el('thead', {}, el('tr', {}, [
              el('th', {}, 'فاتورة الاستبدال'), el('th', {}, 'التاريخ'), el('th', {}, 'المنتج'),
              el('th', {}, 'المقاس'), el('th', {}, 'اللون'), el('th', {}, 'الكمية'),
              el('th', {}, 'السعر'), el('th', {}, 'الإجمالي'), el('th', {}, 'الحالة'), el('th', {}, ''),
            ])),
            el('tbody', {}, exchangeRows),
          ]),
        ]) : null,
        (payments && payments.length) ? el('div', { class: 'card' }, [
          el('h4', {}, 'الدفعات'),
          el('table', { class: 'data-table' }, [
            el('thead', {}, el('tr', {}, [
              el('th', {}, 'التاريخ'), el('th', {}, 'طريقة الدفع'), el('th', {}, 'المبلغ'),
              el('th', {}, 'المحوِّل'), el('th', {}, 'الجوال'),
            ])),
            el('tbody', {}, payments.map(p => el('tr', {}, [
              el('td', { class: 'num' }, formatDocDate(_paymentWithTime(p, sale))),
              el('td', {}, BeeStore.settings.methodLabel(settings || {}, p.method)),
              el('td', {}, formatMoney(p.amountMinor)),
              el('td', {}, p.payerName || '-'),
              el('td', {}, p.payerPhone || '-'),
            ]))),
          ]),
        ]) : null,
        sale.installmentPlan ? el('div', { class: 'card' }, [
          el('h4', {}, 'خطة الأقساط'),
          el('table', { class: 'data-table' }, [
            el('thead', {}, el('tr', {}, [
              el('th', {}, '#'), el('th', {}, 'تاريخ الاستحقاق'), el('th', {}, 'المبلغ'), el('th', {}, 'المدفوع'), el('th', {}, 'الحالة'),
            ])),
            el('tbody', {}, sale.installmentPlan.schedule.map(inst => el('tr', {}, [
              el('td', {}, String(inst.n)),
              el('td', {}, inst.dueDate),
              el('td', {}, formatMoney(inst.amountMinor)),
              el('td', {}, formatMoney(inst.paidMinor)),
              el('td', {}, inst.status === 'paid' ? 'مدفوع' : inst.status === 'overdue' ? 'متأخر' : 'معلق'),
            ]))),
          ]),
        ]) : null,
        (sale.dueMinor > 0 && sale.customerId) ? el('button', {
          class: 'btn btn-success',
          onclick: () => { overlay.remove(); _receiveInvoicePayment(sale); },
        }, 'استلام دفعة (' + formatMoney(sale.dueMinor) + ')') : null,
        el('button', { class: 'btn btn-primary', onclick: () => BeeStore.print.printInvoice(sale.id) }, 'طباعة'),
        el('button', { class: 'btn btn-secondary', onclick: () => BeeStore.print.shareInvoice(sale.id) }, 'مشاركة'),
      ]),
    ]);
    overlay.appendChild(content);
    document.body.appendChild(overlay);
  }

  function _voidInvoice(id, number) {
    confirmDialog('إلغاء الفاتورة', 'هل أنت متأكد من إلغاء الفاتورة ' + number + '؟', async () => {
      const reason = prompt('سبب الإلغاء:');
      if (!reason) return;
      const res = await BeeStore.api.sales.void(id, reason);
      if (res.ok) {
        toast('تم إلغاء الفاتورة');
        render(document.getElementById('page-content'));
      }
      else toast(res.error.message, 'error');
    });
  }

  BeeStore.pages = BeeStore.pages || {};
  BeeStore.pages.invoices = { render };
  if (typeof module !== 'undefined') module.exports = { render };
})(typeof window !== 'undefined' ? window : globalThis);
