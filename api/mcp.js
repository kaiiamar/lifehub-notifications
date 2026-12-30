'use strict';
// Life Hub MCP server (Streamable HTTP, stateless, JSON responses). Every tool
// is read-only except save_daily_health, which writes only to healthDays.
// Called server-to-server by Claude, so the browser CORS check is not used.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { enforceRateLimit } = require('../lib/security.js');
const { getRedis, hashToken, issuerOrigin, resourceMetadataUrl, verifyAccessToken } = require('../lib/oauth.js');
const tools = require('../lib/lifehub-tools.js');
const health = require('../lib/daily-health.js');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const SAVE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function toolError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function safely(run) {
  return async function (args) {
    try { return await run(args); } catch (error) {
      console.error('MCP tool failed:', error.message);
      return toolError('Life Hub data is unavailable right now.');
    }
  };
}

function firestoreDeps() {
  const { getFirebaseApp } = require('../lib/firebase.js');
  const db = getFirebaseApp().firestore();
  const userId = process.env.LIFEHUB_USER_ID || 'kai';
  return {
    load: function (names) { return tools.loadDomains(db, userId, names); },
    healthStore: health.healthStore(db, userId)
  };
}

function healthNumber(field) {
  const limits = health.NUMBER_FIELDS[field];
  return z.number().min(limits[0]).max(limits[1]).optional();
}

function buildServer(load, healthStore) {
  const server = new McpServer({ name: 'life-hub', version: '1.0.0' });
  const depositGoalId = process.env.LIFEHUB_DEPOSIT_GOAL_ID || '';
  server.registerTool('get_finance_summary', {
    title: 'Life Hub finance summary',
    description: 'House deposit progress, savings account balances, debt totals and 2027 side-income profit from Life Hub. Also the next payday\'s planned lines (debt or savings name, amount, done or not), the projected debt-free payday, 0% end dates by debt name, and the Lifetime ISA amount paid in this tax year with the estimated 25% bonus. Amounts are integer pence plus a display string.',
    annotations: Object.assign({ title: 'Life Hub finance summary' }, READ_ONLY)
  }, safely(async function () {
    const domains = await load(tools.FINANCE_DOMAINS);
    return json(tools.financeSummary(domains, { now: new Date(), depositGoalId: depositGoalId }));
  }));
  server.registerTool('get_savings_history', {
    title: 'Life Hub house deposit history',
    description: 'Daily running total (integer pence) of the house deposit savings goal. Defaults to 2027-01-01 (or 1 January of the end date\'s year, if earlier) to today; at most 400 points.',
    inputSchema: { from: DATE.optional(), to: DATE.optional() },
    annotations: Object.assign({ title: 'Life Hub house deposit history' }, READ_ONLY)
  }, safely(async function (args) {
    const domains = await load(tools.HISTORY_DOMAINS);
    const result = tools.savingsHistory(domains, args, { now: new Date(), depositGoalId: depositGoalId });
    return result.error ? toolError(result.error) : json(result);
  }));
  server.registerTool('get_fitness_summary', {
    title: 'Life Hub fitness summary',
    description: 'Workout counts from Life Hub: strength sessions this week (done and planned), optional sessions and walks this week, sessions this month and in 2027, the latest session, and the 7-day average step count (averaged over the days with steps saved only). recentDays lists today and the seven days before it, oldest first: steps (from Apple Health when saved, otherwise typed into Life Hub; null when neither), the planned workout after any moves, and what was done.',
    annotations: Object.assign({ title: 'Life Hub fitness summary' }, READ_ONLY)
  }, safely(async function () {
    const now = new Date();
    const today = tools.londonDateKey(now);
    const loaded = await Promise.all([load(tools.FITNESS_DOMAINS), healthStore.read(tools.addDays(today, -7), today)]);
    return json(tools.fitnessSummary(loaded[0], { now: now, healthDays: loaded[1] }));
  }));
  server.registerTool('get_monthly_checkin', {
    title: 'Life Hub monthly check-in',
    description: 'The monthly check-in (Monthly Reset) for a month: side-income profit for the month and 2027 so far, house deposit added and total, debt paid, strength sessions (integer pence and counts), plus the four check-in answers, each at most 280 characters. Defaults to the latest month with a saved check-in.',
    inputSchema: { month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() },
    annotations: Object.assign({ title: 'Life Hub monthly check-in' }, READ_ONLY)
  }, safely(async function (args) {
    const domains = await load(tools.CHECKIN_DOMAINS);
    const result = tools.monthlyCheckin(domains, args, { now: new Date(), depositGoalId: depositGoalId });
    return result.error ? toolError(result.error) : json(result);
  }));
  server.registerTool('get_daily_health', {
    title: 'Life Hub daily health',
    description: 'Daily health figures from Life Hub: steps, calories burned and eaten, protein, weight, water in ml and completed workouts. Weight and workouts are what Kai logged in the app, or a saved figure on days without one. Water is the saved Apple Health total, or the app\'s water log on days without one. Sources are never added together. Oldest first, only days with something saved. null means there is nothing for that figure, not zero. stepsSavedAt says when that day\'s steps were saved: steps saved on the same day are partial. savedAt is the latest save in the range. Defaults to the last 31 days; at most 366 days.',
    inputSchema: { from: DATE.optional(), to: DATE.optional() },
    annotations: Object.assign({ title: 'Life Hub daily health' }, READ_ONLY)
  }, safely(async function (args) {
    const range = health.readRange(args, new Date());
    if (range.error) return toolError(range.error);
    const loaded = await Promise.all([healthStore.read(range.from, range.to), load(health.APP_DOMAINS)]);
    return json(health.shapeHistory(loaded[0], range, health.appDays(loaded[1], range)));
  }));
  server.registerTool('save_daily_health', {
    title: 'Save daily health to Life Hub',
    description: 'Saves daily health figures (up to 31 days a call) to Life Hub. Send only figures that were actually read or given by Kai, and leave out unknown ones: a figure left out keeps its saved value, and one that is sent replaces it. workouts replaces that day\'s whole list. Cannot delete anything or change other Life Hub data.',
    inputSchema: {
      days: z.array(z.object({
        date: DATE,
        steps: healthNumber('steps'),
        caloriesBurned: healthNumber('caloriesBurned'),
        caloriesEaten: healthNumber('caloriesEaten'),
        proteinG: healthNumber('proteinG'),
        weightKg: healthNumber('weightKg'),
        waterMl: healthNumber('waterMl'),
        workouts: z.array(z.object({
          name: z.string().min(1).max(60),
          minutes: z.number().min(0).max(1440).optional(),
          calories: z.number().min(0).max(20000).optional()
        }).strict()).max(health.MAX_WORKOUTS).optional()
      }).strict()).min(1).max(health.MAX_SAVE_DAYS)
    },
    annotations: Object.assign({ title: 'Save daily health to Life Hub' }, SAVE)
  }, safely(async function (args) {
    const now = new Date();
    const prepared = health.prepareDays(args.days, now);
    if (prepared.error) return toolError(prepared.error);
    await healthStore.save(prepared.days, now);
    return json({ saved: prepared.days.map(function (day) { return day.date; }), savedAt: now.toISOString() });
  }));
  return server;
}

function bearer(req) {
  const header = String((req.headers && req.headers.authorization) || '');
  return /^Bearer [^\s]+$/.test(header) ? header.slice(7) : '';
}

function unauthorized(res, issuer, invalid) {
  res.setHeader('WWW-Authenticate', 'Bearer resource_metadata="' + resourceMetadataUrl(issuer) + '"' + (invalid ? ', error="invalid_token"' : ''));
  return res.status(401).json({ error: invalid ? 'invalid_token' : 'Authentication required' });
}

async function handler(req, res, deps) {
  deps = deps || {};
  res.setHeader('Cache-Control', 'no-store');
  const issuer = issuerOrigin();
  if (!issuer) return res.status(503).json({ error: 'MCP_ISSUER is not configured' });
  if (!process.env.LIFEHUB_FIREBASE_UID) return res.status(503).json({ error: 'LIFEHUB_FIREBASE_UID is not configured' });
  const token = bearer(req);
  if (!token) return unauthorized(res, issuer, false);
  const redis = deps.redis || getRedis();
  if (!redis) return res.status(503).json({ error: 'Token storage is not configured' });
  let record;
  try {
    record = await verifyAccessToken(redis, token, Date.now());
  } catch (error) {
    console.error('MCP token check failed:', error.message);
    return res.status(503).json({ error: 'Token storage unavailable' });
  }
  if (!record) return unauthorized(res, issuer, true);
  if (!await (deps.rateLimit || enforceRateLimit)(res, 'mcp', hashToken(token).slice(0, 32), 60, 60)) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  let body;
  try { body = req.body; } catch (error) { body = undefined; }
  if (!body || typeof body !== 'object' || Buffer.isBuffer(body)) {
    return res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
  }
  const data = deps.load ? deps : firestoreDeps();
  const server = buildServer(data.load, data.healthStore);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', function () {
    transport.close().catch(function () {});
    server.close().catch(function () {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    console.error('MCP request failed:', error.message);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
}

module.exports = function (req, res) { return handler(req, res); };
module.exports.handler = handler;
module.exports.buildServer = buildServer;
