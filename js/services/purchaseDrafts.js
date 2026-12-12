(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  /**
   * v4 R11.1: purchase drafts («مسودات المشتريات»). A long purchase can be
   * saved half-entered on a phone and posted later. Like held POS invoices,
   * drafts are device-local working state: they live in localStorage and
   * never touch stock, the journal, supplier balances, backups or reports
   * until they are posted through PurchasesService.create().
   */
  const KEY = 'beestore.purchaseDrafts.v1';
  const MAX_DRAFTS = 30;

  function storage() {
    try { return root.localStorage || null; } catch (e) { return null; }
  }

  function read() {
    const store = storage();
    if (!store) return [];
    try {
      const parsed = JSON.parse(store.getItem(KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter(d => d && d.id) : [];
    } catch (e) {
      return [];
    }
  }

  function write(list) {
    const store = storage();
    if (!store) {
      throw BeeStore.errors.err('STORAGE', 'تعذر الوصول إلى التخزين المحلي. تأكد من السماح بالحفظ في المتصفح.');
    }
    store.setItem(KEY, JSON.stringify(list));
  }

  const minor = (v) => Math.max(0, BeeStore.money.roundMinor(v || 0));

  function normalize(draft, previous) {
    const lines = (draft.lines || []).filter(l => l && l.variantId).map(l => ({
      variantId: String(l.variantId),
      productName: String(l.productName || ''),
      size: String(l.size || ''),
      color: String(l.color || ''),
      qty: Math.max(0, Math.floor(Number(l.qty) || 0)),
      unitCostMinor: minor(l.unitCostMinor),
      lineDiscountMinor: minor(l.lineDiscountMinor),
      newPriceMinor: l.newPriceMinor === null || l.newPriceMinor === undefined || l.newPriceMinor === ''
        ? null : minor(l.newPriceMinor),
    }));
    if (lines.length === 0 && !draft.supplierId) {
      throw BeeStore.errors.err('VALIDATION', 'لا يمكن حفظ مسودة فارغة');
    }
    const now = BeeStore.dates.now();
    const value = lines.reduce((sum, l) => sum + l.qty * l.unitCostMinor - l.lineDiscountMinor, 0);
    return {
      id: String(draft.id || '') || BeeStore.ids.randomId('pdraft'),
      createdAt: (previous && previous.createdAt) || now,
      updatedAt: now,
      date: String(draft.date || '') || BeeStore.dates.today(),
      time: String(draft.time || ''),
      supplierId: draft.supplierId ? String(draft.supplierId) : null,
      supplierName: String(draft.supplierName || ''),
      supplierInvoiceNo: String(draft.supplierInvoiceNo || ''),
      notes: String(draft.notes || ''),
      discountMinor: minor(draft.discountMinor),
      extraCostsMinor: minor(draft.extraCostsMinor),
      extraCostsNote: String(draft.extraCostsNote || ''),
      payments: (draft.payments || []).filter(p => p && minor(p.amountMinor) > 0)
        .map(p => ({ method: String(p.method || 'cash'), amountMinor: minor(p.amountMinor) })),
      lines,
      lineCount: lines.length,
      totalMinor: Math.max(0, value - minor(draft.discountMinor) + minor(draft.extraCostsMinor)),
    };
  }

  const purchaseDrafts = {
    /** @returns {object[]} drafts, newest first */
    list() {
      return read().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },
    get(id) {
      return read().find(d => d.id === id) || null;
    },
    /** Saves (creates or replaces) a draft. @returns {object} stored draft */
    save(draft) {
      const list = read();
      const previous = draft && draft.id ? list.find(d => d.id === draft.id) : null;
      const stored = normalize(draft || {}, previous);
      const rest = list.filter(d => d.id !== stored.id);
      if (!previous && rest.length >= MAX_DRAFTS) {
        throw BeeStore.errors.err('VALIDATION', 'وصلت للحد الأقصى من المسودات (' + MAX_DRAFTS + ') — رحّل أو احذف بعضها');
      }
      write([stored].concat(rest));
      return stored;
    },
    remove(id) {
      write(read().filter(d => d.id !== id));
      return true;
    },
    /**
     * Posts a draft as a real purchase, then removes the draft. If posting
     * fails the draft stays untouched.
     * @param {string} id draft id
     * @returns {Promise<object>} the created purchase
     */
    async post(id) {
      const draft = this.get(id);
      if (!draft) throw BeeStore.errors.err('NOT_FOUND', 'المسودة غير موجودة');
      const purchase = await BeeStore.purchases.create({
        date: draft.date, time: draft.time || undefined,
        supplierId: draft.supplierId, supplierName: draft.supplierName,
        supplierInvoiceNo: draft.supplierInvoiceNo, notes: draft.notes,
        discountMinor: draft.discountMinor, extraCostsMinor: draft.extraCostsMinor,
        extraCostsNote: draft.extraCostsNote, payments: draft.payments,
        lines: draft.lines.map(l => ({
          variantId: l.variantId, qty: l.qty, unitCostMinor: l.unitCostMinor,
          lineDiscountMinor: l.lineDiscountMinor, newPriceMinor: l.newPriceMinor,
        })),
      });
      this.remove(id);
      return purchase;
    },
  };

  BeeStore.purchaseDrafts = purchaseDrafts;
  if (typeof module !== 'undefined') module.exports = purchaseDrafts;
})(typeof window !== 'undefined' ? window : globalThis);
