'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

process.env.APP_ORIGIN = 'https://app.example.test';
process.env.LIFEHUB_FIREBASE_UID = 'kai-uid';
process.env.LIFEHUB_USER_ID = 'kai';
process.env.KV_REST_API_URL = 'https://redis.example.test';
process.env.KV_REST_API_TOKEN = 'token';

const reads = [];
let rows = [];
let hits = 0;
function stub(id, exports) {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exports };
}
stub('@upstash/redis', { Redis: class { async incr() { return ++hits; } async expire() {} } });
stub(path.join(__dirname, '../lib/firebase.js'), { getFirebaseApp: function () {
  return {
    auth: function () { return { verifyIdToken: async function (token) {
      if (token === 'bad') throw new Error('bad token');
      return { uid: token };
    } }; },
    firestore: function () {
      const query = { where: function (field, op, value) { reads.push([field, op, value]); return query; }, get: async function () {
        if (rows === null) throw new Error('down');
        return { docs: rows.map(function (row) { return { data: function () { return row; } }; }) };
      } };
      return { collection: function (name) { reads.push(name); return { doc: function (id) { reads.push(id); return { collection: function (sub) { reads.push(sub); return query; } }; } }; } };
    }
  };
} });
const handler = require('../api/vapid-key.js');

async function call(options) {
  const input = Object.assign({ method: 'GET', token: 'kai-uid', origin: 'https://app.example.test' }, options);
  const headers = { origin: input.origin };
  if (input.token) headers.authorization = 'Bearer ' + input.token;
  const res = { headers: {}, setHeader: function (k, v) { res.headers[k] = v; }, status: function (code) { res.code = code; return res; }, json: function (body) { res.body = body; return res; }, end: function () { return res; } };
  await handler({ method: input.method, headers: headers, query: input.query || { doc: 'health-days' } }, res);
  return res;
}

test('returns only saved steps and water for the last 31 days, in order', async function () {
  rows = [
    { date: '2026-12-30', steps: 5200, waterMl: 900, weightKg: 70, proteinG: 100, workouts: [{ name: 'Run' }], savedAt: 'x' },
    { date: '2026-12-28', weightKg: 70 },
    { date: '2026-12-29', steps: 9100 }
  ];
  reads.length = 0;
  const res = await call();
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { days: [{ date: '2026-12-29', steps: 9100, waterMl: null }, { date: '2026-12-30', steps: 5200, waterMl: 900 }] });
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(reads.slice(0, 3), ['users', 'kai', 'healthDays']);
  assert.equal((Date.parse(reads[4][2]) - Date.parse(reads[3][2])) / 86400000, 30);
});

test('refuses other people, other sites, other methods and too many reads', async function () {
  reads.length = 0;
  assert.equal((await call({ token: null })).code, 401);
  assert.equal((await call({ token: 'bad' })).code, 401);
  assert.equal((await call({ token: 'someone-else' })).code, 403);
  assert.equal((await call({ origin: 'https://evil.example' })).code, 403);
  assert.equal((await call({ method: 'POST' })).code, 405);
  hits = 60;
  assert.equal((await call()).code, 429);
  assert.deepEqual(reads, []);
  hits = 0;
});

test('a failed read gives no detail away', async function (t) {
  t.mock.method(console, 'error', function () {});
  rows = null;
  const res = await call();
  assert.equal(res.code, 500);
  assert.deepEqual(res.body, { error: 'Server error' });
});

test('the push key keeps working without sign-in, and the function count stays within the limit', async function () {
  process.env.VAPID_PUBLIC_KEY = 'public-key';
  const res = await call({ token: null, query: {} });
  assert.deepEqual([res.code, res.body], [200, { publicKey: 'public-key' }]);
  const rewrite = require('../vercel.json').rewrites.find(function (row) { return row.source === '/api/health-days'; });
  assert.equal(rewrite.destination, '/api/vapid-key?doc=health-days');
  const files = require('fs').readdirSync(path.join(__dirname, '../api'), { recursive: true }).filter(function (name) { return name.endsWith('.js'); });
  assert.ok(files.length <= 12, files.length + ' functions');
});
