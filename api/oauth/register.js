'use strict';
// RFC 7591 dynamic client registration. Only Claude's callbacks are accepted.
const { assertBodySize, enforceRateLimit } = require('../../lib/security.js');
const { allowedRedirectUri, clientIp, getRedis, issuerOrigin, registerClient } = require('../../lib/oauth.js');

function invalid(res, error, description) {
  return res.status(400).json({ error: error, error_description: description });
}

function validateRegistration(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_client_metadata', description: 'Expected a JSON object' };
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 4 || !uris.every(allowedRedirectUri)) {
    return { error: 'invalid_redirect_uri', description: 'Only Claude connector callbacks are allowed' };
  }
  if (body.grant_types !== undefined && (!Array.isArray(body.grant_types) ||
      !body.grant_types.every(function (value) { return value === 'authorization_code' || value === 'refresh_token'; }))) {
    return { error: 'invalid_client_metadata', description: 'Unsupported grant_types' };
  }
  if (body.response_types !== undefined && (!Array.isArray(body.response_types) ||
      !body.response_types.every(function (value) { return value === 'code'; }))) {
    return { error: 'invalid_client_metadata', description: 'Unsupported response_types' };
  }
  const name = typeof body.client_name === 'string' ? body.client_name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) : '';
  return { redirect_uris: Array.from(new Set(uris)), client_name: name || null };
}

async function handler(req, res, deps) {
  deps = deps || {};
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!issuerOrigin()) return res.status(503).json({ error: 'MCP_ISSUER is not configured' });
  const redis = deps.redis || getRedis();
  if (!redis) return res.status(503).json({ error: 'Client storage is not configured' });
  if (!assertBodySize(req, res, 8 * 1024)) return;
  if (!deps.redis && !await enforceRateLimit(res, 'mcp-register', clientIp(req), 20, 60 * 60)) return;
  const input = validateRegistration(req.body);
  if (input.error) return invalid(res, input.error, input.description);
  try {
    const record = await registerClient(redis, input, Date.now());
    const out = {
      client_id: record.client_id,
      client_id_issued_at: Math.floor(record.iat / 1000),
      redirect_uris: record.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    };
    if (record.client_name) out.client_name = record.client_name;
    return res.status(201).json(out);
  } catch (error) {
    console.error('Client registration failed:', error.message);
    return res.status(503).json({ error: 'Client storage unavailable' });
  }
}

module.exports = function (req, res) { return handler(req, res); };
module.exports.handler = handler;
module.exports.validateRegistration = validateRegistration;
