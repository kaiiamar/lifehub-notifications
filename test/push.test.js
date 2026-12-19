'use strict';

// Push subscriptions per device, legacy `sub:<uid>` migration, pruning,
// retired reminders and the unchanged browser checks on /api/subscribe.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const UID = 'kai-uid';
Object.assign(process.env, {
  APP_ORIGIN: 'https://kaiiamar.github.io, https://life-hub-omega-self.vercel.app',
  LIFEHUB_FIREBASE_UID: UID,
  KV_REST_API_URL: 'https://redis.example.test',
  KV_REST_API_TOKEN: 'redis-token',
  QSTASH_CALLBACK_SECRET: 'callback-secret',
  QSTASH_TOKEN: 'qstash-token',
  APP_URL: 'https://backend.example.test',
  VAPID_PUBLIC_KEY: 'public',
  VAPID_PRIVATE_KEY: 'private',
  VAPID_EMAIL: 'mailto:test@example.test'
});

const store = new Map();
const fakeRedis = {
  async get(key) { return store.has(key) ? store.get(key) : null; },
  async set(key, value, options) {
    if (options && options.nx && store.has(key)) return null;
    store.set(key, value);
    return 'OK';
  },
  async del(key) { return store.delete(key) ? 1 : 0; },
  async incr(key) { const next = (store.get(key) || 0) + 1; store.set(key, next); return next; },
  async expire() { return 1; },
  async hgetall(key) {
    const hash = store.get(key);
    if (!hash || !hash.size) return null;
    // Upstash returns JSON values already parsed.
    return Object.fromEntries(Array.from(hash, function (entry) { return [entry[0], JSON.parse(entry[1])]; }));
  },
  async hset(key, fields) {
    const hash = store.get(key) || new Map();
    Object.keys(fields).forEach(function (field) { hash.set(field, fields[field]); });
    store.set(key, hash);
    return Object.keys(fields).length;
  },
  async hsetnx(key, field, value) {
    const hash = store.get(key) || new Map();
    if (hash.has(field)) return 0;
    hash.set(field, value);
    store.set(key, hash);
    return 1;
  },
  async hdel(key, ...fields) {
    const hash = store.get(key);
    if (!hash) return 0;
    let removed = 0;
    fields.forEach(function (field) { if (hash.delete(field)) removed++; });
    return removed;
  }
};
const schedules = { created: [], deleted: [], existing: [] };

function stub(request, exportsValue) {
  const filename = require.resolve(request);
  require.cache[filename] = { id: filename, filename: filename, loaded: true, exports: exportsValue };
}
stub('@upstash/redis', { Redis: function Redis() { return fakeRedis; } });
stub('@upstash/qstash', { Client: function Client() {
  return { schedules: {
    async list() { return schedules.existing; },
    async delete(id) { schedules.deleted.push(id); },
    async create(options) { schedules.created.push(options); }
  } };
} });
stub(path.join(__dirname, '../lib/firebase.js'), { getFirebaseApp: function () {
  return { auth: function () { return { async verifyIdToken(token) {
    if (token === 'good-token') return { uid: UID };
    if (token === 'other-token') return { uid: 'someone-else' };
    throw new Error('bad token');
  } }; } };
} });

const webpush = require('web-push');
const sent = [];
const failures = new Map();
webpush.setVapidDetails = function () {};
webpush.sendNotification = async function (subscription, payload) {
  if (failures.has(subscription.endpoint)) {
    const error = new Error('push failed');
    error.statusCode = failures.get(subscription.endpoint);
    throw error;
  }
  sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
};

const subscribe = require('../api/subscribe.js');
const sendOne = require('../api/send-one.js');
const reminders = require('../api/reminders.js');
const subs = require('../lib/push-subscriptions.js');

function device(name) {
  return { endpoint: 'https://push.example.test/' + name, keys: { p256dh: 'p256-' + name, auth: 'auth-' + name } };
}
function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    json(body) { this.body = body; return this; },
    end() { return this; }
  };
}
async function call(handler, req) {
  const res = mockRes();
  await handler(Object.assign({ headers: {}, body: {} }, req), res);
  return res;
}
function subscribeReq(sub, overrides) {
  return Object.assign({
    method: 'POST',
    headers: { origin: 'https://kaiiamar.github.io', authorization: 'Bearer good-token' },
    body: { subscription: sub }
  }, overrides);
}
function sendReq(id, overrides) {
  return Object.assign({
    method: 'POST',
    headers: { authorization: 'Bearer callback-secret' },
    body: { userId: UID, id: id, label: 'Evening skincare', emoji: '🌙', message: 'Evening skincare.',
      schedule: { type: 'daily', time: '22:00' }, startDate: null, endDate: null, timeZone: 'Europe/London' }
  }, overrides);
}
function storedEndpoints() {
  const hash = store.get(subs.hashKey(UID));
  return hash ? Array.from(hash.values(), function (value) { return JSON.parse(value).endpoint; }).sort() : [];
}
function dedupeKeys() {
  return Array.from(store.keys()).filter(function (key) { return key.startsWith('reminder-fired:'); });
}
function reset() {
  store.clear(); sent.length = 0; failures.clear();
  schedules.created.length = 0; schedules.deleted.length = 0; schedules.existing = [];
}

test('a v94-era sub:<uid> device keeps receiving pushes with no action', async function () {
  reset();
  store.set(subs.legacyKey(UID), JSON.stringify(device('iphone')));
  const res = await call(sendOne, sendReq('skincare-pm'));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(sent.map(function (item) { return item.endpoint; }), [device('iphone').endpoint]);
});

test('subscribe stores each device, migrates the legacy device and mirrors the latest', async function () {
  reset();
  store.set(subs.legacyKey(UID), JSON.stringify(device('iphone')));
  const first = await call(subscribe, subscribeReq(device('laptop')));
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.body, { ok: true, devices: 2 });
  assert.deepEqual(storedEndpoints(), [device('iphone').endpoint, device('laptop').endpoint]);
  assert.equal(JSON.parse(store.get(subs.legacyKey(UID))).endpoint, device('laptop').endpoint);

  const again = await call(subscribe, subscribeReq(device('iphone'), {
    headers: { origin: 'https://life-hub-omega-self.vercel.app', authorization: 'Bearer good-token' }
  }));
  assert.deepEqual(again.body, { ok: true, devices: 2 });
  assert.equal(again.headers['access-control-allow-origin'], 'https://life-hub-omega-self.vercel.app');
});

test('subscribe keeps at most the 10 most recently refreshed devices', async function () {
  reset();
  for (let i = 0; i < 11; i++) {
    await subs.saveSubscription(fakeRedis, UID, device('d' + i), 1000 + i);
  }
  const endpoints = storedEndpoints();
  assert.equal(endpoints.length, subs.MAX_SUBSCRIPTIONS);
  assert.equal(endpoints.indexOf(device('d0').endpoint), -1);
});

test('subscribe auth, CORS, UID binding, validation and rate limit are unchanged', async function () {
  reset();
  const cases = [
    [subscribeReq(device('a'), { headers: { origin: 'https://evil.example', authorization: 'Bearer good-token' } }), 403, 'Origin not allowed'],
    [subscribeReq(device('a'), { headers: { origin: 'https://kaiiamar.github.io' } }), 401, 'Authentication required'],
    [subscribeReq(device('a'), { headers: { origin: 'https://kaiiamar.github.io', authorization: 'Bearer junk' } }), 401, 'Invalid or expired token'],
    [subscribeReq(device('a'), { headers: { origin: 'https://kaiiamar.github.io', authorization: 'Bearer other-token' } }), 403, 'Forbidden'],
    [subscribeReq({ endpoint: 'http://push.example.test/a', keys: device('a').keys }), 400, 'Invalid push subscription endpoint'],
    [subscribeReq({ endpoint: device('a').endpoint, keys: { p256dh: 'x' } }), 400, 'Invalid push subscription keys'],
    [subscribeReq(device('a'), { method: 'GET' }), 405, 'Method not allowed']
  ];
  for (const item of cases) {
    const res = await call(subscribe, item[0]);
    assert.equal(res.statusCode, item[1], item[2]);
    assert.deepEqual(res.body, { error: item[2] });
  }
  assert.deepEqual(storedEndpoints(), []);
  assert.equal(store.has(subs.legacyKey(UID)), false);

  const preflight = await call(subscribe, { method: 'OPTIONS', headers: { origin: 'https://life-hub-omega-self.vercel.app' } });
  assert.equal(preflight.statusCode, 204);

  // The two 400s above passed auth, so 2 of the 10/hour are used.
  const statuses = [];
  for (let i = 0; i < 9; i++) statuses.push((await call(subscribe, subscribeReq(device('r' + i)))).statusCode);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 429]);
});

test('send-one sends to every device, prunes 404/410 and keeps one claim per reminder and date', async function () {
  reset();
  store.set(subs.legacyKey(UID), JSON.stringify(device('gone-legacy')));
  await subs.saveSubscription(fakeRedis, UID, device('iphone'), 1);
  await subs.saveSubscription(fakeRedis, UID, device('laptop'), 2);
  await subs.saveSubscription(fakeRedis, UID, device('old'), 3);
  failures.set(device('old').endpoint, 410);
  failures.set(device('gone-legacy').endpoint, 404);

  const res = await call(sendOne, sendReq('skincare-pm'));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, sent: 2, pruned: 2, failed: 0 });
  assert.deepEqual(sent.map(function (item) { return item.endpoint; }).sort(), [device('iphone').endpoint, device('laptop').endpoint]);
  assert.deepEqual(storedEndpoints(), [device('iphone').endpoint, device('laptop').endpoint]);
  // The legacy mirror points at the last saved device (old), which was pruned.
  assert.equal(store.has(subs.legacyKey(UID)), false);

  const payload = sent[0].payload;
  assert.equal(payload.icon, 'icon-192.jpg');
  assert.doesNotMatch(JSON.stringify(payload), /Life-Hub/);
  assert.match(payload.tag, /^skincare-pm:\d{4}-\d{2}-\d{2}$/);
  assert.equal(dedupeKeys().length, 1);
  assert.match(dedupeKeys()[0], new RegExp('^reminder-fired:' + UID + ':skincare-pm:' + payload.tag.split(':')[1] + '$'));

  const repeat = await call(sendOne, sendReq('skincare-pm'));
  assert.deepEqual(repeat.body, { ok: true, deduplicated: true });
  assert.equal(sent.length, 2);
});

test('send-one releases the claim when no device received the push', async function () {
  reset();
  await subs.saveSubscription(fakeRedis, UID, device('iphone'), 1);
  failures.set(device('iphone').endpoint, 500);
  const res = await call(sendOne, sendReq('skincare-pm'));
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Push failed' });
  assert.deepEqual(dedupeKeys(), []);
  assert.deepEqual(storedEndpoints(), [device('iphone').endpoint]);

  reset();
  const none = await call(sendOne, sendReq('skincare-pm'));
  assert.equal(none.statusCode, 404);
  assert.deepEqual(dedupeKeys(), []);
});

test('retired reminders are never sent or scheduled', async function () {
  reset();
  await subs.saveSubscription(fakeRedis, UID, device('iphone'), 1);
  for (const id of ['morning', 'aws-study']) {
    const res = await call(sendOne, sendReq(id));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, skipped: true, retired: true });
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(dedupeKeys(), []);

  const unauthenticated = await call(sendOne, sendReq('morning', { headers: {} }));
  assert.equal(unauthenticated.statusCode, 401);

  schedules.existing = [{ scheduleId: 'old-morning', body: JSON.stringify({ userId: UID, id: 'morning' }) }];
  const sync = await call(reminders, {
    method: 'POST',
    headers: { origin: 'https://kaiiamar.github.io', authorization: 'Bearer good-token' },
    body: { timeZone: 'Europe/London', reminders: [
      { id: 'aws-study', label: 'AWS study', message: 'Study.', enabled: true, schedule: { type: 'daily', time: '14:00' } },
      { id: 'skincare-pm', label: 'Evening skincare', message: 'Evening skincare.', enabled: true, schedule: { type: 'daily', time: '22:00' } }
    ] }
  });
  assert.equal(sync.statusCode, 200);
  assert.deepEqual(sync.body, { ok: true, scheduled: 1 });
  assert.deepEqual(schedules.deleted, ['old-morning']);
  assert.deepEqual(schedules.created.map(function (item) { return JSON.parse(item.body).id; }), ['skincare-pm']);
});
