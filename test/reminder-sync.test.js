'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scheduleIdFor, syncSchedules } = require('../lib/reminder-sync.js');

const baseUrl = 'https://lifehub-notifications.vercel.app';
const timeZone = 'Europe/London';
const reminders = ['today-v2', 'skincare-am', 'skincare-pm', 'week-reset', 'monthly-reset'].map(function (id) {
  return { id: id, label: id, emoji: '', message: id, enabled: true, schedule: { type: 'daily', time: '07:30' }, startDate: null, endDate: null, timeZone: timeZone };
});

// In-memory QStash with the free plan's limit of 10 schedules.
function fakeQstash(initial) {
  const store = new Map(initial.map(function (item) { return [item.scheduleId, item]; }));
  return { store: store, schedules: {
    list: async function () { return Array.from(store.values()); },
    delete: async function (id) { if (!store.delete(id)) throw new Error('not found'); },
    create: async function (item) {
      if (!store.has(item.scheduleId) && store.size >= 10) {
        throw Object.assign(new Error('Exceeded the maximum number of schedules allowed.'), { status: 412 });
      }
      store.set(item.scheduleId, item);
    }
  } };
}

function sync(qstash, list) {
  return syncSchedules(qstash, { userId: 'uid', reminders: list || reminders, baseUrl: baseUrl, callbackSecret: 's' });
}

function leftovers() {
  const telegram = ['morning', 'midday', 'evening', 'water', 'rut-check', 'weekly-review'].map(function (type) {
    return { scheduleId: 'tg-' + type, destination: baseUrl + '/api/telegram/prompt', body: JSON.stringify({ type: type, __telegram: true }) };
  });
  const oldUser = [1, 2, 3].map(function (n) {
    return { scheduleId: 'old-' + n, destination: 'https://lifehub-notifications-abc123-kaiiamars-projects.vercel.app/api/send-one', body: JSON.stringify({ userId: 'kai', label: 'Old' }) };
  });
  return telegram.concat(oldUser);
}

test('clears Life Hub leftovers that fill the QStash limit and keeps other projects', async function () {
  const other = { scheduleId: 'other', destination: 'https://another-app.example/api/send-one', body: '{"userId":"kai"}' };
  const qstash = fakeQstash(leftovers().concat(other));
  assert.equal(qstash.store.size, 10);
  assert.deepEqual(await sync(qstash), { scheduled: 5, removed: 9 });
  assert.deepEqual(Array.from(qstash.store.keys()).sort(),
    ['other'].concat(reminders.map(function (r) { return scheduleIdFor('uid', r.id); })).sort());
});

test('repeat syncs update in place and drop reminders switched off', async function () {
  const qstash = fakeQstash([]);
  await sync(qstash);
  assert.deepEqual(await sync(qstash), { scheduled: 5, removed: 0 });
  const off = reminders.map(function (r) { return r.id === 'week-reset' ? Object.assign({}, r, { enabled: false }) : r; });
  assert.deepEqual(await sync(qstash, off), { scheduled: 4, removed: 1 });
  assert.equal(qstash.store.has(scheduleIdFor('uid', 'week-reset')), false);
});

test('a failed update leaves the existing reminders scheduled', async function () {
  const qstash = fakeQstash([]);
  await sync(qstash);
  qstash.schedules.create = async function () { throw new Error('down'); };
  await assert.rejects(sync(qstash), /down/);
  assert.equal(qstash.store.size, 5);
});
