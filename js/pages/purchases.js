(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});
  const { el, formatMoney, formatDate, formatDocDate, toast, confirmDialog } = BeeStore.ui;
  const { input, select, formField } = BeeStore.dialogs;

  async function render(container) {
    container.innerHTML = '';
    container.appendChild(el('h2', { class: 'page-title' }, 'المشتريات'));
    if (BeeStore.period) await BeeStore.period.scopeBar(container);

    const content = el('div', { id: 'purchases-content' });

    const tabs = el('div', { class: 'tabs' }, [
      el('button', { class: 'tab active', onclick: function () { _showTab('purchases', content); _setActiveTab(this); } }, 'فواتير المشتريات'),
      el('button', { class: 'tab', onclick: function () { _showTab('returns', content); _setActiveTab(this); } }, 'مرتجعات المشتريات'),
    ]);
    container.appendChild(tabs);
    container.appendChild(content);
    _showTab('purchases', content);
  }

  function _setActiveTab(btn) {
    btn.parentElement.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    btn.classList.add('active');
  }

  function _showTab(tab, container) {
    container.innerHTML = '';
    if (tab === 'purchases') _renderPurchases(container);
    else _renderPurchaseReturns(container);
  }

  async function _renderPurchases(container) {
    const addBtn = el('button', { class: 'btn btn-primary', onclick: () => _addPurchase() }, '+ فاتورة مشتريات');
    container.appendChild(addBtn);
    // v4 R11.1: drafts saved on this device, posted when ready.
    const draftsBox = el('div', { id: 'purchase-drafts' });
    container.appendChild(draftsBox);
    await _renderDrafts(draftsBox);
    // v2 §5: period scope + show-all toggle (shared state per tab).
    let showAll = false;
    const scopeBtn = el('button', { class: 'btn btn-sm btn-secondary', onclick: async () => {
      showAll = !showAll;
      scopeBtn.textContent = showAll ? 'عرض الشهر' : 'عرض الكل';
      await _load();
    } }, 'عرض الكل');

    const searchInput = input('text', '', { placeholder: 'بحث...', class: 'form-input' });
    container.appendChild(el('div', { class: 'filter-row' }, [searchInput, scopeBtn]));

    const listDiv = el('div', { id: 'purchases-list' });
    container.appendChild(listDiv);

    async function _load() {
      const filters = {};
      if (BeeStore.period && !showAll) {
        const range = BeeStore.period.getRange();
        filters.from = range.from; filters.to = range.to;
      }
      const res = await BeeStore.api.purchases.list(filters);
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      let data = res.data;
      const q = searchInput.value.trim().toLowerCase();
      if (q) {
        data = data.filter(p =>
          (p.number || '').toLowerCase().includes(q) ||
          (p.supplierName || '').toLowerCase().includes(q)
        );
      }
      _renderList(listDiv, data);
    }

    searchInput.addEventListener('input', _load);
    await _load();
  }

  async function _renderDrafts(box) {
    box.innerHTML = '';
    if (!BeeStore.api.purchaseDrafts) return;
    const res = await BeeStore.api.purchaseDrafts.list();
    if (!res.ok || res.data.length === 0) return;
    box.appendChild(el('div', { class: 'card' }, [
      el('h4', {}, 'مسودات المشتريات (' + res.data.length + ')'),
      el('p', { class: 'form-hint' }, 'المسودة محفوظة على هذا الجهاز فقط ولا تؤثر على المخزون أو حساب المورد حتى ترحيلها.'),
      el('div', { class: 'table-wrapper' }, el('table', { class: 'data-table' }, [
        el('thead', {}, el('tr', {}, ['التاريخ', 'المورد', 'رقم فاتورة المورد', 'الأسطر', 'الإجمالي', ''].map(h => el('th', {}, h)))),
        el('tbody', {}, res.data.map(d => el('tr', { 'data-draft': d.id }, [
          el('td', { class: 'num' }, d.date),
          el('td', {}, d.supplierName || '—'),
          el('td', {}, d.supplierInvoiceNo || '—'),
          el('td', { class: 'num' }, String(d.lineCount)),
          el('td', { class: 'num' }, formatMoney(d.totalMinor)),
          el('td', {}, el('div', { class: 'row-actions' }, [
            el('button', { class: 'btn btn-sm btn-secondary', onclick: () => _addPurchase(d) }, 'فتح'),
            el('button', {
              class: 'btn btn-sm btn-primary',
              onclick: async () => {
                const r = await BeeStore.api.purchaseDrafts.post(d.id);
                if (!r.ok) { toast(r.error.message, 'error'); return; }
                toast('رُحّلت المسودة: ' + r.data.number);
                render(document.getElementById('page-content'));
              },
            }, 'ترحيل'),
            el('button', {
              class: 'btn btn-sm btn-danger',
              onclick: () => confirmDialog('حذف المسودة', 'حذف هذه المسودة نهائياً؟', async () => {
                await BeeStore.api.purchaseDrafts.remove(d.id);
                _renderDrafts(box);
              }),
            }, 'حذف'),
          ])),
        ]))),
      ])),
    ]));
  }

  async function _renderPurchaseReturns(container) {
    container.appendChild(el('button', { class: 'btn btn-primary', onclick: () => _addPurchaseReturn() }, '+ مرتجع مشتريات'));

    let showAll = false;
    const scopeBtn = el('button', { class: 'btn btn-sm btn-secondary', onclick: async () => {
      showAll = !showAll;
      scopeBtn.textContent = showAll ? 'عرض الشهر' : 'عرض الكل';
      await _load();
    } }, 'عرض الكل');
    container.appendChild(el('div', { class: 'filter-row' }, scopeBtn));

    const listDiv = el('div', { id: 'pret-list' });
    container.appendChild(listDiv);

    async function _load() {
      const filters = {};
      if (BeeStore.period && !showAll) {
        const range = BeeStore.period.getRange();
        filters.from = range.from; filters.to = range.to;
      }
      const res = await BeeStore.api.purchaseReturns.list(filters);
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      _renderPretList(listDiv, res.data);
    }
    await _load();
  }

  function _renderPretList(listDiv, data) {
    listDiv.innerHTML = '';
    if (data.length === 0) {
      listDiv.appendChild(el('p', { class: 'empty-state' }, 'لا توجد مرتجعات مشتريات'));
      return;
    }
    const rows = data.map(r => [
      r.number,
      formatDocDate(r),
      r.purchaseNumber || '-',
      r.supplierName || '-',
      formatMoney(r.totalMinor),
      r.mode === 'cash_refund' ? 'استرداد نقدي' : 'تخفيض الذمة',
      r.reason || '-',
    ]);
    listDiv.appendChild(el('div', { class: 'table-wrapper' },
      el('table', { class: 'data-table' }, [
        el('thead', {}, el('tr', {}, [
          el('th', {}, 'الرقم'), el('th', {}, 'التاريخ'), el('th', {}, 'فاتورة الشراء'),
          el('th', {}, 'المورد'), el('th', {}, 'المبلغ'), el('th', {}, 'الطريقة'), el('th', {}, 'السبب'),
        ])),
        el('tbody', {}, rows.map(row => el('tr', {}, row.map(c => el('td', {}, c))))),
      ])
    ));
  }

  async function _addPurchaseReturn() {
    const purSelect = select([{ value: '', label: 'اختر فاتورة المشتريات' }], '');
    const purRes = await BeeStore.api.purchases.list();
    if (!purRes.ok) { toast(purRes.error.message, 'error'); return; }
    const returnable = purRes.data.filter(p =>
      p.status !== 'void' && (p.lines || []).some(l => (l.qty - (l.returnedQty || 0)) > 0));
    if (returnable.length === 0) { toast('لا توجد فواتير قابلة للإرجاع', 'error'); return; }
    for (const p of returnable) {
      purSelect.appendChild(el('option', { value: p.id }, p.number + ' - ' + (p.supplierName || '')));
    }

    const linesDiv = el('div', { id: 'pret-lines' });
    const modeSelect = select([
      { value: 'reduce_payable', label: 'تخفيض الذمة' },
      { value: 'cash_refund', label: 'استرداد نقدي' },
    ], 'reduce_payable');
    const accSelect = select([{ value: '', label: 'الحساب' }], '');
    BeeStore.api.accounts.list().then(async res => {
      if (!res.ok) return;
      for (const a of res.data) accSelect.appendChild(el('option', { value: a.id }, a.name));
      if (res.data.length === 1) accSelect.value = res.data[0].id;
    });
    const accField = el('div', { class: 'form-group' }, [
      el('label', { class: 'form-label' }, 'حساب الاسترداد'), accSelect,
    ]);
    accField.style.display = 'none';
    modeSelect.addEventListener('change', () => {
      accField.style.display = modeSelect.value === 'cash_refund' ? '' : 'none';
    });
    const reasonInput = input('text', '', { placeholder: 'السبب' });
    const dateInput = input('date', BeeStore.dates.today());

    async function loadLines() {
      linesDiv.innerHTML = '';
      if (!purSelect.value) return;
      const g = await BeeStore.api.purchases.get(purSelect.value);
      const p = g.ok ? g.data : null;
      if (!p) return;
      const vRes = await BeeStore.api.variants.list();
      const vMap = {};
      if (vRes.ok) for (const v of vRes.data) vMap[v.id] = v;
      p.lines.forEach((l, idx) => {
        const max = l.qty - (l.returnedQty || 0);
        if (max <= 0) return;
        const v = vMap[l.variantId];
        const qtyInput = input('number', '0', { min: 0, max });
        qtyInput.dataset.index = String(idx);
        linesDiv.appendChild(el('div', { class: 'return-line' }, [
          el('span', {}, (v ? v.size + ' / ' + v.color : l.variantId)),
          el('span', {}, 'المتاح: ' + max),
          qtyInput,
        ]));
      });
    }
    purSelect.addEventListener('change', loadLines);

    const { overlay } = BeeStore.dialogs.openDialog('مرتجع مشتريات', [
      formField('فاتورة المشتريات', purSelect, true),
      formField('التاريخ', dateInput, true),
      // v4 R8: time of a back-dated document (owner).
      (dateInput._backdate = BeeStore.dialogs.backdateTime(dateInput)).field,
      el('div', { class: 'form-group' }, [el('label', { class: 'form-label' }, 'الأصناف'), linesDiv]),
      formField('الطريقة', modeSelect),
      accField,
      formField('السبب', reasonInput),
      el('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          if (!purSelect.value) { toast('اختر الفاتورة', 'error'); return; }
          const lines = [];
          linesDiv.querySelectorAll('input[type=number]').forEach(inp => {
            const qty = Math.floor(Number(inp.value) || 0);
            if (qty > 0) lines.push({ purchaseLineIndex: Number(inp.dataset.index), qty });
          });
          if (lines.length === 0) { toast('أدخل كمية واحدة على الأقل', 'error'); return; }
          const res = await BeeStore.api.purchaseReturns.create({
            purchaseId: purSelect.value,
            date: dateInput.value || BeeStore.dates.today(),
            time: dateInput._backdate ? dateInput._backdate.value() : undefined,
            lines,
            mode: modeSelect.value,
            accountId: modeSelect.value === 'cash_refund' ? (accSelect.value || null) : null,
            reason: reasonInput.value.trim(),
          });
          if (res.ok) { toast('تم إنشاء مرتجع المشتريات'); overlay.remove(); render(document.getElementById('page-content')); }
          else toast(res.error.message, 'error');
        },
      }, 'حفظ'),
    ]);
  }

  function _renderList(container, purchases) {
    container.innerHTML = '';
    if (purchases.length === 0) {
      container.appendChild(el('p', { class: 'empty-state' }, 'لا توجد مشتريات'));
      return;
    }
    const rows = purchases.map(p => [
      p.number,
      formatDocDate(p),
      p.supplierName || '-',
      formatMoney(p.totalMinor),
      p.status === 'received' ? el('span', { class: 'badge badge-success' }, 'مستلمة')
        : p.status === 'void' ? el('span', { class: 'badge badge-muted' }, 'ملغاة')
        : el('span', { class: 'badge badge-warning' }, p.status),
      el('div', { class: 'row-actions' }, [
        BeeStore.journalView.button(p, { title: 'قيود فاتورة الشراء ' + p.number }),
        p.status === 'void'
          ? null
          : el('button', { class: 'btn btn-sm btn-danger', onclick: () => _voidPurchase(p.id, p.number) }, 'إلغاء'),
      ]),
    ]);
    container.appendChild(el('div', { class: 'table-wrapper' },
      el('table', { class: 'data-table' }, [
        el('thead', {}, el('tr', {}, [
          el('th', {}, 'الرقم'), el('th', {}, 'التاريخ'), el('th', {}, 'المورد'),
          el('th', {}, 'الإجمالي'), el('th', {}, 'الحالة'), el('th', {}, ''),
        ])),
        el('tbody', {}, rows.map(r => el('tr', {}, r.map(c => el('td', {}, c))))),
      ])
    ));
  }

  function _productLabel(product) {
    const name = String(product && product.name || 'منتج');
    const code = String(product && product.itemCode || '').trim();
    return code ? name + ' — ' + code : name;
  }

  function _variantLabel(variant) {
    const dims = [variant && variant.size, variant && variant.color]
      .filter(Boolean).join(' / ');
    return dims || 'افتراضي';
  }

  function _variantOptionLabel(variant) {
    const code = String(variant && variant.itemCode || '').trim();
    const qty = Number(variant && variant.quantity) || 0;
    return _variantLabel(variant) +
      (code ? ' · ' + code : '') +
      ' · متوفر: ' + qty;
  }

  /**
   * v4 R1/R11: purchase entry searches the item catalogue by product name,
   * item code or barcode — not by the size/colour variant list. A product can
   * be created inline with Quick Add and is selected immediately as a line.
   * R11.1: several lines, a size-run matrix for products with variants,
   * supplier quick-add and invoice number, drafts. R11.2: invoice discount
   * and landed costs, margin per line and «تحديث سعر البيع؟» before posting.
   * @param {object} [draft] a saved draft to continue
   */
  function _addPurchase(draft) {
    draft = draft || null;
    const supplierSelect = select([{ value: '', label: 'اختر المورد' }], '');
    function loadSuppliers(selectId) {
      return BeeStore.api.suppliers.list().then(res => {
        supplierSelect.innerHTML = '';
        supplierSelect.appendChild(el('option', { value: '' }, 'اختر المورد'));
        if (res.ok) for (const s of res.data) supplierSelect.appendChild(el('option', { value: s.id }, s.name));
        if (selectId) supplierSelect.value = selectId;
      });
    }
    loadSuppliers(draft && draft.supplierId);
    const newSupplierBtn = el('button', {
      class: 'btn btn-sm btn-secondary', type: 'button',
      onclick: () => _quickAddSupplier(loadSuppliers),
    }, '+ مورد');
    const supplierInvoiceInput = input('text', draft ? draft.supplierInvoiceNo : '', { placeholder: 'رقم فاتورة المورد (اختياري)' });

    const productSearchInput = input('text', '', {
      placeholder: 'ابحث باسم المنتج أو الرمز أو الباركود...',
      autocomplete: 'off',
      'aria-label': 'البحث عن منتج للشراء',
    });
    const productStatus = el('p', { class: 'form-hint', id: 'purchase-product-status' }, 'لم يتم اختيار منتج بعد');
    const productResults = el('div', { class: 'search-results', id: 'purchase-product-results' });
    const newProductBtn = el('button', {
      class: 'btn btn-sm btn-secondary',
      type: 'button',
      onclick: () => _quickAddForPurchase(productSearchInput, selectProduct),
    }, '+ منتج جديد');

    const variantSelect = select([{ value: '', label: 'اختر المنتج أولاً' }], '');
    variantSelect.disabled = true;
    const qtyInput = input('number', '1', { min: 1 });
    const costInput = input('number', '', { min: 0, step: 0.01, placeholder: 'سعر الشراء' });
    const lineDiscountInput = input('number', '', { min: 0, step: 0.01, placeholder: '0.00' });
    const newPriceInput = input('number', '', { min: 0, step: 0.01, placeholder: 'اتركه فارغاً لعدم التغيير' });
    const paymentInput = input('number', '0', { min: 0, step: 0.01, placeholder: 'المدفوع' });
    const dateInput = input('date', draft ? draft.date : BeeStore.dates.today());
    const discountInput = input('number', draft && draft.discountMinor ? (draft.discountMinor / 100).toFixed(2) : '', { min: 0, step: 0.01, placeholder: '0.00' });
    const extraInput = input('number', draft && draft.extraCostsMinor ? (draft.extraCostsMinor / 100).toFixed(2) : '', { min: 0, step: 0.01, placeholder: '0.00' });
    const extraNoteInput = input('text', draft ? draft.extraCostsNote : '', { placeholder: 'شحن، جمارك، تحميل...' });
    const notesInput = input('text', draft ? draft.notes : '', { placeholder: 'ملاحظات' });
    if (draft && draft.payments && draft.payments[0]) paymentInput.value = (draft.payments[0].amountMinor / 100).toFixed(2);

    let selectedProduct = null;
    let selectedVariant = null;
    let variantsById = {};
    let productVariants = [];
    let searchTimer = null;
    let searchToken = 0;
    // True while the entry fields hold an item not yet added as a line.
    let pendingDirty = false;
    // Lines of this invoice: {variantId, label, qty, unitCostMinor, lineDiscountMinor, newPriceMinor, priceMinor}
    const lines = draft ? draft.lines.map(l => ({
      ...l, label: [l.productName, [l.size, l.color].filter(Boolean).join('/')].filter(Boolean).join(' — '),
      priceMinor: null,
    })) : [];
    const linesBox = el('div', { class: 'purchase-lines' });
    const totalsBox = el('div', { class: 'purchase-totals form-hint' });
    const money = (v) => formatMoney(v || 0);

    function applyVariant(variant) {
      selectedVariant = variant || null;
      if (!variant) return;
      pendingDirty = true;
      const cost = Number(variant.costMinor) || 0;
      costInput.value = cost > 0 ? (cost / 100).toFixed(2) : '';
    }

    async function selectProduct(product, preferredVariantId) {
      if (!product) return;
      selectedProduct = product;
      selectedVariant = null;
      variantsById = {};
      productVariants = [];
      productStatus.textContent = 'المنتج المحدد: ' + _productLabel(product);
      productSearchInput.value = product.name || '';
      productResults.innerHTML = '';
      variantSelect.disabled = true;
      variantSelect.innerHTML = '';
      variantSelect.appendChild(el('option', { value: '' }, 'جارٍ تحميل الأصناف...'));

      const res = await BeeStore.api.products.getWithVariants(product.id);
      // A slower request must not overwrite a newer product selection.
      if (selectedProduct !== product) return;
      const variants = res.ok && res.data && Array.isArray(res.data.variants)
        ? res.data.variants.filter(v => v.active !== false)
        : [];
      variantSelect.innerHTML = '';
      if (variants.length === 0) {
        variantSelect.appendChild(el('option', { value: '' }, 'لا توجد أصناف لهذا المنتج'));
        toast('لا توجد أصناف لهذا المنتج. أضف صنفاً من صفحة المنتجات.', 'error');
        return;
      }
      productVariants = variants;
      for (const v of variants) {
        variantsById[v.id] = v;
        variantSelect.appendChild(el('option', { value: v.id }, _variantOptionLabel(v)));
      }
      variantSelect.disabled = false;
      matrixBtn.disabled = variants.length < 2;
      const chosen = variants.find(v => v.id === preferredVariantId) ||
        variants.find(v => v.id === product.defaultVariantId) || variants[0];
      variantSelect.value = chosen.id;
      applyVariant(chosen);
    }

    variantSelect.addEventListener('change', () => {
      applyVariant(variantsById[variantSelect.value]);
    });
    qtyInput.addEventListener('input', () => { if (selectedVariant) pendingDirty = true; });

    function renderProductResults(products) {
      productResults.innerHTML = '';
      if (!products.length) {
        productResults.appendChild(el('p', { class: 'empty-state' }, 'لا توجد منتجات مطابقة.'));
        return;
      }
      for (const p of products) {
        productResults.appendChild(el('button', {
          class: 'search-result-item',
          type: 'button',
          onclick: () => selectProduct(p),
        }, [
          el('span', { class: 'search-result-name' }, p.name || 'منتج'),
          el('span', { class: 'search-result-meta' },
            'الرمز: ' + (p.itemCode || '—') +
            (p.hasVariants ? ' · له أصناف متعددة' : ' · صنف افتراضي')),
        ]));
      }
    }

    async function loadProducts(query) {
      const token = ++searchToken;
      const res = query
        ? await BeeStore.api.products.search(query)
        : await BeeStore.api.products.list();
      if (token !== searchToken) return;
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      const products = res.data
        .filter(p => p && p.active !== false)
        .slice(0, 10);
      renderProductResults(products);
    }

    productSearchInput.addEventListener('input', () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadProducts(productSearchInput.value.trim()), 150);
    });
    productSearchInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = productResults.querySelector('button.search-result-item');
      if (first) first.click();
    });

    const productScanBtn = BeeStore.scanner.scanButton(async (code) => {
      const variant = await BeeStore.scanning.lookupVariant(BeeStore.api, code);
      if (!variant) {
        toast('باركود غير موجود: ' + code, 'error', {
          actionText: 'إضافة منتج',
          duration: 12000,
          onAction: () => _quickAddForPurchase(productSearchInput, selectProduct, code),
        });
        return;
      }
      const productRes = await BeeStore.api.products.get(variant.productId);
      if (!productRes.ok || !productRes.data) {
        toast('تعذّر العثور على المنتج', 'error');
        return;
      }
      await selectProduct(productRes.data, variant.id);
      toast('تم اختيار ' + _productLabel(productRes.data) + ' — ' + _variantLabel(variant));
    }, { label: 'مسح', title: 'مسح منتج المشتريات' });

    function labelFor(variant) {
      return _productLabel(selectedProduct) + ' — ' + _variantLabel(variant);
    }

    function addLine(variant, qty, cost, lineDiscount, newPrice) {
      const existing = lines.find(l => l.variantId === variant.id && l.unitCostMinor === cost);
      if (existing && !lineDiscount && newPrice === null) {
        existing.qty += qty;
      } else {
        lines.push({
          variantId: variant.id, label: labelFor(variant), productName: selectedProduct ? selectedProduct.name : '',
          size: variant.size || '', color: variant.color || '',
          qty, unitCostMinor: cost, lineDiscountMinor: lineDiscount || 0,
          newPriceMinor: newPrice, priceMinor: Number(variant.priceMinor) || 0,
        });
      }
      renderLines();
    }

    // Reads the line-entry fields; returns null when nothing is entered.
    function pendingLine(strict) {
      if (!selectedProduct || !variantSelect.value || !selectedVariant) {
        if (strict) toast('اختر المنتج والصنف', 'error');
        return null;
      }
      const qty = Number(qtyInput.value) || 0;
      if (!Number.isInteger(qty) || qty <= 0) { if (strict) toast('أدخل كمية صحيحة', 'error'); return null; }
      const cost = BeeStore.money.fromMajor(costInput.value);
      if (!(cost >= 0)) { if (strict) toast('أدخل سعر شراء صحيحاً', 'error'); return null; }
      const lineDiscount = BeeStore.money.fromMajor(lineDiscountInput.value);
      const newPrice = String(newPriceInput.value || '').trim() === '' ? null : BeeStore.money.fromMajor(newPriceInput.value);
      return { variant: selectedVariant, qty, cost, lineDiscount, newPrice };
    }

    function takePending(strict) {
      const pending = pendingLine(strict);
      if (!pending) return false;
      addLine(pending.variant, pending.qty, pending.cost, pending.lineDiscount, pending.newPrice);
      qtyInput.value = '1';
      lineDiscountInput.value = '';
      newPriceInput.value = '';
      pendingDirty = false;
      return true;
    }

    const addLineBtn = el('button', {
      class: 'btn btn-sm btn-secondary', type: 'button', onclick: () => takePending(true),
    }, '+ إضافة السطر');

    // v4 R11.1: a whole size run at once — rows = colours, columns = sizes.
    const matrixBtn = el('button', {
      class: 'btn btn-sm btn-info', type: 'button', disabled: true,
      onclick: () => openMatrix(),
    }, 'إدخال المقاسات والألوان');
    function openMatrix() {
      if (productVariants.length < 2) return;
      const sizes = Array.from(new Set(productVariants.map(v => v.size || '—')));
      const colors = Array.from(new Set(productVariants.map(v => v.color || '—')));
      const cell = {};
      const matrixCost = input('number', costInput.value, { min: 0, step: 0.01 });
      const table = el('table', { class: 'data-table size-run' }, [
        el('thead', {}, el('tr', {}, [el('th', {}, 'اللون \\ المقاس')].concat(sizes.map(sz => el('th', {}, sz))))),
        el('tbody', {}, colors.map(color => el('tr', {}, [el('th', {}, color)].concat(sizes.map((size) => {
          const v = productVariants.find(x => (x.size || '—') === size && (x.color || '—') === color);
          if (!v) return el('td', { class: 'cell-sub' }, '—');
          const qi = input('number', '', { min: 0, step: 1, style: 'width:64px', 'aria-label': size + ' ' + color });
          cell[v.id] = qi;
          return el('td', {}, qi);
        }))))),
      ]);
      const { overlay } = BeeStore.dialogs.openDialog('المقاسات والألوان — ' + _productLabel(selectedProduct), [
        el('p', { class: 'form-hint' }, 'اكتب الكمية في كل خانة؛ الخانات الفارغة لا تُضاف.'),
        formField('سعر الشراء للوحدة', matrixCost, true),
        el('div', { class: 'table-wrapper' }, table),
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            const cost = BeeStore.money.fromMajor(matrixCost.value);
            let added = 0;
            for (const v of productVariants) {
              const qi = cell[v.id];
              const qty = qi ? Math.floor(Number(qi.value) || 0) : 0;
              if (qty > 0) { addLine(v, qty, cost, 0, null); added += qty; }
            }
            if (!added) { toast('لم تُدخل أي كمية', 'error'); return; }
            pendingDirty = false;
            toast('أُضيفت ' + added + ' قطعة');
            overlay.remove();
          },
        }, 'إضافة للفاتورة'),
      ], null, { large: true });
    }

    function figures() {
      const gross = lines.map(l => Math.max(0, l.qty * l.unitCostMinor - (l.lineDiscountMinor || 0)));
      const subtotal = gross.reduce((a, b) => a + b, 0);
      const discount = BeeStore.money.fromMajor(discountInput.value);
      const extra = BeeStore.money.fromMajor(extraInput.value);
      const disc = BeeStore.money.allocate(Math.min(discount, subtotal), gross);
      const net = gross.map((v, i) => v - disc[i]);
      const extras = BeeStore.money.allocate(extra, net);
      return {
        subtotal, discount, extra, total: subtotal - Math.min(discount, subtotal) + extra,
        landed: lines.map((l, i) => (l.qty ? Math.round((net[i] + extras[i]) / l.qty) : 0)),
      };
    }

    function renderLines() {
      linesBox.innerHTML = '';
      if (!lines.length) {
        linesBox.appendChild(el('p', { class: 'form-hint' }, 'لا توجد أسطر بعد — اختر المنتج ثم «+ إضافة السطر» أو «حفظ» مباشرة لسطر واحد.'));
        totalsBox.textContent = '';
        return;
      }
      const f = figures();
      linesBox.appendChild(el('div', { class: 'table-wrapper' }, el('table', { class: 'data-table purchase-lines-table' }, [
        el('thead', {}, el('tr', {}, ['الصنف', 'الكمية', 'سعر الشراء', 'خصم البند', 'التكلفة بعد التوزيع',
          'سعر البيع', 'الهامش', ''].map(h => el('th', {}, h)))),
        el('tbody', {}, lines.map((l, i) => {
          const price = l.newPriceMinor != null ? l.newPriceMinor : l.priceMinor;
          const margin = price ? Math.round((price - f.landed[i]) * 1000 / price) / 10 : null;
          return el('tr', {}, [
            el('td', {}, l.label),
            el('td', { class: 'num' }, String(l.qty)),
            el('td', { class: 'num' }, money(l.unitCostMinor)),
            el('td', { class: 'num' }, l.lineDiscountMinor ? money(l.lineDiscountMinor) : '—'),
            el('td', { class: 'num' }, money(f.landed[i])),
            el('td', { class: 'num' }, price == null ? '—' : money(price) + (l.newPriceMinor != null ? ' (جديد)' : '')),
            el('td', { class: 'num' + (margin !== null && margin < 0 ? ' text-danger' : '') }, margin === null ? '—' : margin + '%'),
            el('td', {}, el('button', {
              class: 'btn btn-sm btn-danger', type: 'button',
              onclick: () => { lines.splice(i, 1); renderLines(); },
            }, 'حذف')),
          ]);
        })),
      ])));
      totalsBox.textContent = 'المجموع ' + money(f.subtotal) +
        (f.discount ? ' − خصم ' + money(Math.min(f.discount, f.subtotal)) : '') +
        (f.extra ? ' + تكاليف إضافية ' + money(f.extra) : '') + ' = الإجمالي ' + money(f.total);
    }
    discountInput.addEventListener('input', renderLines);
    extraInput.addEventListener('input', renderLines);

    // Fill missing current prices of draft lines for the margin column.
    if (lines.length) {
      Promise.all(lines.map(l => BeeStore.api.variants.get(l.variantId))).then((rs) => {
        rs.forEach((r, i) => { if (r.ok && r.data) lines[i].priceMinor = Number(r.data.priceMinor) || 0; });
        renderLines();
      });
    }
    renderLines();
    loadProducts('');

    function header() {
      const paid = BeeStore.money.fromMajor(paymentInput.value);
      const supplierName = supplierSelect.selectedIndex > 0 ? supplierSelect.options[supplierSelect.selectedIndex].text : '';
      return {
        date: dateInput.value || BeeStore.dates.today(),
            time: dateInput._backdate ? dateInput._backdate.value() : undefined,
        supplierId: supplierSelect.value || null,
        supplierName,
        supplierInvoiceNo: supplierInvoiceInput.value.trim(),
        notes: notesInput.value.trim(),
        discountMinor: BeeStore.money.fromMajor(discountInput.value),
        extraCostsMinor: BeeStore.money.fromMajor(extraInput.value),
        extraCostsNote: extraNoteInput.value.trim(),
        payments: paid > 0 ? [{ method: 'cash', amountMinor: paid }] : [],
      };
    }

    async function saveDraft() {
      if (pendingDirty && pendingLine(false)) takePending(false);
      const res = await BeeStore.api.purchaseDrafts.save({
        ...header(), id: draft ? draft.id : undefined,
        lines: lines.map(l => ({
          variantId: l.variantId, productName: l.productName, size: l.size, color: l.color,
          qty: l.qty, unitCostMinor: l.unitCostMinor, lineDiscountMinor: l.lineDiscountMinor, newPriceMinor: l.newPriceMinor,
        })),
      });
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      toast('حُفظت المسودة — لا أثر لها على المخزون حتى ترحيلها');
      overlay.remove();
      render(document.getElementById('page-content'));
    }

    async function post() {
      const h = header();
      if (!h.supplierId) { toast('اختر المورد', 'error'); return; }
      // An item still in the entry fields is part of the invoice.
      if (pendingDirty && pendingLine(false)) takePending(true);
      if (!lines.length) { toast('أضف سطراً واحداً على الأقل', 'error'); return; }
      const payload = {
        ...h,
        lines: lines.map(l => ({
          variantId: l.variantId, qty: l.qty, unitCostMinor: l.unitCostMinor,
          lineDiscountMinor: l.lineDiscountMinor, newPriceMinor: l.newPriceMinor,
        })),
      };
      const check = await BeeStore.api.purchases.marginCheck(payload);
      const warnings = check.ok ? check.data.filter(w => w.warning) : [];
      const finish = async () => {
        const res = await BeeStore.api.purchases.create(payload);
        if (!res.ok) { toast(res.error.message, 'error'); return; }
        if (draft) await BeeStore.api.purchaseDrafts.remove(draft.id);
        toast('تم حفظ المشتريات');
        overlay.remove();
        render(document.getElementById('page-content'));
      };
      if (!warnings.length) { await finish(); return; }
      // v4 R11.2: «تحديث سعر البيع؟» — one tap applies the suggested price.
      const choices = warnings.map((w) => {
        const line = lines[w.index];
        const box = el('input', { type: 'checkbox' });
        box.checked = true;
        const priceIn = input('number', (w.suggestedPriceMinor / 100).toFixed(2), { min: 0, step: 0.01, style: 'width:100px' });
        return { w, line, box, priceIn };
      });
      const { overlay: ask } = BeeStore.dialogs.openDialog('تحديث سعر البيع؟', [
        el('p', { class: 'form-hint' }, 'التكلفة الجديدة (بعد الخصم والتكاليف الإضافية) تقترب من سعر البيع أو تتجاوزه. الهامش الأدنى ' +
          (warnings[0].minMarginPercent) + '%.'),
        el('div', { class: 'table-wrapper' }, el('table', { class: 'data-table' }, [
          el('thead', {}, el('tr', {}, ['الصنف', 'التكلفة', 'السعر الحالي', 'الهامش', 'السعر الجديد', 'تطبيق'].map(t => el('th', {}, t)))),
          el('tbody', {}, choices.map(c => el('tr', {}, [
            el('td', {}, c.line.label),
            el('td', { class: 'num' }, money(c.w.landedUnitCostMinor)),
            el('td', { class: 'num' }, money(c.w.priceMinor)),
            el('td', { class: 'num text-danger' }, c.w.marginPercent + '%'),
            el('td', {}, c.priceIn),
            el('td', {}, c.box),
          ]))),
        ])),
        el('div', { class: 'row-actions' }, [
          el('button', {
            class: 'btn btn-primary', type: 'button',
            onclick: async () => {
              for (const c of choices) {
                if (c.box.checked) payload.lines[c.w.index].newPriceMinor = BeeStore.money.fromMajor(c.priceIn.value);
              }
              ask.remove();
              await finish();
            },
          }, 'تطبيق وترحيل'),
          el('button', {
            class: 'btn btn-secondary', type: 'button',
            onclick: async () => { ask.remove(); await finish(); },
          }, 'ترحيل بدون تغيير الأسعار'),
        ]),
      ], null, { large: true });
    }

    const { overlay } = BeeStore.dialogs.openDialog(draft ? 'فاتورة مشتريات (مسودة)' : 'فاتورة مشتريات', [
      formField('التاريخ', dateInput, true),
      // v4 R8: time of a back-dated document (owner).
      (dateInput._backdate = BeeStore.dialogs.backdateTime(dateInput)).field,
      el('div', { class: 'form-group' }, [
        el('label', { class: 'form-label' }, 'المورد *'),
        el('div', { class: 'field-with-action' }, [supplierSelect, newSupplierBtn]),
      ]),
      formField('رقم فاتورة المورد', supplierInvoiceInput),
      el('div', { class: 'form-group' }, [
        el('label', { class: 'form-label' }, 'المنتج *'),
        el('div', { class: 'field-with-action' }, [productSearchInput, productScanBtn, newProductBtn]),
        productStatus,
        productResults,
      ]),
      formField('الصنف / الوحدة', variantSelect, true),
      formField('الكمية', qtyInput, true),
      formField('سعر الشراء', costInput, true),
      formField('خصم البند', lineDiscountInput),
      formField('سعر بيع جديد (اختياري)', newPriceInput),
      el('div', { class: 'row-actions' }, [addLineBtn, matrixBtn]),
      el('h4', {}, 'أسطر الفاتورة'),
      linesBox,
      formField('خصم الفاتورة', discountInput),
      formField('تكاليف إضافية (تدخل في تكلفة المخزون)', extraInput),
      formField('بيان التكاليف الإضافية', extraNoteInput),
      totalsBox,
      formField('المدفوع', paymentInput),
      formField('ملاحظات', notesInput),
      el('div', { class: 'row-actions' }, [
        el('button', { class: 'btn btn-primary', onclick: post }, 'حفظ'),
        el('button', { class: 'btn btn-secondary', type: 'button', onclick: saveDraft }, 'حفظ كمسودة'),
      ]),
    ], null, { large: true });
  }

  /** v4 R11.1: add a supplier without leaving the purchase. */
  function _quickAddSupplier(reload) {
    const nameInput = input('text', '', { placeholder: 'اسم المورد' });
    const phoneInput = input('text', '', { placeholder: 'الجوال (اختياري)' });
    const { overlay } = BeeStore.dialogs.openDialog('مورد جديد', [
      formField('اسم المورد', nameInput, true),
      formField('الجوال', phoneInput),
      el('button', {
        class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const name = nameInput.value.trim();
          if (!name) { toast('اكتب اسم المورد', 'error'); return; }
          const res = await BeeStore.api.suppliers.create({ name, phone: phoneInput.value.trim() });
          if (!res.ok) { toast(res.error.message, 'error'); return; }
          overlay.remove();
          await reload(res.data.id);
          toast('أُضيف المورد واختير');
        },
      }, 'حفظ'),
    ]);
  }

  /** Opens Quick Add from the purchase dialog and selects the new item. */
  function _quickAddForPurchase(searchInput, selectProduct, barcode) {
    const productsPage = BeeStore.pages && BeeStore.pages.products;
    if (!productsPage || typeof productsPage.quickAdd !== 'function') {
      toast('صفحة المنتجات غير متاحة', 'error');
      return;
    }
    if (BeeStore.auth && BeeStore.auth.isCashier()) {
      toast('إضافة منتج جديد تتطلب صلاحية المالك', 'error');
      return;
    }
    productsPage.quickAdd({
      barcode: barcode || '',
      title: 'منتج جديد من فاتورة المشتريات',
      onSaved: async (data) => {
        if (!data || !data.product) return;
        if (searchInput) searchInput.value = data.product.name || '';
        await selectProduct(data.product, data.variant && data.variant.id);
        toast('تمت إضافة المنتج واختياره');
      },
    });
  }

  function _voidPurchase(id, number) {
    confirmDialog('إلغاء الفاتورة', 'هل أنت متأكد من إلغاء ' + number + '؟', async () => {
      const res = await BeeStore.api.purchases.void(id);
      if (res.ok) { toast('تم الإلغاء'); render(document.getElementById('page-content')); }
      else toast(res.error.message, 'error');
    });
  }

  BeeStore.pages = BeeStore.pages || {};
  // `openNew` lets other screens (e.g. a stock increase) start a purchase.
  BeeStore.pages.purchases = { render, openNew: () => _addPurchase() };
  if (typeof module !== 'undefined') module.exports = { render };
})(typeof window !== 'undefined' ? window : globalThis);
