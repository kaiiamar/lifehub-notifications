'use strict';
// OAuth token endpoint: authorization_code (PKCE S256) and refresh_token grants.
// Called server-to-server by Claude, so the browser CORS check is not used.
const { enforceRateLimit } = require('../../lib/security.js');
const { clientIp, exchangeCode, formBody, getRedis, issuerOrigin, rotateRefresh } = require('../../lib/oauth.js');

async function handler(req, res, deps) {
  deps = deps || {};
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'invalid_request', error_description: 'POST required' });
  }
  if (!issuerOrigin()) return res.status(503).json({ error: 'temporarily_unavailable', error_description: 'MCP_ISSUER is not configured' });
  if (!process.env.LIFEHUB_FIREBASE_UID) return res.status(503).json({ error: 'temporarily_unavailable', error_description: 'LIFEHUB_FIREBASE_UID is not configured' });
  const redis = deps.redis || getRedis();
  if (!redis) return res.status(503).json({ error: 'temporarily_unavailable', error_description: 'Token storage is not configured' });
  const type = String((req.headers && req.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') {
    return res.status(400).json({ error: 'invalid_request', error_description: 'Use application/x-www-form-urlencoded' });
  }
  if (!deps.redis && !await enforceRateLimit(res, 'mcp-token', clientIp(req), 60, 60)) return;
  const params = formBody(req);
  try {
    let result;
    if (params.grant_type === 'authorization_code') result = await exchangeCode(redis, params, Date.now());
    else if (params.grant_type === 'refresh_token') result = await rotateRefresh(redis, params, Date.now());
    else result = { error: 'unsupported_grant_type', error_description: 'Unsupported grant_type' };
    if (result.tokens) return res.status(200).json(result.tokens);
    return res.status(result.error === 'invalid_client' ? 401 : 400).json(result);
  } catch (error) {
    console.error('Token grant failed:', error.message);
    return res.status(503).json({ error: 'temporarily_unavailable', error_description: 'Token storage unavailable' });
  }
}

module.exports = function (req, res) { return handler(req, res); };
module.exports.handler = handler;
