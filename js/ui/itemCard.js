(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  // v4 R10 (M8): «بطاقة الصنف / حركة الصنف» — every movement of one variant
  // (opening, purchases, sales, returns, counts, revaluations) with running
  // quantity and value, filterable by period. Shows cost, so owner only.

  function canSee() {
    return !(BeeStore.auth && BeeStore.auth.isCashier && BeeStore.auth.isCashier());
  }

  /** Small «حركة الصنف» button for lists; null for the cashier. */
  function button(variantId, label) {
    if (!canSee() || !variantId) return null;
    return BeeStore.ui.el('button', {
      class: 'btn btn-sm btn-info', type: 'button',
      onclick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); show(variantId); },
    }, label || 'حركة الصنف');
  }

  async function show(variantId) {
    const { el, toast, formatMoney } = BeeStore.ui;
    const { input } = BeeStore.dialogs;
    const fromInput = input('date', '');
    const toInput = input('date', '');
    const body = el('div', { class: 'item-card-body' });
    const { overlay } = BeeStore.dialogs.openDialog('حركة الصنف', [
      el('div', { class: 'filter-row' }, [
        el('label', {}, 'من'), fromInput, el('label', {}, 'إلى'), toInput,
        el('button', { class: 'btn btn-primary', type: 'button', onclick: load }, 'عرض'),
      ]),
      body,
    ], null, { large: true });
    void overlay;
    await load();

    async function load() {
      const res = await BeeStore.api.stock.itemCard(variantId, {
        from: fromInput.value || undefined, to: toInput.value || undefined,
      });
      if (!res.ok) { toast(res.error.message, 'error'); return; }
      const c = res.data;
      if (!c) { body.innerHTML = ''; body.appendChild(el('p', { class: 'empty-state' }, 'الصنف غير موجود')); return; }
      body.innerHTML = '';
      const variantLabel = [c.variant.size, c.variant.color].filter(v => v && v !== '-').join(' / ');
      const name = (c.productName || 'صنف') + (variantLabel ? ' — ' + variantLabel : '');
      body.appendChild(el('div', { class: 'item-card-head' }, [
        el('h4', {}, name),
        el('p', { class: 'form-hint' }, [
          c.variant.itemCode ? 'الرمز ' + c.variant.itemCode : '',
          c.variant.barcode ? 'الباركود ' + c.variant.barcode : '',
          'المخزون الحالي ' + c.variant.quantity,
        ].filter(Boolean).join(' • ')),
      ]));
      const when = (r) => BeeStore.dates.formatDocDateTime({ date: r.date, time: r.time });
      const rows = [];
      if (c.from) {
        rows.push(el('tr', { class: 'statement-opening' }, [
          el('td', {}, c.from), el('td', {}, 'رصيد أول المدة'), el('td', {}, ''),
          el('td', { class: 'num' }, ''), el('td', { class: 'num' }, ''), el('td', { class: 'num' }, ''),
          el('td', { class: 'num' }, String(c.openingQty)), el('td', { class: 'num' }, formatMoney(c.openingValueMinor)),
        ]));
      }
      for (const r of c.rows) {
        rows.push(el('tr', { class: 'item-card-row', 'data-type': r.type }, [
          el('td', { class: 'num' }, when(r)),
          el('td', {}, r.typeLabel + (r.note && !r.document ? ' — ' + r.note : '')),
          el('td', { class: 'num nowrap' }, r.document ? r.document.number : '—'),
          el('td', { class: 'num' }, r.qtyIn ? String(r.qtyIn) : ''),
          el('td', { class: 'num' }, r.qtyOut ? String(r.qtyOut) : ''),
          el('td', { class: 'num' }, formatMoney(r.unitCostMinor)),
          el('td', { class: 'num' }, String(r.runningQty)),
          el('td', { class: 'num' }, formatMoney(r.runningValueMinor)),
        ]));
      }
      rows.push(el('tr', { class: 'statement-closing' }, [
        el('td', {}, c.to || 'حتى الآن'), el('td', {}, 'الرصيد الختامي'), el('td', {}, ''),
        el('td', { class: 'num' }, String(c.qtyInTotal)), el('td', { class: 'num' }, String(c.qtyOutTotal)),
        el('td', { class: 'num' }, ''),
        el('td', { class: 'num' }, String(c.closingQty)), el('td', { class: 'num' }, formatMoney(c.closingValueMinor)),
      ]));
      body.appendChild(el('div', { class: 'table-wrapper' }, el('table', { class: 'data-table item-card-table' }, [
        el('thead', {}, el('tr', {}, ['التاريخ والوقت', 'الحركة', 'المستند', 'وارد', 'صادر',
          'تكلفة الوحدة', 'الرصيد (كمية)', 'القيمة'].map(h => el('th', {}, h)))),
        el('tbody', {}, rows),
      ])));
      if (!c.to && c.closingQty !== c.variant.quantity) {
        body.appendChild(el('p', { class: 'alert alert-warning' },
          'تنبيه: رصيد الحركات (' + c.closingQty + ') لا يساوي المخزون الحالي (' + c.variant.quantity +
          ') — شغّل «إعادة احتساب المخزون» من الصيانة.'));
      }
    }
  }

  BeeStore.itemCard = { show, button };
  if (typeof module !== 'undefined') module.exports = BeeStore.itemCard;
})(typeof window !== 'undefined' ? window : globalThis);
