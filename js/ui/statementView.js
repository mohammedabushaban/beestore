(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  // v4 R10 (M8): customer / supplier statement as one chronological ledger —
  // التاريخ والوقت | النوع | رقم المستند | البيان | مدين | دائن | الرصيد — with
  // opening and closing rows. «عرض الأصناف تفصيلياً» expands every document
  // into item sub-rows; screen, print and CSV all use the same rows.

  const HEADERS = ['التاريخ والوقت', 'النوع', 'رقم المستند', 'البيان', 'مدين', 'دائن', 'الرصيد'];

  function money(minor) {
    return BeeStore.money.toMajor(Math.round(Number(minor) || 0));
  }

  function when(row) {
    const d = BeeStore.dates;
    return d && d.formatDocDateTime ? d.formatDocDateTime({ date: row.date, time: row.time })
      : (row.date + (row.time ? ' ' + row.time : ''));
  }

  /**
   * Pure: the rows to show. Each is {kind, cells[7], ...}: kind is
   * 'opening' | 'doc' | 'item' | 'closing'. Amount cells are major-unit
   * strings ('' when zero).
   * @param {object} ledger customers.ledger / suppliers.ledger result
   * @param {boolean} detailed expand item sub-rows
   * @returns {object[]}
   */
  function buildRows(ledger, detailed) {
    const out = [];
    const amt = (v) => (Math.round(Number(v) || 0) ? money(v) : '');
    out.push({ kind: 'opening', cells: [ledger.from || '', '', '', 'الرصيد الافتتاحي', '', '', money(ledger.openingMinor)] });
    for (const r of (ledger.rows || [])) {
      out.push({
        kind: 'doc', docId: r.docId, type: r.type,
        cells: [when(r), r.typeLabel || '', r.number || '', r.description || '',
          amt(r.debitMinor), amt(r.creditMinor), money(r.balanceMinor)],
      });
      if (!detailed) continue;
      for (const it of (r.items || [])) {
        const name = it.name + (it.variant ? ' (' + it.variant + ')' : '');
        out.push({
          kind: 'item', docId: r.docId,
          cells: ['', '', it.code || '', '↳ ' + name + ' — ' + it.qty + ' × ' + money(it.unitPriceMinor) +
            ' = ' + money(it.lineTotalMinor), '', '', ''],
        });
      }
    }
    out.push({
      kind: 'closing',
      cells: [ledger.to || '', '', '', 'الرصيد الختامي', money(ledger.debitMinor), money(ledger.creditMinor),
        money(ledger.closingMinor)],
    });
    return out;
  }

  function toCsv(ledger, detailed) {
    const rows = buildRows(ledger, detailed).map(r => r.cells);
    if (BeeStore.csv && BeeStore.csv.toCsv) return BeeStore.csv.toCsv(HEADERS, rows);
    return [HEADERS].concat(rows).map(r => r.join(',')).join('\n');
  }

  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * Pure: printable A4 HTML (honours the item toggle).
   * @param {object} ledger statement ledger
   * @param {boolean} detailed expand items
   * @param {object} [meta] {title, storeName, partyName, phone}
   * @returns {string} full HTML document
   */
  function buildHtml(ledger, detailed, meta) {
    meta = meta || {};
    const rows = buildRows(ledger, detailed).map((r) => {
      const cls = r.kind === 'item' ? ' class="item"' : (r.kind !== 'doc' ? ' class="total"' : '');
      return '<tr' + cls + '>' + r.cells.map((c, i) =>
        '<td' + (i >= 4 ? ' class="num"' : '') + '>' + escapeHtml(c) + '</td>').join('') + '</tr>';
    }).join('');
    const range = (ledger.from || ledger.to)
      ? 'الفترة: ' + escapeHtml(ledger.from || '…') + ' — ' + escapeHtml(ledger.to || '…') : 'كل الحركات';
    return '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
      '<title>' + escapeHtml(meta.title || 'كشف حساب') + '</title><style>' +
      'body{font-family:Tahoma,Arial,sans-serif;margin:16px;color:#111;font-size:12px}' +
      'h1{font-size:18px;margin:0 0 4px}p{margin:2px 0}table{width:100%;border-collapse:collapse;margin-top:10px}' +
      'th,td{border:1px solid #bbb;padding:4px 6px;text-align:right;vertical-align:top}th{background:#f1f5f9}' +
      '.num{text-align:left;white-space:nowrap;font-variant-numeric:tabular-nums}' +
      'tr.item td{color:#475569;font-size:11px;background:#fafafa}tr.total td{font-weight:700;background:#f8fafc}' +
      '@page{size:A4;margin:12mm}</style></head><body>' +
      (meta.storeName ? '<p>' + escapeHtml(meta.storeName) + '</p>' : '') +
      '<h1>' + escapeHtml(meta.title || 'كشف حساب') + '</h1>' +
      (meta.phone ? '<p>الجوال: ' + escapeHtml(meta.phone) + '</p>' : '') +
      '<p>' + range + '</p>' +
      '<table><thead><tr>' + HEADERS.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' +
      rows + '</tbody></table></body></html>';
  }

  /**
   * DOM element: toggle, print, CSV and the ledger table.
   * @param {object} ledger statement ledger
   * @param {object} [meta] {title, fileName, storeName, phone, balanceLabel}
   * @returns {HTMLElement}
   */
  function render(ledger, meta) {
    meta = meta || {};
    const { el, toast } = BeeStore.ui;
    let detailed = false;
    const wrap = el('div', { class: 'statement-view' });
    const tableBox = el('div', { class: 'table-wrapper' });
    const toggle = el('input', { type: 'checkbox', id: 'statement-items-toggle' });
    const draw = () => {
      tableBox.innerHTML = '';
      tableBox.appendChild(el('table', { class: 'data-table statement-table' }, [
        el('thead', {}, el('tr', {}, HEADERS.map(h => el('th', {}, h)))),
        el('tbody', {}, buildRows(ledger, detailed).map(r => el('tr', {
          class: 'statement-' + r.kind,
        }, r.cells.map((c, i) => el('td', { class: i >= 4 ? 'num' : '' }, c))))),
      ]));
    };
    toggle.addEventListener('change', () => { detailed = toggle.checked; draw(); });
    const print = () => {
      const win = window.open('', '_blank');
      if (!win) { toast('يرجى السماح بالنوافذ المنبثقة', 'error'); return; }
      win.document.write(buildHtml(ledger, detailed, meta));
      win.document.close();
      win.focus();
      setTimeout(() => win.print(), 400);
    };
    const csv = () => {
      if (!BeeStore.csv || !BeeStore.csv.downloadCsv) return;
      BeeStore.csv.downloadCsv(toCsv(ledger, detailed), (meta.fileName || 'statement') + '.csv');
    };
    wrap.appendChild(el('div', { class: 'statement-toolbar' }, [
      el('label', { class: 'statement-toggle' }, [toggle, ' عرض الأصناف تفصيلياً']),
      el('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: print }, 'طباعة / PDF'),
      el('button', { class: 'btn btn-sm btn-secondary', type: 'button', onclick: csv }, 'CSV'),
    ]));
    wrap.appendChild(el('p', { class: 'text-lg' },
      (meta.balanceLabel || 'الرصيد') + ': ' + BeeStore.money.format(ledger.closingMinor)));
    wrap.appendChild(tableBox);
    draw();
    return wrap;
  }

  BeeStore.statementView = { HEADERS, buildRows, buildHtml, toCsv, render };
  if (typeof module !== 'undefined') module.exports = BeeStore.statementView;
})(typeof window !== 'undefined' ? window : globalThis);
