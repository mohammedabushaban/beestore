(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});
  const { el, formatMoney, formatDate, formatDocDate, toast } = BeeStore.ui;
  const { input, formField } = BeeStore.dialogs;

  async function render(container) {
    container.innerHTML = '';
    container.appendChild(el('h2', { class: 'page-title' }, 'الزبائن والديون'));
    const isCashier = !!(BeeStore.auth && BeeStore.auth.isCashier());

    if (!isCashier) {
      const addBtn = el('button', { class: 'btn btn-primary', onclick: () => _addCustomer() }, '+ زبون جديد');
      container.appendChild(addBtn);
    } else {
      container.appendChild(el('p', { class: 'form-hint' },
        'يمكنك استلام دفعات الزبائن وعرض كشف الحساب. إضافة أو تعديل الزبائن متاح للمالك فقط.'));
    }

    const searchInput = input('text', '', { placeholder: 'بحث...', class: 'form-input' });
    container.appendChild(el('div', { class: 'filter-row' }, searchInput));

    const listDiv = el('div', { id: 'customers-list' });
    container.appendChild(listDiv);

    async function _load() {
      const res = await BeeStore.api.customers.list();
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      let data = res.data;
      const q = searchInput.value.trim().toLowerCase();
      if (q) data = data.filter(c => c.name.toLowerCase().includes(q) || (c.phone || '').includes(q));
      _renderList(listDiv, data);
    }

    searchInput.addEventListener('input', _load);
    await _load();
  }

  function _renderList(container, customers) {
    container.innerHTML = '';
    if (customers.length === 0) {
      container.appendChild(el('p', { class: 'empty-state' }, 'لا يوجد زبائن'));
      return;
    }
    const isCashier = !!(BeeStore.auth && BeeStore.auth.isCashier());
    const rows = customers.map(c => {
      const cells = [
        c.name,
        c.phone || '-',
        el('button', { class: 'btn btn-sm btn-info', onclick: () => _viewStatement(c.id) }, 'كشف حساب'),
        el('button', { class: 'btn btn-sm btn-success', onclick: () => _receivePayment(c.id, c.name) }, 'استلام دفعة'),
      ];
      if (!isCashier) {
        cells.push(el('button', { class: 'btn btn-sm btn-secondary', onclick: () => _editCustomer(c.id) }, 'تعديل'));
      }
      return cells;
    });
    const headers = ['الاسم', 'الهاتف', '', '', ''];
    if (!isCashier) headers.push('');
    container.appendChild(el('div', { class: 'table-wrapper' },
      el('table', { class: 'data-table' }, [
        el('thead', {}, el('tr', {}, headers.map(h => el('th', {}, h)))),
        el('tbody', {}, rows.map(r => el('tr', {}, r.map(c => el('td', {}, c))))),
      ])
    ));
  }

  async function _viewStatement(customerId) {
    const res = await BeeStore.api.customers.statement(customerId);
    if (!res.ok) { toast(res.error.message, 'error'); return; }
    const { customer, sales } = res.data;
    const settingsRes = await BeeStore.api.settings.get();
    const settings = settingsRes.ok ? settingsRes.data : {};

    // v2 §5 + v4 R10: period-scoped chronological ledger with opening and
    // closing balances and item names in «البيان».
    const range = BeeStore.period ? BeeStore.period.getRange() : null;
    const ledgerRes = await BeeStore.api.customers.ledger(customerId, range ? { from: range.from, to: range.to } : {});
    if (!ledgerRes.ok) { toast(ledgerRes.error.message, 'error'); return; }

    // Owner-only receivable tools (v4 M4): apply a held credit to open
    // invoices, or write off an uncollectible invoice balance.
    const isOwner = !(BeeStore.auth && BeeStore.auth.isCashier && BeeStore.auth.isCashier());
    let creditMinor = 0;
    if (isOwner && BeeStore.api.customers.availableCredit) {
      const cr = await BeeStore.api.customers.availableCredit(customerId);
      if (cr.ok) creditMinor = cr.data;
    }
    const openSales = sales.filter(s => s.dueMinor > 0);
    const refresh = () => { overlay.remove(); _viewStatement(customerId); };
    const creditBox = isOwner && creditMinor > 0 ? el('div', { class: 'alert alert-info' }, [
      el('span', {}, 'للزبون رصيد دائن ' + formatMoney(creditMinor) +
        (openSales.length ? ' ويمكن خصمه من فواتيره المفتوحة.' : '.')),
      openSales.length ? el('button', {
        class: 'btn btn-sm btn-primary', style: 'margin-inline-start:8px',
        onclick: async () => {
          const r = await BeeStore.api.customers.applyCredit(customerId);
          if (!r.ok) { toast(r.error.message, 'error'); return; }
          toast('طُبّق ' + formatMoney(r.data.appliedMinor) + ' على ' + r.data.invoices.length + ' فاتورة');
          refresh();
        },
      }, 'تطبيق الرصيد على الفواتير') : null,
    ]) : null;
    const openBox = isOwner && openSales.length ? el('details', { class: 'statement-open' }, [
      el('summary', {}, 'الفواتير المفتوحة (' + openSales.length + ')'),
      el('div', { class: 'table-wrapper' }, el('table', { class: 'data-table' }, [
        el('thead', {}, el('tr', {}, [
          el('th', {}, 'الرقم'), el('th', {}, 'التاريخ'), el('th', {}, 'الإجمالي'), el('th', {}, 'المتبقي'), el('th', {}, ''),
        ])),
        el('tbody', {}, openSales.map(s => el('tr', {}, [
          el('td', {}, s.number),
          el('td', { class: 'num' }, formatDocDate(s)),
          el('td', {}, formatMoney(s.totalMinor)),
          el('td', {}, formatMoney(s.dueMinor)),
          el('td', {}, el('button', {
            class: 'btn btn-sm btn-danger', onclick: () => _writeOff(customerId, s, refresh),
          }, 'إعدام الدين')),
        ]))),
      ])),
    ]) : null;

    const view = BeeStore.statementView.render(ledgerRes.data, {
      title: 'كشف حساب: ' + customer.name + (range ? ' (' + BeeStore.period.label() + ')' : ''),
      fileName: 'كشف-حساب-' + customer.name,
      storeName: settings.storeNameAr || settings.storeName || '',
      phone: customer.phone || '',
      balanceLabel: 'الرصيد (عليه)',
    });

    const overlay = el('div', { class: 'dialog-overlay' });
    const content = el('div', { class: 'dialog dialog-lg' }, [
      el('div', { class: 'dialog-header' }, [
        el('h3', {}, 'كشف حساب: ' + customer.name + (range ? ' (' + BeeStore.period.label() + ')' : '')),
        el('button', { class: 'btn-close', onclick: () => overlay.remove() }, '×'),
      ]),
      el('div', { class: 'dialog-body' }, [creditBox, view, openBox]),
    ]);
    overlay.appendChild(content);
    document.body.appendChild(overlay);
  }

  function _writeOff(customerId, sale, done) {
    const amountInput = input('number', (sale.dueMinor / 100).toFixed(2), { min: 0, step: 0.01 });
    const dateInput = input('date', BeeStore.dates.today());
    const reasonInput = input('text', '', { placeholder: 'مثال: الزبون غادر ولا يمكن التحصيل' });
    const { overlay } = BeeStore.dialogs.openDialog('إعدام دين — فاتورة ' + sale.number, [
      el('p', { class: 'alert alert-warning' },
        'يُسجَّل المبلغ مصروف «ديون معدومة» (6410) ويُخفَّض دين الزبون. لا تتحرك أي نقود. ' +
        'إن دفع الزبون لاحقاً سجّل الدفعة كإيراد آخر بعد استشارة المحاسب.'),
      formField('المبلغ (المتبقي ' + formatMoney(sale.dueMinor) + ')', amountInput, true),
      formField('التاريخ', dateInput, true),
      // v4 R8: time of a back-dated document (owner).
      (dateInput._backdate = BeeStore.dialogs.backdateTime(dateInput)).field,
      formField('السبب', reasonInput, true),
      el('button', {
        class: 'btn btn-danger',
        onclick: async () => {
          const amount = BeeStore.money.fromMajor(amountInput.value);
          if (amount <= 0) { toast('أدخل مبلغاً صحيحاً', 'error'); return; }
          if (!reasonInput.value.trim()) { toast('سبب الإعدام مطلوب', 'error'); return; }
          const res = await BeeStore.api.customers.writeOff({
            customerId, saleId: sale.id, amountMinor: amount,
            date: dateInput.value || BeeStore.dates.today(),
            time: dateInput._backdate ? dateInput._backdate.value() : undefined, reason: reasonInput.value.trim(),
          });
          if (!res.ok) { toast(res.error.message, 'error'); return; }
          toast('تم إعدام ' + formatMoney(amount));
          overlay.remove();
          if (done) done();
        },
      }, 'تأكيد الإعدام'),
    ]);
  }

  async function _receivePayment(customerId, customerName) {
    const settingsRes = await BeeStore.api.settings.get();
    const s = settingsRes.ok ? settingsRes.data : {};
    const amountInput = input('number', '', { placeholder: 'المبلغ', min: 0, step: 0.01 });
    const dateInput = input('date', BeeStore.dates.today());
    const dateNotice = el('p', { class: 'period-notice', style: 'display:none' });
    if (BeeStore.period) BeeStore.period.applyDefaultDate(dateInput, dateNotice);
    const methodSelect = BeeStore.dialogs.select(BeeStore.settings.methodOptions(s), 'cash');
    const payerNameInput = input('text', '', { placeholder: 'اسم المحوِّل / الدافع' });
    const payerPhoneInput = input('text', '', { placeholder: 'رقم الجوال أو المحفظة' });

    const { overlay } = BeeStore.dialogs.openDialog('استلام دفعة - ' + customerName, [
      formField('التاريخ', dateInput, true),
      // v4 R8: time of a back-dated document (owner).
      (dateInput._backdate = BeeStore.dialogs.backdateTime(dateInput)).field,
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
          const res = await BeeStore.api.customers.receivePayment({
            customerId, amountMinor: amount, method: methodSelect.value,
            payerName: payerNameInput.value, payerPhone: payerPhoneInput.value,
            date: dateInput.value || BeeStore.dates.today(),
            time: dateInput._backdate ? dateInput._backdate.value() : undefined,
          });
          if (res.ok) { toast('تم استلام الدفعة'); overlay.remove(); render(document.getElementById('page-content')); }
          else toast(res.error.message, 'error');
        },
      }, 'حفظ'),
    ]);
  }

  function _addCustomer() {
    const nameInput = input('text', '');
    const phoneInput = input('text', '');
    const addressInput = input('text', '');

    const { overlay } = BeeStore.dialogs.openDialog('زبون جديد', [
      formField('الاسم', nameInput, true),
      formField('الهاتف', phoneInput),
      formField('العنوان', addressInput),
      el('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          if (!nameInput.value.trim()) { toast('الاسم مطلوب', 'error'); return; }
          const res = await BeeStore.api.customers.create({
            name: nameInput.value.trim(),
            phone: phoneInput.value.trim(),
            address: addressInput.value.trim(),
          });
          if (res.ok) { toast('تم إضافة الزبون'); overlay.remove(); render(document.getElementById('page-content')); }
          else toast(res.error.message, 'error');
        },
      }, 'حفظ'),
    ]);
  }

  function _editCustomer(id) {
    BeeStore.api.customers.get(id).then(res => {
      if (!res.ok) return;
      const c = res.data;
      const nameInput = input('text', c.name);
      const phoneInput = input('text', c.phone);
      const addressInput = input('text', c.address);

      const { overlay } = BeeStore.dialogs.openDialog('تعديل الزبون', [
        formField('الاسم', nameInput, true),
        formField('الهاتف', phoneInput),
        formField('العنوان', addressInput),
        el('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            const res = await BeeStore.api.customers.update(id, {
              name: nameInput.value.trim(),
              phone: phoneInput.value.trim(),
              address: addressInput.value.trim(),
            });
            if (res.ok) { toast('تم التحديث'); overlay.remove(); render(document.getElementById('page-content')); }
            else toast(res.error.message, 'error');
          },
        }, 'حفظ'),
      ]);
    });
  }

  BeeStore.pages = BeeStore.pages || {};
  BeeStore.pages.customers = { render };
  if (typeof module !== 'undefined') module.exports = { render };
})(typeof window !== 'undefined' ? window : globalThis);
