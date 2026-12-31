'use strict';
// Daily health figures saved by Claude from Apple Health and food logs.
// Stored one document per day at users/{userId}/healthDays/{YYYY-MM-DD}.
// They must never go under domains/*: the app refuses to sync when it finds a
// domain it does not know, and it owns the revisions of the ones it does.
const { FITNESS_DOMAINS, addDays, completedByDate, daysBetween, londonDateKey, validDateKey } = require('./lifehub-tools.js');

const COLLECTION = 'healthDays';
const APP_DOMAINS = FITNESS_DOMAINS.concat(['metrics', 'water', 'waterSettings']);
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

// What Kai logged in the app, by date: { waterMl, weightKg, workouts }.
// Water mirrors waterMlForDate (js/daily-basics.js): the log counts glasses of
// waterSettings.glassMl. Weight mirrors weightFor (js/tracker.js): the last row
// for a date wins. Only the value is copied, never the row's note.
function appDays(domains, range) {
  const source = domains || {};
  const out = {};
  function put(date, field, value) {
    if (!validDateKey(date) || date < range.from || date > range.to) return;
    (out[date] = out[date] || {})[field] = value;
  }
  const glassMl = Number(source.waterSettings && source.waterSettings.glassMl || 250);
  if (source.water && !Array.isArray(source.water) && Number.isFinite(glassMl) && glassMl > 0) {
    Object.keys(source.water).forEach(function (date) {
      const units = Number(source.water[date]);
      if (Number.isFinite(units) && units > 0) put(date, 'waterMl', Math.round(units * glassMl));
    });
  }
  const weights = source.metrics && Array.isArray(source.metrics.weight) ? source.metrics.weight : [];
  weights.forEach(function (row) {
    const value = row ? numberIn(Number(row.value), NUMBER_FIELDS.weightKg) : null;
    if (value !== null) put(row.date, 'weightKg', value);
  });
  completedByDate(source, range.from, range.to).forEach(function (entry) {
    put(entry.date, 'workouts', entry.names.map(function (name) { return { name: name, minutes: null, calories: null }; }));
  });
  return out;
}

// Weight and workouts: what was logged in the app wins, and a saved figure
// fills the gaps. Water: the saved Apple Health total wins, and the app's log
// fills the gaps. Sources are never added together.
function shapeHistory(rows, range, app) {
  const logged = app || {};
  const byDate = {};
  rows.forEach(function (row) { if (row && validDateKey(row.date)) byDate[row.date] = row; });
  const dates = Object.keys(Object.assign({}, logged, byDate)).sort();
  const saved = Object.keys(byDate).map(function (date) { return byDate[date].savedAt; }).filter(function (value) { return typeof value === 'string'; }).sort();
  return {
    from: range.from, to: range.to, savedAt: saved.length ? saved[saved.length - 1] : null,
    days: dates.map(function (date) {
      const day = shapeDay(byDate[date] || { date: date });
      const own = logged[date] || {};
      if (own.weightKg !== undefined) day.weightKg = own.weightKg;
      if (own.workouts !== undefined) day.workouts = own.workouts;
      if (day.waterMl === null && own.waterMl !== undefined) day.waterMl = own.waterMl;
      return day;
    })
  };
}

// The steps and water the app copies into its own log. Nothing else is sent to the browser.
function appHealthDays(rows) {
  return rows.map(shapeDay).filter(function (day) { return day.steps !== null || day.waterMl !== null; })
    .map(function (day) { return { date: day.date, steps: day.steps, waterMl: day.waterMl }; })
    .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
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

module.exports = { APP_DOMAINS, appDays, appHealthDays, DEFAULT_READ_DAYS, MAX_SAVE_DAYS, MAX_WORKOUTS, NUMBER_FIELDS, healthStore, prepareDays, readRange, shapeHistory };
