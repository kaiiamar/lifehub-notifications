'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');

process.env.MCP_ISSUER = 'https://lifehub.example.test';
process.env.LIFEHUB_FIREBASE_UID = 'kai-uid';

const oauth = require('../lib/oauth.js');
const tools = require('../lib/lifehub-tools.js');
const health = require('../lib/daily-health.js');
const mcp = require('../api/mcp.js');
const register = require('../api/oauth/register.js');

function fakeRedis(clock) {
  const store = new Map();
  const sets = [];
  function live(key) {
    const item = store.get(key);
    if (!item) return null;
    if (item.expiresAt !== null && clock.now >= item.expiresAt) { store.delete(key); return null; }
    return item;
  }
  return {
    store: store,
    sets: sets,
    async get(key) { const item = live(key); return item ? item.value : null; },
    async getdel(key) { const item = live(key); store.delete(key); return item ? item.value : null; },
    async set(key, value, options) {
      sets.push({ key: key, options: options });
      store.set(key, { value: value, expiresAt: options && options.ex ? clock.now + options.ex * 1000 : null });
      return 'OK';
    }
  };
}

// Just enough Firestore for healthDays: merge writes in a batch and a date range query.
function fakeFirestore() {
  const docs = new Map();
  function query(path, filters) {
    return {
      where(field, op, value) { return query(path, filters.concat([[field, op, value]])); },
      async get() {
        const rows = Array.from(docs.entries()).filter(function (entry) { return entry[0].startsWith(path + '/'); }).map(function (entry) { return entry[1]; });
        return { docs: rows.filter(function (row) {
          return filters.every(function (f) { return f[1] === '>=' ? row[f[0]] >= f[2] : row[f[0]] <= f[2]; });
        }).map(function (row) { return { data: function () { return row; } }; }) };
      }
    };
  }
  function collection(path) {
    return Object.assign(query(path, []), {
      doc(id) { return { path: path + '/' + id, collection: function (name) { return collection(path + '/' + id + '/' + name); } }; }
    });
  }
  return {
    docs: docs,
    collection: collection,
    batch() {
      const writes = [];
      return {
        set(ref, data, options) { writes.push([ref.path, data, options]); },
        async commit() {
          writes.forEach(function (w) { docs.set(w[0], w[2] && w[2].merge ? Object.assign({}, docs.get(w[0]), w[1]) : w[1]); });
        }
      };
    }
  };
}

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body) { this.body = body; return this; },
    on() {}
  };
}

const CHALLENGE_VERIFIER = 'verifier-' + 'x'.repeat(50);
const CHALLENGE = crypto.createHash('sha256').update(CHALLENGE_VERIFIER).digest('base64url');
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

async function setupClient(clock) {
  const redis = fakeRedis(clock);
  const client = await oauth.registerClient(redis, { redirect_uris: [CALLBACK], client_name: 'Claude' }, clock.now);
  return { redis: redis, clientId: client.client_id };
}

test('PKCE accepts only the correct S256 verifier', function () {
  assert.equal(oauth.verifyPkce(CHALLENGE_VERIFIER, CHALLENGE, 'S256'), true);
  assert.equal(oauth.verifyPkce(CHALLENGE_VERIFIER + 'y', CHALLENGE, 'S256'), false);
  assert.equal(oauth.verifyPkce(CHALLENGE_VERIFIER, CHALLENGE_VERIFIER, 'plain'), false);
  assert.equal(oauth.verifyPkce(CHALLENGE_VERIFIER, CHALLENGE, 'plain'), false);
  assert.equal(oauth.verifyPkce(CHALLENGE_VERIFIER, undefined, 'S256'), false);
  assert.equal(oauth.verifyPkce(CHALLENGE_VERIFIER, '', 'S256'), false);
  assert.equal(oauth.verifyPkce(undefined, CHALLENGE, 'S256'), false);
});

test('redirect allowlist accepts only the two Claude callbacks', function () {
  assert.equal(oauth.allowedRedirectUri('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(oauth.allowedRedirectUri('https://claude.com/api/mcp/auth_callback'), true);
  ['https://claude.ai/api/mcp/auth_callback/', 'http://claude.ai/api/mcp/auth_callback', 'https://claude.ai.evil.test/api/mcp/auth_callback',
    'https://evil.test/?r=https://claude.ai/api/mcp/auth_callback', 'https://CLAUDE.ai/api/mcp/auth_callback', '', undefined].forEach(function (uri) {
    assert.equal(oauth.allowedRedirectUri(uri), false, String(uri));
  });
  assert.equal(register.validateRegistration({ redirect_uris: [CALLBACK, 'https://evil.test/cb'] }).error, 'invalid_redirect_uri');
  assert.deepEqual(register.validateRegistration({ redirect_uris: [CALLBACK] }).redirect_uris, [CALLBACK]);
});

test('auth codes are single use, expire after 60 s and are bound to client and redirect', async function () {
  const clock = { now: Date.UTC(2027, 0, 28, 9) };
  const { redis, clientId } = await setupClient(clock);
  const details = { client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, uid: 'kai-uid' };
  const good = { client_id: clientId, redirect_uri: CALLBACK, code_verifier: CHALLENGE_VERIFIER };

  const code = await oauth.issueAuthCode(redis, details, clock.now);
  assert.equal(redis.sets.find(function (s) { return s.key.startsWith('mcp:code:'); }).options.ex, 60);
  assert.ok((await oauth.exchangeCode(redis, Object.assign({ code: code }, good), clock.now)).tokens);
  assert.equal((await oauth.exchangeCode(redis, Object.assign({ code: code }, good), clock.now)).error, 'invalid_grant');

  const otherClient = await oauth.issueAuthCode(redis, details, clock.now);
  assert.equal((await oauth.exchangeCode(redis, Object.assign({}, good, { code: otherClient, client_id: 'lh_' + 'a'.repeat(22) }), clock.now)).error, 'invalid_grant');
  const otherRedirect = await oauth.issueAuthCode(redis, details, clock.now);
  assert.equal((await oauth.exchangeCode(redis, Object.assign({}, good, { code: otherRedirect, redirect_uri: 'https://claude.com/api/mcp/auth_callback' }), clock.now)).error, 'invalid_grant');
  const wrongVerifier = await oauth.issueAuthCode(redis, details, clock.now);
  assert.equal((await oauth.exchangeCode(redis, Object.assign({}, good, { code: wrongVerifier, code_verifier: 'z'.repeat(60) }), clock.now)).error, 'invalid_grant');

  const expiring = await oauth.issueAuthCode(redis, details, clock.now);
  clock.now += 61 * 1000;
  assert.equal((await oauth.exchangeCode(redis, Object.assign({ code: expiring }, good), clock.now)).error, 'invalid_grant');
});

test('tokens are stored hashed, refresh rotation invalidates the old token, kill switch works', async function () {
  const clock = { now: Date.UTC(2027, 0, 28, 9) };
  const { redis, clientId } = await setupClient(clock);
  const code = await oauth.issueAuthCode(redis, { client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, uid: 'kai-uid' }, clock.now);
  const first = (await oauth.exchangeCode(redis, { code: code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: CHALLENGE_VERIFIER }, clock.now)).tokens;
  assert.equal(first.expires_in, 3600);
  const dump = JSON.stringify(Array.from(redis.store.entries()));
  [code, first.access_token, first.refresh_token].forEach(function (secret) { assert.equal(dump.includes(secret), false); });
  assert.ok(redis.store.has('mcp:access:' + oauth.hashToken(first.access_token)));
  assert.equal(redis.sets.find(function (s) { return s.key.startsWith('mcp:refresh:'); }).options.ex, 30 * 24 * 60 * 60);
  assert.ok(await oauth.verifyAccessToken(redis, first.access_token, clock.now));

  const second = (await oauth.rotateRefresh(redis, { refresh_token: first.refresh_token, client_id: clientId }, clock.now)).tokens;
  assert.ok(second && second.refresh_token !== first.refresh_token);
  assert.equal((await oauth.rotateRefresh(redis, { refresh_token: first.refresh_token, client_id: clientId }, clock.now)).error, 'invalid_grant');
  assert.equal((await oauth.rotateRefresh(redis, { refresh_token: second.refresh_token, client_id: 'lh_' + 'b'.repeat(22) }, clock.now)).error, 'invalid_grant');

  const third = (await oauth.exchangeCode(redis, {
    code: await oauth.issueAuthCode(redis, { client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, uid: 'kai-uid' }, clock.now),
    client_id: clientId, redirect_uri: CALLBACK, code_verifier: CHALLENGE_VERIFIER
  }, clock.now)).tokens;
  clock.now += 1000;
  await redis.set(oauth.REVOKE_KEY, String(clock.now));
  assert.equal(await oauth.verifyAccessToken(redis, third.access_token, clock.now), null);
  assert.equal((await oauth.rotateRefresh(redis, { refresh_token: third.refresh_token, client_id: clientId }, clock.now)).error, 'invalid_grant');
});

test('/mcp without a token returns 401 pointing at the resource metadata', async function () {
  for (const method of ['POST', 'GET', 'HEAD']) {
    const res = mockRes();
    await mcp.handler({ method: method, headers: {}, body: {} }, res);
    assert.equal(res.statusCode, 401, method);
    assert.equal(res.headers['www-authenticate'], 'Bearer resource_metadata="https://lifehub.example.test/.well-known/oauth-protected-resource"');
  }
  const res = mockRes();
  await mcp.handler({ method: 'POST', headers: { authorization: 'Bearer not-a-token' }, body: {} }, res, { redis: fakeRedis({ now: Date.now() }) });
  assert.equal(res.statusCode, 401);
  assert.match(res.headers['www-authenticate'], /error="invalid_token"/);
});

// ---- Tool shaping ----
const NOW = new Date('2027-01-28T09:00:00Z');
const R3 = 'daily-basics-recurring-2026__R3__';
function doc(data, deleted) { return { data: data, deleted: !!deleted, revision: 3, updatedBy: 'device' }; }
function fixtureDomains() {
  return tools.domainsFromDocs([
    { name: 'savingsGoals', doc: doc([
      { id: 'saving-holiday', name: 'Holiday', currentPence: 5000, targetPence: 90000, note: 'private note' },
      { id: 'saving-house', name: 'House Deposit', current: 1, currentPence: 210000, target: 2, targetPence: 750000, deadline: '2027-12-31', note: 'secret', icon: '🏠', isLifetimeIsa: true }
    ]) },
    { name: 'savingsDeposits', doc: doc([
      { id: 'd1', goalId: 'saving-house', date: '2027-01-02', amount: 999, amountPence: 50000, note: 'bonus' },
      { id: 'd2', goalId: 'saving-house', date: '2027-01-27', amountPence: 10000, note: 'payday' },
      { id: 'd3', goalId: 'saving-holiday', date: '2027-01-05', amountPence: 70000 }
    ]) },
    { name: 'savingsWithdrawals', doc: doc([{ id: 'w1', goalId: 'saving-house', date: '2027-01-10', amountPence: 2000, note: 'oops' }]) },
    { name: 'accounts', doc: doc([{ id: 'a1', name: 'ISA', type: 'savings', balance: 1200.5, target: 5000, institution: 'Bank', note: 'n' }, { id: 'a2', name: 'Shares', type: 'investment', balance: 10 }]) },
    { name: 'debts', doc: doc([{ id: 'debt1', name: 'Card', balance: 1, balancePence: 30000, startingBalancePence: 100000, note: 'n', promoEndsOn: '2027-08-19', promoNote: 'Villa secret' }, { id: 'debt2', name: 'Loan', balance: 50, promoEndsOn: '2027-05-27' }]) },
    { name: 'paydayPlan', doc: doc([
      { id: 'payday-feb', payday: '2027-02-26', items: [
        { id: 'line-feb-1', kind: 'debt', refId: 'debt1', amountPence: 30000, recordId: null },
        { id: 'line-feb-2', kind: 'debt', refId: 'debt2', amountPence: 2000, recordId: null }
      ] },
      { id: 'payday-dec', payday: '2026-12-24', availablePence: 126533, note: 'Early December pay', items: [
        { id: 'line-dec-1', kind: 'debt', refId: 'debt1', amountPence: 99999, recordId: null }
      ] },
      { id: 'payday-jan', payday: '2027-01-28', items: [
        { id: 'line-jan-1', kind: 'debt', refId: 'debt1', amountPence: 5000, recordId: 'p1' },
        { id: 'line-jan-2', kind: 'saving', refId: 'saving-house', amountPence: 50000, recordId: null, note: 'private line note' },
        { id: 'line-jan-3', kind: 'debt', refId: 'debt2', amountPence: 3000, recordId: null }
      ] }
    ]) },
    { name: 'income', doc: doc([
      { id: 'i1', name: 'Salary', amount: 2500, note: 'main job' },
      { id: 'i2', name: 'Etsy', amount: 120, stream: 'side', date: '2027-01-15', note: 'shop' },
      { id: 'i3', name: 'Etsy', amountPence: 8000, stream: 'side', createdAt: '2027-01-20T10:00:00Z' },
      { id: 'i4', name: 'Old side', amount: 999, stream: 'side', date: '2026-12-20' }
    ]) },
    { name: 'expenses', doc: doc([{ id: 'e1', name: 'Rent', amount: 900 }, { id: 'e2', name: 'Supplies', amount: 30, stream: 'side', date: '2027-01-16' }]) },
    { name: 'metrics', doc: doc({ weight: [{ date: '2027-01-27', value: 60 }] }) },
    { name: 'journal', doc: doc([{ date: '2027-01-27', text: 'dear diary' }]) },
    { name: 'workouts', doc: doc([{ id: 'wk1', date: '2026-11-10', type: 'Gym', name: 'Gym', note: 'legs' }]) },
    { name: 'trainingSessions', doc: doc({
      s1: { id: 's1', occurrenceId: 's1', date: '2026-11-10', status: 'completed', qualifies: true, label: 'Lower A', notes: 'felt tired', exercises: [] },
      s2: { id: 's2', date: '2026-11-11', status: 'in-progress', qualifies: true, label: 'Upper B' }
    }) },
    { name: 'movementOverrides', doc: doc({
      '2027-01-18': { version: 1, moves: {}, alternatives: {}, completions: {
        [R3 + '2027-01-23__LOWER-B']: { occurrenceId: R3 + '2027-01-23__LOWER-B', date: '2027-01-23' },
        [R3 + '2027-01-24__EXTRA-LONG-WALK']: { occurrenceId: R3 + '2027-01-24__EXTRA-LONG-WALK', date: '2027-01-24' }
      } },
      '2027-01-25': { version: 1, moves: {},
        alternatives: { '2027-01-27': { id: 'movement-alt__2027-01-27', type: 'Hike', durationMin: 120, note: 'with friends', replacedOccurrenceId: R3 + '2027-01-27__LOWER-A', resolution: 'replace' } },
        completions: { [R3 + '2027-01-25__UPPER-A']: { occurrenceId: R3 + '2027-01-25__UPPER-A', date: '2027-01-25' } } }
    }) },
    { name: 'dailyCheckIns', doc: doc({ '2027-01-26': { plannedWorkoutCompleted: true, mood: 3 }, '2027-01-27': { steps: 9000, weight: 61 }, '2027-01-28': { steps: 8000 } }) },
    { name: 'debtPayments', doc: doc([{ id: 'p1', debtId: 'debt1', date: '2027-01-28', amountPence: 5000, note: 'secret' }]) },
    { name: 'reviews', doc: doc({ monthly: {
      '2027-01': { version: 2, month: '2027-01', worked: 'A'.repeat(300), blocked: 'stuck\nline', change: 'focus', matters: 'help', mood: 4, weight: 60 },
      '2026-12': { version: 2, month: '2026-12', worked: 'December win', blocked: '', change: 'rest', matters: 'calls' }
    } }) }
  ]);
}

function keysOf(value, prefix, out) {
  out = out || new Set();
  if (Array.isArray(value)) value.forEach(function (item) { keysOf(item, prefix + '[]', out); });
  else if (value && typeof value === 'object') Object.keys(value).forEach(function (key) { out.add(prefix + key); keysOf(value[key], prefix + key + '.', out); });
  return out;
}

test('tombstoned domains are ignored and pence fields are preferred', function () {
  const domains = tools.domainsFromDocs([
    { name: 'savingsGoals', doc: doc([{ id: 'g', name: 'Deposit', targetPence: 100 }], true) },
    { name: 'debts', doc: doc([{ balance: 1, balancePence: 30000 }]) }
  ]);
  assert.equal(domains.savingsGoals, undefined);
  const summary = tools.financeSummary(domains, { now: NOW });
  assert.equal(summary.houseDeposit, null);
  assert.equal(summary.debt.totalBalancePence, 30000);
  const full = tools.financeSummary(fixtureDomains(), { now: NOW });
  assert.equal(full.houseDeposit.currentPence, 210000);
  assert.equal(full.houseDeposit.targetPence, 750000);
  assert.equal(full.houseDeposit.display, '£2,100 of £7,500');
  assert.deepEqual(full.debt, { totalBalancePence: 35000, totalStartingPence: 105000, count: 2 });
  assert.deepEqual(full.savingsAccounts, [{ name: 'ISA', balancePence: 120050, targetPence: 500000 }]);
});

test('deposit goal is picked by env id, then by name', function () {
  const domains = fixtureDomains();
  assert.equal(tools.financeSummary(domains, { now: NOW }).houseDeposit.name, 'House Deposit');
  assert.equal(tools.financeSummary(domains, { now: NOW, depositGoalId: 'saving-holiday' }).houseDeposit.name, 'Holiday');
  assert.equal(tools.financeSummary(domains, { now: NOW, depositGoalId: 'missing' }).houseDeposit, null);
});

test('side income only counts stream side entries in 2027', function () {
  const side = tools.financeSummary(fixtureDomains(), { now: NOW }).sideIncome2027;
  assert.deepEqual(side, { incomePence: 20000, costsPence: 3000, profitPence: 17000, display: '£170 profit' });
});

test('side rows do not move the payday margin', function () {
  const domains = fixtureDomains();
  domains.income.push({ id: 'i5', name: 'Market stall', amount: 450, stream: 'side', date: '2026-11-02' });
  domains.expenses.push({ id: 'e3', name: 'Stall fee', amount: 75, stream: 'side', date: '2026-11-02' });
  const summary = tools.financeSummary(domains, { now: NOW });
  assert.equal(summary.nextPayday.leftToPlanPence, 160000 - 58000);
  assert.deepEqual(summary.sideIncome2027, { incomePence: 20000, costsPence: 3000, profitPence: 17000, display: '£170 profit' });
});
test('savings history and fitness follow the app rules', function () {
  const history = tools.savingsHistory(fixtureDomains(), {}, { now: NOW });
  assert.equal(history.points.length, 28);
  assert.deepEqual(history.points[0], { date: '2027-01-01', totalPence: 152000 });
  assert.deepEqual(history.points[1], { date: '2027-01-02', totalPence: 202000 });
  assert.deepEqual(history.points[27], { date: '2027-01-28', totalPence: 210000 });
  assert.equal(tools.savingsHistory(fixtureDomains(), { from: '2025-01-01', to: '2027-01-28' }, { now: NOW }).points.length, 400);
  assert.ok(tools.savingsHistory(fixtureDomains(), { from: '2027-02-30' }, { now: NOW }).error);
  const before = tools.savingsHistory(fixtureDomains(), {}, { now: new Date('2026-12-26T12:00:00Z') });
  assert.equal(before.error, undefined);
  assert.equal(before.points.length, 360);
  assert.equal(before.points[0].date, '2026-01-01');
  assert.equal(before.points[359].date, '2026-12-26');
  assert.equal(tools.savingsHistory(fixtureDomains(), { to: '2026-06-30' }, { now: NOW }).points[0].date, '2026-01-01');
  const after = tools.savingsHistory(fixtureDomains(), {}, { now: new Date('2028-03-01T12:00:00Z') });
  assert.equal(after.points.length, 400);
  assert.equal(after.points[399].date, '2028-03-01');

  const fitness = tools.fitnessSummary(fixtureDomains(), { now: NOW });
  assert.deepEqual(fitness.thisWeek, { sessionsDone: 2, sessionsPlanned: 4, optionalDone: 1, walksDone: 0 });
  assert.deepEqual(fitness.thisMonth, { sessionsDone: 3 });
  assert.deepEqual(fitness.year2027, { sessionsDone: 3 });
  assert.deepEqual(fitness.lastSession, { date: '2027-01-27', name: 'Hike' });
  assert.equal(fitness.steps7dayAverage, 8500);
});

test('recent days list steps, the plan after moves, and what was done', function () {
  const monday = 'daily-basics-recurring-2026__R3__2027-01-04__UPPER-A';
  const domains = tools.domainsFromDocs([
    { name: 'dailyCheckIns', doc: doc({
      '2027-01-03': { date: '2027-01-03', steps: 12000 },
      '2027-01-06': { date: '2027-01-06', steps: 0, plannedWorkoutCompleted: true, calories: 1750 }
    }) },
    { name: 'movementOverrides', doc: doc({
      '2027-01-04': { moves: { [monday]: { occurrenceId: monday, code: 'UPPER-A', fromDate: '2027-01-04', toDate: '2027-01-05' } }, completions: { [monday]: { date: '2027-01-05' } } }
    }) }
  ]);
  const fitness = tools.fitnessSummary(domains, { now: new Date('2027-01-07T22:00:00Z') });
  const days = {};
  fitness.recentDays.forEach(function (day) { days[day.date] = day; });
  assert.equal(fitness.recentDays.length, 8);
  assert.equal(fitness.recentDays[0].date, '2026-12-31');
  assert.equal(fitness.recentDays[7].date, '2027-01-07');
  assert.equal(days['2027-01-03'].steps, 12000);
  assert.deepEqual(days['2027-01-04'], { date: '2027-01-04', steps: null, planned: null, done: [] });
  assert.equal(days['2027-01-05'].planned.name, 'Upper A');
  assert.deepEqual(days['2027-01-05'].done, [{ name: 'Upper A', kind: 'strength' }]);
  assert.deepEqual(days['2027-01-06'], {
    date: '2027-01-06', steps: 0, planned: { name: 'Lower A', kind: 'strength', required: true }, done: [{ name: 'Lower A', kind: 'strength' }]
  });
  assert.deepEqual(days['2027-01-07'], { date: '2027-01-07', steps: null, planned: { name: 'Upper B', kind: 'strength', required: true }, done: [] });
  assert.equal(JSON.stringify(fitness).includes('1750'), false);
});

test('finance summary reports the next payday, debt-free payday, 0% end dates and Lifetime ISA', function () {
  const summary = tools.financeSummary(fixtureDomains(), { now: NOW });
  assert.deepEqual(summary.nextPayday, {
    date: '2027-01-28',
    totalPence: 58000,
    leftToPlanPence: 160000 - 58000, // main stream only: 2500 salary - 900 rent; side rows (120, 999, 30) are left out
    lines: [
      { name: 'Card', kind: 'debt', amountPence: 5000, done: true },
      { name: 'House Deposit', kind: 'saving', amountPence: 50000, done: false },
      { name: 'Loan', kind: 'debt', amountPence: 3000, done: false }
    ]
  });
  // The ticked January line is already in Card's balance; the past December line is not counted.
  assert.equal(summary.debtFreeOn, '2027-02-26');
  assert.deepEqual(summary.promoEnds, [{ name: 'Loan', date: '2027-05-27' }, { name: 'Card', date: '2027-08-19' }]);
  // 2027-01-27 deposit 10000 minus 2027-01-10 withdrawal 2000; the deposit noted 'bonus' is left out.
  assert.deepEqual(summary.lifetimeIsa, { taxYear: '2026/27', paidInPence: 8000, allowancePence: 400000, estimatedBonusPence: 2000 });
  const after = tools.financeSummary(fixtureDomains(), { now: new Date('2027-02-27T09:00:00Z') });
  assert.equal(after.nextPayday, null);
  assert.equal(after.debtFreeOn, null);
  const bare = tools.financeSummary(tools.domainsFromDocs([
    { name: 'debts', doc: doc([{ id: 'debt1', name: 'Card', balancePence: 1000 }]) },
    { name: 'savingsGoals', doc: doc([{ id: 'g', name: 'Holiday', currentPence: 0, targetPence: 100 }]) }
  ]), { now: NOW });
  assert.equal(bare.nextPayday, null);
  assert.equal(bare.debtFreeOn, null);
  assert.deepEqual(bare.promoEnds, []);
  assert.equal(bare.lifetimeIsa, null);
});
test('Lifetime ISA tax year counts 5 April in the old year and 6 April in the new one', function () {
  const domains = tools.domainsFromDocs([
    { name: 'savingsGoals', doc: doc([{ id: 'lisa', name: 'House Deposit', currentPence: 28300, targetPence: 1500000, isLifetimeIsa: true }]) },
    { name: 'savingsDeposits', doc: doc([
      { id: 'a', goalId: 'lisa', date: '2026-04-05', amountPence: 10000, note: '' },
      { id: 'b', goalId: 'lisa', date: '2026-04-06', amountPence: 400000, note: '' },
      { id: 'c', goalId: 'lisa', date: '2026-05-01', amountPence: 100000, note: 'LISA bonus' }
    ]) },
    { name: 'savingsWithdrawals', doc: doc([{ id: 'w', goalId: 'lisa', date: '2026-06-01', amountPence: 50000, note: '' }]) }
  ]);
  assert.deepEqual(tools.financeSummary(domains, { now: new Date('2026-04-05T12:00:00Z') }).lifetimeIsa,
    { taxYear: '2025/26', paidInPence: 10000, allowancePence: 400000, estimatedBonusPence: 2500 });
  // 400000 paid in on 6 April minus the 50000 withdrawal in the same tax year; the bonus deposit is left out.
  assert.deepEqual(tools.financeSummary(domains, { now: new Date('2026-04-06T12:00:00Z') }).lifetimeIsa,
    { taxYear: '2026/27', paidInPence: 350000, allowancePence: 400000, estimatedBonusPence: 87500 });
});
test('tool output never contains free text or metrics fields', function () {
  const domains = fixtureDomains();
  assert.deepEqual(Array.from(keysOf(tools.financeSummary(domains, { now: NOW }), '')).sort(), [
    'asOf', 'debt', 'debt.count', 'debt.totalBalancePence', 'debt.totalStartingPence', 'debtFreeOn',
    'houseDeposit', 'houseDeposit.currentPence', 'houseDeposit.deadline', 'houseDeposit.display', 'houseDeposit.name', 'houseDeposit.targetPence',
    'lifetimeIsa', 'lifetimeIsa.allowancePence', 'lifetimeIsa.estimatedBonusPence', 'lifetimeIsa.paidInPence', 'lifetimeIsa.taxYear',
    'nextPayday', 'nextPayday.date', 'nextPayday.leftToPlanPence', 'nextPayday.lines', 'nextPayday.lines.[]amountPence', 'nextPayday.lines.[]done',
    'nextPayday.lines.[]kind', 'nextPayday.lines.[]name', 'nextPayday.totalPence',
    'promoEnds', 'promoEnds.[]date', 'promoEnds.[]name',
    'savingsAccounts', 'savingsAccounts.[]balancePence', 'savingsAccounts.[]name', 'savingsAccounts.[]targetPence',
    'sideIncome2027', 'sideIncome2027.costsPence', 'sideIncome2027.display', 'sideIncome2027.incomePence', 'sideIncome2027.profitPence'
  ]);
  assert.deepEqual(Array.from(keysOf(tools.savingsHistory(domains, {}, { now: NOW }), '')).sort(), ['goalName', 'points', 'points.[]date', 'points.[]totalPence']);
  assert.deepEqual(Array.from(keysOf(tools.fitnessSummary(domains, { now: NOW }), '')).sort(), [
    'asOf', 'lastSession', 'lastSession.date', 'lastSession.name',
    'recentDays', 'recentDays.[]date', 'recentDays.[]done', 'recentDays.[]done.[]kind', 'recentDays.[]done.[]name',
    'recentDays.[]planned', 'recentDays.[]planned.kind', 'recentDays.[]planned.name', 'recentDays.[]planned.required', 'recentDays.[]steps',
    'steps7dayAverage',
    'thisMonth', 'thisMonth.sessionsDone', 'thisWeek', 'thisWeek.optionalDone', 'thisWeek.sessionsDone', 'thisWeek.sessionsPlanned', 'thisWeek.walksDone',
    'year2027', 'year2027.sessionsDone'
  ]);
  const text = JSON.stringify([tools.financeSummary(domains, { now: NOW }), tools.savingsHistory(domains, {}, { now: NOW }), tools.fitnessSummary(domains, { now: NOW })]);
  // 'bonus' is checked on values only: the spec's estimatedBonusPence key contains it.
  ['note', 'secret', 'diary', 'friends', 'tired', 'weight', 'mood', 'missed', 'behind', 'overdue', 'streak'].forEach(function (word) {
    assert.equal(text.toLowerCase().includes(word), false, word);
  });
  const summary = tools.financeSummary(domains, { now: NOW });
  const values = [];
  (function collect(value) {
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.keys(value).forEach(function (key) {
      assert.equal(['id', 'refId', 'recordId', 'note', 'promoNote', 'goalId', 'debtId'].includes(key), false, key);
      collect(value[key]);
    });
    else if (typeof value === 'string') values.push(value.toLowerCase());
  })(summary);
  ['bonus', 'private line note', 'villa secret', 'early december pay', 'debt1', 'saving-house', 'p1'].forEach(function (word) {
    assert.equal(values.some(function (value) { return value.includes(word); }), false, word);
  });
});

const CHECKIN_KEYS = ['debtPaidPence', 'depositAddedPence', 'depositTotalPence', 'helpEachOther', 'month', 'nextFocus', 'saved',
  'sideIncomeProfitPence', 'sideIncomeProfitYearPence', 'strengthSessions', 'stuck', 'win'];

test('monthly check-in defaults to the latest saved month and follows the app rules', function () {
  const january = tools.monthlyCheckin(fixtureDomains(), {}, { now: NOW });
  assert.deepEqual(Object.keys(january), ['month', 'saved', 'sideIncomeProfitPence', 'sideIncomeProfitYearPence', 'depositAddedPence',
    'depositTotalPence', 'debtPaidPence', 'strengthSessions', 'win', 'stuck', 'nextFocus', 'helpEachOther']);
  assert.deepEqual(Object.assign({}, january, { win: undefined }), {
    month: '2027-01', saved: true, sideIncomeProfitPence: 17000, sideIncomeProfitYearPence: 17000,
    depositAddedPence: 60000, depositTotalPence: 210000, debtPaidPence: 5000, strengthSessions: 3,
    win: undefined, stuck: 'stuck line', nextFocus: 'focus', helpEachOther: 'help'
  });
  assert.equal(january.win, 'A'.repeat(280));
  assert.equal(tools.fitnessSummary(fixtureDomains(), { now: NOW }).thisMonth.sessionsDone, january.strengthSessions);

  const december = tools.monthlyCheckin(fixtureDomains(), { month: '2026-12' }, { now: NOW });
  assert.deepEqual(december, {
    month: '2026-12', saved: true, sideIncomeProfitPence: 99900, sideIncomeProfitYearPence: 99900,
    depositAddedPence: 0, depositTotalPence: 152000, debtPaidPence: 0, strengthSessions: 0,
    win: 'December win', stuck: '', nextFocus: 'rest', helpEachOther: 'calls'
  });

  const february = tools.monthlyCheckin(fixtureDomains(), { month: '2027-02' }, { now: NOW });
  assert.equal(february.saved, false);
  ['win', 'stuck', 'nextFocus', 'helpEachOther'].forEach(function (key) { assert.equal(february[key], null, key); });
  assert.equal(february.sideIncomeProfitPence, 0);
  assert.equal(february.sideIncomeProfitYearPence, 17000);
  assert.equal(february.depositTotalPence, 210000);
});

test('monthly check-in default month, validation and caps', function () {
  const onlyDecember = fixtureDomains();
  delete onlyDecember.reviews.monthly['2027-01'];
  assert.equal(tools.monthlyCheckin(onlyDecember, {}, { now: NOW }).month, '2026-12');
  const unsaved = fixtureDomains();
  delete unsaved.reviews;
  const later = new Date('2027-03-05T09:00:00Z');
  assert.equal(tools.monthlyCheckin(unsaved, {}, { now: later }).month, tools.londonDateKey(later).slice(0, 7));
  assert.equal(tools.monthlyCheckin(unsaved, {}, { now: later }).saved, false);
  const mismatched = fixtureDomains();
  mismatched.reviews.monthly['2027-05'] = { version: 2, month: '2027-04', worked: 'x' };
  mismatched.reviews.monthly['2027-06'] = { version: 1, month: '2027-06', worked: 'x' };
  assert.equal(tools.monthlyCheckin(mismatched, {}, { now: NOW }).month, '2027-01');
  ['2027-13', '2027-1', '2027-00', '27-01', 202701].forEach(function (month) {
    assert.equal(tools.monthlyCheckin(fixtureDomains(), { month: month }, { now: NOW }).error, 'month must be YYYY-MM', String(month));
  });
  const capped = tools.monthlyCheckin(fixtureDomains(), {}, { now: NOW });
  ['win', 'stuck', 'nextFocus', 'helpEachOther'].forEach(function (key) { assert.ok(capped[key].length <= 280, key); });
});

test('monthly check-in returns only the allowed keys and no other free text', function () {
  const domains = fixtureDomains();
  ['2027-01', '2026-12', '2027-02'].forEach(function (month) {
    assert.deepEqual(Array.from(keysOf(tools.monthlyCheckin(domains, { month: month }, { now: NOW }), '')).sort(), CHECKIN_KEYS);
  });
  const text = JSON.stringify([tools.monthlyCheckin(domains, {}, { now: NOW }), tools.monthlyCheckin(domains, { month: '2026-12' }, { now: NOW })]);
  ['note', 'secret', 'bonus', 'diary', 'friends', 'tired', 'weight', 'mood'].forEach(function (word) {
    assert.equal(text.toLowerCase().includes(word), false, word);
  });
});

test('MCP SDK serves the read tools and one save tool over Streamable HTTP', async function () {
  const clock = { now: Date.now() };
  const { redis, clientId } = await setupClient(clock);
  const code = await oauth.issueAuthCode(redis, { client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, uid: 'kai-uid' }, clock.now);
  const tokens = (await oauth.exchangeCode(redis, { code: code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: CHALLENGE_VERIFIER }, clock.now)).tokens;
  const domains = fixtureDomains();
  const limits = [];
  const store = health.healthStore(fakeFirestore(), 'kai');
  const server = http.createServer(function (req, res) {
    let raw = '';
    req.on('data', function (chunk) { raw += chunk; });
    req.on('end', function () {
      req.body = raw ? JSON.parse(raw) : undefined;
      res.status = function (code) { res.statusCode = code; return res; };
      res.json = function (body) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); return res; };
      mcp.handler(req, res, {
        redis: redis,
        load: async function () { return domains; },
        healthStore: store,
        rateLimit: async function (r, scope, subject, limit, windowSeconds) { limits.push([scope, limit, windowSeconds]); return true; }
      });
    });
  });
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  async function rpc(id, method, params) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tokens.access_token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: id, method: method, params: params })
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, 'life-hub');
    const listed = await rpc(2, 'tools/list', {});
    assert.deepEqual(listed.body.result.tools.map(function (tool) { return tool.name; }).sort(), ['get_daily_health', 'get_finance_summary', 'get_fitness_summary', 'get_monthly_checkin', 'get_savings_history', 'save_daily_health']);
    listed.body.result.tools.forEach(function (tool) {
      assert.equal(tool.annotations.readOnlyHint, tool.name !== 'save_daily_health', tool.name);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.openWorldHint, false);
    });
    const called = await rpc(3, 'tools/call', { name: 'get_finance_summary', arguments: {} });
    assert.equal(JSON.parse(called.body.result.content[0].text).houseDeposit.currentPence, 210000);
    const checkin = await rpc(4, 'tools/call', { name: 'get_monthly_checkin', arguments: { month: '2027-01' } });
    assert.equal(JSON.parse(checkin.body.result.content[0].text).debtPaidPence, 5000);
    const today = tools.londonDateKey(new Date());
    const save = await rpc(5, 'tools/call', { name: 'save_daily_health', arguments: { days: [{ date: today, steps: 7654, weightKg: 92.4 }] } });
    assert.deepEqual(JSON.parse(save.body.result.content[0].text).saved, [today]);
    const unknown = await rpc(6, 'tools/call', { name: 'save_daily_health', arguments: { days: [{ date: today, steps: 1, note: 'x' }] } });
    assert.ok(unknown.body.error || unknown.body.result.isError);
    const daily = JSON.parse((await rpc(7, 'tools/call', { name: 'get_daily_health', arguments: {} })).body.result.content[0].text);
    const savedDay = daily.days.find(function (day) { return day.date === today; });
    assert.equal(savedDay.steps, 7654);
    assert.equal(savedDay.weightKg, 92.4);
    const fitnessText = (await rpc(8, 'tools/call', { name: 'get_fitness_summary', arguments: {} })).body.result.content[0].text;
    assert.equal(JSON.parse(fitnessText).recentDays[7].steps, 7654);
    assert.equal(/weight/i.test(fitnessText), false);
    assert.deepEqual(limits[0], ['mcp', 60, 60]);
  } finally {
    server.close();
  }
});

test('daily health merges by field, stays outside the app domains and reads back in order', async function () {
  const db = fakeFirestore();
  const store = health.healthStore(db, 'kai');
  await store.save(health.prepareDays([
    { date: '2027-01-28', steps: 4000, workouts: [{ name: 'Strength\ntraining', minutes: 50.4 }] },
    { date: '2027-01-27', steps: 9100, weightKg: 92.456 }
  ], NOW).days, NOW);
  const later = new Date('2027-01-28T21:40:00Z');
  await store.save(health.prepareDays([{ date: '2027-01-28', steps: 8200, proteinG: 104.26, caloriesEaten: 1740 }], later).days, later);
  // A food-only save leaves the steps and their save time alone.
  await store.save(health.prepareDays([{ date: '2027-01-28', caloriesEaten: 1740 }], later).days, new Date('2027-01-28T22:30:00Z'));
  await store.save(health.prepareDays([{ date: '2027-01-27', weightKg: 92.456 }], NOW).days, NOW);
  assert.deepEqual(Array.from(db.docs.keys()).sort(), ['users/kai/healthDays/2027-01-27', 'users/kai/healthDays/2027-01-28']);
  const range = health.readRange({}, NOW);
  assert.deepEqual(range, { from: '2026-12-29', to: '2027-01-28' });
  assert.deepEqual(health.shapeHistory(await store.read(range.from, range.to), range), {
    from: '2026-12-29', to: '2027-01-28', savedAt: '2027-01-28T22:30:00.000Z', days: [
      { date: '2027-01-27', steps: 9100, caloriesBurned: null, caloriesEaten: null, proteinG: null, weightKg: 92.46, waterMl: null, stepsSavedAt: '2027-01-28T09:00:00.000Z', workouts: null },
      { date: '2027-01-28', steps: 8200, caloriesBurned: null, caloriesEaten: 1740, proteinG: 104.3, weightKg: null, waterMl: null, stepsSavedAt: '2027-01-28T21:40:00.000Z', workouts: [{ name: 'Strength training', minutes: 50, calories: null }] }
    ]
  });
});

test('daily health rejects bad days and ranges', function () {
  [
    [], undefined, [{ date: '2027-02-30', steps: 1 }], [{ date: '2027-01-29', steps: 1 }], [{ date: '2025-12-31', steps: 1 }],
    [{ date: '2027-01-28' }], [{ date: '2027-01-28', steps: -1 }], [{ date: '2027-01-28', weightKg: 9 }], [{ date: '2027-01-28', steps: null }],
    [{ date: '2027-01-28', steps: 1 }, { date: '2027-01-28', steps: 2 }], [{ date: '2027-01-28', workouts: [{ name: ' ' }] }]
  ].forEach(function (days) { assert.ok(health.prepareDays(days, NOW).error, JSON.stringify(days)); });
  [{ from: '2027-13-01' }, { from: '2027-01-28', to: '2027-01-01' }, { from: '2025-01-01', to: '2027-01-01' }].forEach(function (args) {
    assert.ok(health.readRange(args, NOW).error, JSON.stringify(args));
  });
});

test('saved Apple Health steps win over typed steps, which stay the fallback', function () {
  const summary = tools.fitnessSummary(fixtureDomains(), { now: NOW, healthDays: [{ date: '2027-01-27', steps: 12000, weightKg: 92 }, { date: '2027-01-26', weightKg: 92 }] });
  const steps = {};
  summary.recentDays.forEach(function (day) { steps[day.date] = day.steps; });
  assert.equal(steps['2027-01-27'], 12000);
  assert.equal(steps['2027-01-28'], 8000);
  assert.equal(steps['2027-01-26'], null);
  assert.equal(summary.steps7dayAverage, 10000);
  assert.equal(JSON.stringify(summary).includes('weight'), false);
});

test('app weight and workouts win, app water only fills gaps, and nothing is added together', function () {
  const range = { from: '2027-01-25', to: '2027-01-28' };
  const domains = fixtureDomains();
  domains.water = { '2027-01-24': 4, '2027-01-26': 6, '2027-01-27': 4, '2027-01-28': 0, bad: 3 };
  domains.waterSettings = { glassMl: 500 };
  domains.metrics = { weight: [{ date: '2027-01-27', value: 93, note: 'private' }, { date: '2027-01-27', value: 92.5 }, { date: '2027-01-26', value: 'x' }], bodyFat: [{ date: '2027-01-27', value: 30 }] };
  const history = health.shapeHistory([
    { date: '2027-01-27', waterMl: 1800, weightKg: 99, workouts: [{ name: 'Watch workout' }] },
    { date: '2027-01-28', steps: 5, weightKg: 92 }
  ], range, health.appDays(domains, range));
  assert.deepEqual(history.days.map(function (day) { return [day.date, day.waterMl, day.weightKg, day.workouts && day.workouts.map(function (w) { return w.name; })]; }), [
    ['2027-01-25', null, null, ['Upper A']],
    ['2027-01-26', 3000, null, ['Mobility + Pilates']],
    ['2027-01-27', 1800, 92.5, ['Hike']],
    ['2027-01-28', null, 92, null]
  ]);
  assert.equal(/private|friends|bodyFat/.test(JSON.stringify(history)), false);
  assert.deepEqual(health.appDays({}, range), {});
});
