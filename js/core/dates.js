(function (root) {
  'use strict';
  const BeeStore = root.BeeStore || (root.BeeStore = {});

  function pad(n) { return String(n).padStart(2, '0'); }

  // Injectable clock for tests (v2 §2): setClock(() => '2026-10-14').
  // Production default is null → real local date.
  let _clockFn = null;
  function setClock(fn) { _clockFn = fn || null; }
  function resetClock() { _clockFn = null; }

  /**
   * Today's business date as local YYYY-MM-DD (v2 §2). Uses local date
   * parts — never toISOString() (UTC shifts the day near midnight).
   * @returns {string} e.g. '2026-10-14' (or the injected clock value)
   */
  function today() {
    if (_clockFn) return _clockFn();
    const d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function now() { return new Date().toISOString(); }

  function nowTime() {
    const d = new Date();
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function parseDate(str) {
    if (!str) return null;
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  }

  function formatDate(str) {
    if (!str) return '';
    const d = parseDate(str);
    if (!d) return str;
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    const d = parseDate(iso);
    if (!d) return iso;
    return formatDate(iso) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // v4 R8: every record shows date + time. `time` is the stored local
  // HH:mm[:ss]; older records fall back to `createdAt` only when it falls on
  // the same business date (imported or migrated rows would otherwise show
  // the import time). Time never decides which day a record belongs to.
  let timeFormat = '12h';

  function setTimeFormat(fmt) {
    timeFormat = fmt === '24h' ? '24h' : '12h';
  }

  function getTimeFormat() { return timeFormat; }

  function formatTime(hhmm, fmt) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
    if (!m) return '';
    const h = Number(m[1]);
    if ((fmt || timeFormat) === '24h') return pad(h) + ':' + m[2];
    const suffix = h < 12 ? 'ص' : 'م';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return h12 + ':' + m[2] + ' ' + suffix;
  }

  function docTime(doc, dateField) {
    if (!doc) return '';
    const businessDate = doc[dateField || 'date'];
    if (doc.time && /^\d{1,2}:\d{2}/.test(String(doc.time))) return String(doc.time).slice(0, 5);
    const created = doc.createdAt ? parseDate(doc.createdAt) : null;
    if (!created) return '';
    const localDate = created.getFullYear() + '-' + pad(created.getMonth() + 1) + '-' + pad(created.getDate());
    if (businessDate && String(businessDate).slice(0, 10) !== localDate) return '';
    return pad(created.getHours()) + ':' + pad(created.getMinutes());
  }

  function formatDocDateTime(doc, dateField) {
    if (!doc) return '';
    const date = formatDate(doc[dateField || 'date']);
    const t = formatTime(docTime(doc, dateField));
    return t ? date + ' ' + t : date;
  }

  function monthKey(dateStr) { return (dateStr || today()).slice(0, 7); }

  // v2 §2: month helpers. Month keys are 'YYYY-MM' calendar months.
  // Pure string arithmetic — never Date objects (no timezone pitfalls).
  function monthOf(dateStr) {
    const s = String(dateStr || today());
    if (!/^\d{4}-\d{2}-\d{2}/.test(s)) throw new Error('Invalid date: ' + dateStr);
    return s.slice(0, 7);
  }

  function daysInMonth(year, month) {
    if (typeof year === 'string' && month === undefined) {
      const m = year.match(/^(\d{4})-(\d{2})$/);
      if (!m) throw new Error('Invalid month: ' + year);
      return new Date(Number(m[1]), Number(m[2]), 0).getDate();
    }
    return new Date(year, month, 0).getDate();
  }

  /**
   * First/last day of a calendar month (leap-year and Dec→Jan safe).
   * @param {string} month 'YYYY-MM'
   * @returns {{from:string,to:string}} inclusive day bounds
   * @throws {Error} on malformed month
   */
  function monthRange(month) {
    const m = String(month).match(/^(\d{4})-(\d{2})$/);
    if (!m) throw new Error('Invalid month: ' + month);
    const dim = daysInMonth(month);
    return { from: month + '-01', to: month + '-' + pad(dim) };
  }

  function isSameMonth(a, b) { return monthOf(a) === monthOf(b); }

  // -1 if a<b, 0 if equal, 1 if a>b. Works for dates and month keys.
  function compare(a, b) {
    const sa = String(a), sb = String(b);
    if (sa === sb) return 0;
    return sa < sb ? -1 : 1;
  }

  /**
   * v4 R8: chronological order of documents — business date, then time,
   * then creation, then number. Time never moves a document to another day.
   * Use `compareDocsDesc` for newest-first lists.
   */
  function compareDocs(a, b) {
    return String((a && a.date) || '').localeCompare(String((b && b.date) || '')) ||
      String((a && a.time) || '').localeCompare(String((b && b.time) || '')) ||
      String((a && a.createdAt) || '').localeCompare(String((b && b.createdAt) || '')) ||
      String((a && a.number) || '').localeCompare(String((b && b.number) || ''));
  }
  function compareDocsDesc(a, b) { return compareDocs(b, a); }

  function addDays(dateStr, days) {
    const d = parseDate(dateStr);
    if (!d) return dateStr;
    d.setDate(d.getDate() + days);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function addMonths(input, count) {
    // Month-key arithmetic (v2 §2): pure string math, Dec→Jan rollover safe.
    const mk = String(input).match(/^(\d{4})-(\d{2})$/);
    if (mk) {
      let y = Number(mk[1]);
      let m = Number(mk[2]) + Number(count || 0);
      y += Math.floor((m - 1) / 12);
      m = (((m - 1) % 12) + 12) % 12 + 1;
      return y + '-' + pad(m);
    }
    // Legacy full-date behavior (installment schedules).
    const d = parseDate(input);
    if (!d) return input;
    const day = d.getDate();
    d.setMonth(d.getMonth() + count);
    if (d.getDate() < day) d.setDate(0);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function startOfMonth(dateStr) { return (dateStr || today()).slice(0, 7) + '-01'; }

  function endOfMonth(dateStr) {
    const ym = (dateStr || today()).slice(0, 7);
    const [y, m] = ym.split('-').map(Number);
    return ym + '-' + pad(daysInMonth(y, m));
  }

  function diffDays(a, b) {
    const da = parseDate(a), db = parseDate(b);
    if (!da || !db) return 0;
    return Math.round((db - da) / 86400000);
  }

  BeeStore.dates = {
    pad, today, now, nowTime, parseDate, formatDate, formatDateTime,
    setTimeFormat, getTimeFormat, formatTime, docTime, formatDocDateTime,
    monthKey, daysInMonth, addDays, addMonths, startOfMonth, endOfMonth, diffDays,
    compareDocs, compareDocsDesc,
    monthOf, monthRange, isSameMonth, compare, setClock, resetClock,
  };
  if (typeof module !== 'undefined') module.exports = BeeStore.dates;
})(typeof window !== 'undefined' ? window : globalThis);
