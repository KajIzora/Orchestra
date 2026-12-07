'use strict';

/*
 * remote_host_timezone.js — the wall-clock timezone of an SSH host, for schedules a REMOTE agent wrote
 * in its own local time (Claude ScheduleWakeup crons "m H * * *", Codex heartbeat RRULEs without a
 * TZID or UTC DTSTART). Evaluating them in the control Mac's zone gives the wrong fire time whenever
 * the hosts' zones differ.
 *
 * Pure helpers (also used with no ssh): zonedWallClock, wallClockToEpochMs, nextDailyFireMs.
 */

// Offsets in use worldwide (minutes east of UTC). Used only when the remote zone is unknown, to
// evaluate every plausible reading of a remote wall-clock schedule.
const PLAUSIBLE_UTC_OFFSETS_MINUTES = Object.freeze([
  ...Array.from({ length: 27 }, (_, i) => (i - 12) * 60),
  -570, -210, -150, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825,
].sort((a, b) => a - b));

/**
 * The readings a remote wall-clock schedule is evaluated under for one resolved host zone. A named
 * zone is exact. A fixed `date +%z` offset (zone '') may be one DST hour stale, so it is evaluated at
 * the offset and +-60 min, and a hold lasts while ANY reading holds (never early; LOW-1).
 */
function timeZoneReadings(tz) {
  if (!tz || typeof tz !== 'object') return [];
  if (tz.zone) return [tz];
  const offset = Number(tz.offset_minutes) || 0;
  return [offset - 60, offset, offset + 60].map((offset_minutes) => ({ offset_minutes }));
}

/** Wall-clock parts of `ms` in tz ({ zone } or { offset_minutes }). */
function zonedWallClock(ms, tz) {
  if (tz && tz.zone) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz.zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms));
    const get = (type) => Number(parts.find((p) => p.type === type)?.value);
    return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
  }
  const d = new Date(ms + (tz?.offset_minutes || 0) * 60000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() };
}

function offsetMinutesAt(ms, tz) {
  if (!tz?.zone) return tz?.offset_minutes || 0;
  const w = zonedWallClock(ms, tz);
  return Math.round((Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000) / 60000);
}

/** The epoch ms of a wall-clock time in tz (month 1-12; overflowing day/hour fields normalize). */
function wallClockToEpochMs({ year, month, day, hour = 0, minute = 0, second = 0 }, tz) {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!tz?.zone) return asUtc - (tz?.offset_minutes || 0) * 60000;
  // Two passes settle the zone offset at the target instant (a DST edge moves it at most once).
  let guess = asUtc - offsetMinutesAt(asUtc, tz) * 60000;
  guess = asUtc - offsetMinutesAt(guess, tz) * 60000;
  return guess;
}

/** Next `hour:minute` (seconds 0) at or after refMs, in tz. */
function nextDailyFireMs(hour, minute, refMs, tz, second = 0) {
  const w = zonedWallClock(refMs, tz);
  let at = wallClockToEpochMs({ year: w.year, month: w.month, day: w.day, hour, minute, second }, tz);
  if (at < refMs) at = wallClockToEpochMs({ year: w.year, month: w.month, day: w.day + 1, hour, minute, second }, tz);
  return at;
}

module.exports = {
  zonedWallClock,
  wallClockToEpochMs,
  nextDailyFireMs,
  offsetMinutesAt,
  PLAUSIBLE_UTC_OFFSETS_MINUTES,
  timeZoneReadings,
};
