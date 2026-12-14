'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');

process.env.MCP_ISSUER = 'https://lifehub.example.test';
process.env.LIFEHUB_FIREBASE_UID = 'kai-uid';

const oauth = require('../lib/oauth.js');
const tools = require('../lib/lifehub-tools.js');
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
      { id: 'saving-house', name: 'House Deposit', current: 1, currentPence: 210000, target: 2, targetPence: 750000, deadline: '2027-12-31', note: 'secret', icon: '🏠' }
    ]) },
    { name: 'savingsDeposits', doc: doc([
      { id: 'd1', goalId: 'saving-house', date: '2027-01-02', amount: 999, amountPence: 50000, note: 'bonus' },
      { id: 'd2', goalId: 'saving-house', date: '2027-01-27', amountPence: 10000, note: 'payday' },
      { id: 'd3', goalId: 'saving-holiday', date: '2027-01-05', amountPence: 70000 }
    ]) },
    { name: 'savingsWithdrawals', doc: doc([{ id: 'w1', goalId: 'saving-house', date: '2027-01-10', amountPence: 2000, note: 'oops' }]) },
    { name: 'accounts', doc: doc([{ id: 'a1', name: 'ISA', type: 'savings', balance: 1200.5, target: 5000, institution: 'Bank', note: 'n' }, { id: 'a2', name: 'Shares', type: 'investment', balance: 10 }]) },
    { name: 'debts', doc: doc([{ id: 'debt1', name: 'Card', balance: 1, balancePence: 30000, startingBalancePence: 100000, note: 'n' }, { id: 'debt2', name: 'Loan', balance: 50 }]) },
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
    { name: 'dailyCheckIns', doc: doc({ '2027-01-26': { plannedWorkoutCompleted: true, mood: 3 }, '2027-01-27': { steps: 9000, weight: 61 }, '2027-01-28': { steps: 8000 } }) }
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

test('savings history and fitness follow the app rules', function () {
  const history = tools.savingsHistory(fixtureDomains(), {}, { now: NOW });
  assert.equal(history.points.length, 28);
  assert.deepEqual(history.points[0], { date: '2027-01-01', totalPence: 152000 });
  assert.deepEqual(history.points[1], { date: '2027-01-02', totalPence: 202000 });
  assert.deepEqual(history.points[27], { date: '2027-01-28', totalPence: 210000 });
  assert.equal(tools.savingsHistory(fixtureDomains(), { from: '2025-01-01', to: '2027-01-28' }, { now: NOW }).points.length, 400);
  assert.ok(tools.savingsHistory(fixtureDomains(), { from: '2027-02-30' }, { now: NOW }).error);

  const fitness = tools.fitnessSummary(fixtureDomains(), { now: NOW });
  assert.deepEqual(fitness.thisWeek, { sessionsDone: 2, sessionsPlanned: 4, optionalDone: 1, walksDone: 0 });
  assert.deepEqual(fitness.thisMonth, { sessionsDone: 3 });
  assert.deepEqual(fitness.year2027, { sessionsDone: 3 });
  assert.deepEqual(fitness.lastSession, { date: '2027-01-27', name: 'Hike' });
  assert.equal(fitness.steps7dayAverage, 8500);
});

test('tool output never contains free text or metrics fields', function () {
  const domains = fixtureDomains();
  assert.deepEqual(Array.from(keysOf(tools.financeSummary(domains, { now: NOW }), '')).sort(), [
    'asOf', 'debt', 'debt.count', 'debt.totalBalancePence', 'debt.totalStartingPence',
    'houseDeposit', 'houseDeposit.currentPence', 'houseDeposit.deadline', 'houseDeposit.display', 'houseDeposit.name', 'houseDeposit.targetPence',
    'savingsAccounts', 'savingsAccounts.[]balancePence', 'savingsAccounts.[]name', 'savingsAccounts.[]targetPence',
    'sideIncome2027', 'sideIncome2027.costsPence', 'sideIncome2027.display', 'sideIncome2027.incomePence', 'sideIncome2027.profitPence'
  ]);
  assert.deepEqual(Array.from(keysOf(tools.savingsHistory(domains, {}, { now: NOW }), '')).sort(), ['goalName', 'points', 'points.[]date', 'points.[]totalPence']);
  assert.deepEqual(Array.from(keysOf(tools.fitnessSummary(domains, { now: NOW }), '')).sort(), [
    'asOf', 'lastSession', 'lastSession.date', 'lastSession.name', 'steps7dayAverage',
    'thisMonth', 'thisMonth.sessionsDone', 'thisWeek', 'thisWeek.optionalDone', 'thisWeek.sessionsDone', 'thisWeek.sessionsPlanned', 'thisWeek.walksDone',
    'year2027', 'year2027.sessionsDone'
  ]);
  const text = JSON.stringify([tools.financeSummary(domains, { now: NOW }), tools.savingsHistory(domains, {}, { now: NOW }), tools.fitnessSummary(domains, { now: NOW })]);
  ['note', 'secret', 'bonus', 'diary', 'friends', 'tired', 'weight', 'mood', 'missed', 'behind', 'overdue', 'streak'].forEach(function (word) {
    assert.equal(text.toLowerCase().includes(word), false, word);
  });
});

test('MCP SDK serves the three read-only tools over Streamable HTTP', async function () {
  const clock = { now: Date.now() };
  const { redis, clientId } = await setupClient(clock);
  const code = await oauth.issueAuthCode(redis, { client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, uid: 'kai-uid' }, clock.now);
  const tokens = (await oauth.exchangeCode(redis, { code: code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: CHALLENGE_VERIFIER }, clock.now)).tokens;
  const domains = fixtureDomains();
  const limits = [];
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
    assert.deepEqual(listed.body.result.tools.map(function (tool) { return tool.name; }).sort(), ['get_finance_summary', 'get_fitness_summary', 'get_savings_history']);
    listed.body.result.tools.forEach(function (tool) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.openWorldHint, false);
    });
    const called = await rpc(3, 'tools/call', { name: 'get_finance_summary', arguments: {} });
    assert.equal(JSON.parse(called.body.result.content[0].text).houseDeposit.currentPence, 210000);
    assert.deepEqual(limits[0], ['mcp', 60, 60]);
  } finally {
    server.close();
  }
});
