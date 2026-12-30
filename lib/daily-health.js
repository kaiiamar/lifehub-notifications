'use strict';
// Daily health figures saved by Claude from Apple Health and food logs.
// Stored one document per day at users/{userId}/healthDays/{YYYY-MM-DD}.
// They must never go under domains/*: the app refuses to sync when it finds a
// domain it does not know, and it owns the revisions of the ones it does.
const { addDays, daysBetween, londonDateKey, validDateKey } = require('./lifehub-tools.js');

const COLLECTION = 'healthDays';
const WATER_DOMAINS = ['water', 'waterSettings'];
const MAX_SAVE_DAYS = 31;
const MAX_READ_DAYS = 366;
const DEFAULT_READ_DAYS = 31;
const MAX_WORKOUTS = 10;
const FIRST_DATE = '2026-01-01';
// field: [minimum, maximum, decimal places]
const NUMBER_FIELDS = {
  steps: [0, 200000, 0],
  caloriesBurned: [0, 20000, 0],
  caloriesEaten: [0, 20000, 0],
  proteinG: [0, 1000, 1],
  weightKg: [30, 300, 2],
  waterMl: [0, 20000, 0]
};

function round(value, places) {
  const factor = Math.pow(10, places);
  return Math.round(value * factor) / factor;
}

function numberIn(value, limits) {
  return typeof value === 'number' && Number.isFinite(value) && value >= limits[0] && value <= limits[1] ? round(value, limits[2]) : null;
}

function cleanWorkout(workout) {
  const name = String(workout && workout.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
  if (!name) return null;
  return { name: name, minutes: numberIn(workout.minutes, [0, 1440, 0]), calories: numberIn(workout.calories, [0, 20000, 0]) };
}

// Returns { days } ready to merge, or { error }. A bad row rejects the whole
// call, so a save is never half applied.
function prepareDays(input, now) {
  const today = londonDateKey(now);
  if (!Array.isArray(input) || !input.length || input.length > MAX_SAVE_DAYS) return { error: 'days must list 1 to ' + MAX_SAVE_DAYS + ' days' };
  const seen = {};
  const days = [];
  for (const row of input) {
    if (!row || !validDateKey(row.date)) return { error: 'Every day needs a real date in YYYY-MM-DD format' };
    if (row.date > today || row.date < FIRST_DATE) return { error: row.date + ' must be between ' + FIRST_DATE + ' and today' };
    if (seen[row.date]) return { error: row.date + ' is listed twice' };
    seen[row.date] = true;
    const day = { date: row.date };
    for (const field of Object.keys(NUMBER_FIELDS)) {
      if (row[field] === undefined) continue;
      const value = numberIn(row[field], NUMBER_FIELDS[field]);
      if (value === null) return { error: field + ' on ' + row.date + ' must be between ' + NUMBER_FIELDS[field][0] + ' and ' + NUMBER_FIELDS[field][1] };
      day[field] = value;
    }
    if (row.workouts !== undefined) {
      if (!Array.isArray(row.workouts) || row.workouts.length > MAX_WORKOUTS) return { error: 'workouts on ' + row.date + ' must list at most ' + MAX_WORKOUTS };
      day.workouts = row.workouts.map(cleanWorkout);
      if (day.workouts.some(function (workout) { return !workout; })) return { error: 'Every workout on ' + row.date + ' needs a name' };
    }
    if (Object.keys(day).length === 1) return { error: row.date + ' has nothing to save' };
    days.push(day);
  }
  return { days: days };
}

function shapeDay(row) {
  const day = { date: row.date };
  Object.keys(NUMBER_FIELDS).forEach(function (field) { day[field] = numberIn(row[field], NUMBER_FIELDS[field]); });
  day.stepsSavedAt = day.steps !== null && typeof row.stepsSavedAt === 'string' ? row.stepsSavedAt : null;
  day.workouts = Array.isArray(row.workouts) ? row.workouts.map(cleanWorkout).filter(Boolean) : null;
  return day;
}

function readRange(args, now) {
  const input = args || {};
  if (input.from !== undefined && !validDateKey(input.from)) return { error: 'from must be a real date in YYYY-MM-DD format' };
  if (input.to !== undefined && !validDateKey(input.to)) return { error: 'to must be a real date in YYYY-MM-DD format' };
  const to = input.to || londonDateKey(now);
  const from = input.from || addDays(to, -(DEFAULT_READ_DAYS - 1));
  if (from > to) return { error: 'from must be on or before to' };
  if (daysBetween(from, to) + 1 > MAX_READ_DAYS) return { error: 'Ask for at most ' + MAX_READ_DAYS + ' days at a time' };
  return { from: from, to: to };
}

// Water logged in the app, in ml by date. Mirrors waterMlForDate in the app
// (js/daily-basics.js): the log counts glasses of waterSettings.glassMl.
function appWater(domains, range) {
  const log = domains && domains.water;
  const glassMl = Number(domains && domains.waterSettings && domains.waterSettings.glassMl || 250);
  const out = {};
  if (!log || typeof log !== 'object' || Array.isArray(log) || !Number.isFinite(glassMl) || glassMl <= 0) return out;
  Object.keys(log).forEach(function (date) {
    const units = Number(log[date]);
    if (validDateKey(date) && date >= range.from && date <= range.to && Number.isFinite(units) && units > 0) out[date] = Math.round(units * glassMl);
  });
  return out;
}

// appWaterByDate fills in days with no saved waterMl. The two are never added
// together, because the same drink can be in both.
function shapeHistory(rows, range, appWaterByDate) {
  const water = appWaterByDate || {};
  const saw = {};
  rows.forEach(function (row) { if (row) saw[row.date] = true; });
  const waterOnly = Object.keys(water).filter(function (date) { return !saw[date]; }).map(function (date) { return { date: date }; });
  const valid = rows.concat(waterOnly).filter(function (row) { return row && validDateKey(row.date); })
    .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  const saved = valid.map(function (row) { return row.savedAt; }).filter(function (value) { return typeof value === 'string'; }).sort();
  return { from: range.from, to: range.to, savedAt: saved.length ? saved[saved.length - 1] : null, days: valid.map(function (row) {
    const day = shapeDay(row);
    if (day.waterMl === null && water[row.date] !== undefined) day.waterMl = water[row.date];
    return day;
  }) };
}

function healthStore(db, userId) {
  const collection = db.collection('users').doc(userId).collection(COLLECTION);
  return {
    // Merges field by field: a figure that is left out keeps its saved value.
    async save(days, now) {
      const batch = db.batch();
      days.forEach(function (day) {
        const stamp = { savedAt: now.toISOString() };
        if (day.steps !== undefined) stamp.stepsSavedAt = stamp.savedAt;
        batch.set(collection.doc(day.date), Object.assign({}, day, stamp), { merge: true });
      });
      await batch.commit();
    },
    async read(from, to) {
      const snapshot = await collection.where('date', '>=', from).where('date', '<=', to).get();
      return snapshot.docs.map(function (doc) { return doc.data(); });
    }
  };
}

module.exports = { WATER_DOMAINS, appWater, DEFAULT_READ_DAYS, MAX_SAVE_DAYS, MAX_WORKOUTS, NUMBER_FIELDS, healthStore, prepareDays, readRange, shapeHistory };
