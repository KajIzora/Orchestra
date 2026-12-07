'use strict';

/**
 * Pure: a glog local wall time (month, day, h, m, s, µs) as epoch µs, with the year that puts it nearest `refUs`
 * (the turn's own USER_INPUT time), or null when the wall time does not exist or is ambiguous in the host zone.
 */
function glogLocalUs([mo, d, h, mi, s, us], refUs) {
  const ref = new Date(Math.floor(refUs / 1000));
  if (!Number.isFinite(ref.getTime())) return null;
  // The year nearest the reference first (a Dec 31 line against a Jan 1 turn), then that one wall time is checked.
  const year = [ref.getFullYear() - 1, ref.getFullYear(), ref.getFullYear() + 1]
    .map(y => [y, Math.abs(new Date(y, mo - 1, d, h, mi, s).getTime() - refUs / 1000)]).sort((a, b) => a[1] - b[1])[0][0];
  const ms = new Date(year, mo - 1, d, h, mi, s, Math.floor(us / 1000)).getTime();
  const back = new Date(ms);
  // A wall time skipped by a DST change normalizes to another one: refused.
  if (!Number.isFinite(ms) || back.getMonth() !== mo - 1 || back.getDate() !== d || back.getHours() !== h || back.getMinutes() !== mi || back.getSeconds() !== s) return null;
  // The same wall time an hour away (a repeated DST hour) is ambiguous: refused.
  const same = t => { const x = new Date(t); return x.getFullYear() === year && x.getMonth() === mo - 1 && x.getDate() === d && x.getHours() === h && x.getMinutes() === mi; };
  if (same(ms - 3600e3) || same(ms + 3600e3)) return null;
  return ms * 1000 + (us % 1000);
}

module.exports = { glogLocalUs };
