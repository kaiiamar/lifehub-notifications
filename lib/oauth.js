'use strict';
// OAuth 2.1 token broker for the read-only Life Hub MCP connector.
// Identity is proven only by a Firebase ID token bound to LIFEHUB_FIREBASE_UID;
// this module issues short-lived opaque tokens after that check. Only SHA-256
// hashes of codes and tokens are stored in Redis.
const crypto = require('crypto');
const { Redis } = require('@upstash/redis');

const CLAUDE_REDIRECT_URIS = Object.freeze([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback'
]);
const CODE_TTL_SECONDS = 60;
const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const CLIENT_TTL_SECONDS = 365 * 24 * 60 * 60;
const REVOKE_KEY = 'mcp:revoke-before';
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CLIENT_ID_PATTERN = /^lh_[A-Za-z0-9_-]{22}$/;

let redisClient = null;

function getRedis() {
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) return null;
  if (!redisClient) redisClient = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
  return redisClient;
}

// MCP_ISSUER must be a bare HTTPS origin. Anything else fails closed.
function issuerOrigin() {
  const raw = String(process.env.MCP_ISSUER || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    return url.origin;
  } catch (error) {
    return null;
  }
}

function resourceMetadataUrl(issuer) {
  return issuer + '/.well-known/oauth-protected-resource';
}

function allowedRedirectUri(uri) {
  return typeof uri === 'string' && CLAUDE_REDIRECT_URIS.indexOf(uri) !== -1;
}

function validClientId(value) {
  return typeof value === 'string' && CLIENT_ID_PATTERN.test(value);
}

function validChallenge(challenge, method) {
  return method === 'S256' && typeof challenge === 'string' && CHALLENGE_PATTERN.test(challenge);
}

function timingSafeStringEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// PKCE S256 only: BASE64URL(SHA256(verifier)) === challenge.
function verifyPkce(verifier, challenge, method) {
  if (!validChallenge(challenge, method)) return false;
  if (typeof verifier !== 'string' || !VERIFIER_PATTERN.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return timingSafeStringEqual(computed, challenge);
}

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function parseStored(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (error) { return null; }
}

function parseRevokeBefore(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(String(value));
  // An unreadable kill-switch value revokes everything (fail closed).
  return Number.isFinite(parsed) ? parsed : Infinity;
}

async function revokedBefore(redis) {
  return parseRevokeBefore(await redis.get(REVOKE_KEY));
}

function isRevoked(record, cutoff) {
  if (!record || !Number.isFinite(Number(record.iat))) return true;
  return cutoff !== null && Number(record.iat) < cutoff;
}

function expectedUid() {
  return String(process.env.LIFEHUB_FIREBASE_UID || '');
}

async function registerClient(redis, input, now) {
  const clientId = 'lh_' + crypto.randomBytes(16).toString('base64url');
  const record = {
    client_id: clientId,
    redirect_uris: input.redirect_uris.slice(),
    client_name: input.client_name || null,
    iat: now
  };
  await redis.set('mcp:client:' + clientId, JSON.stringify(record), { ex: CLIENT_TTL_SECONDS });
  return record;
}

async function getClient(redis, clientId) {
  if (!validClientId(clientId)) return null;
  return parseStored(await redis.get('mcp:client:' + clientId));
}

async function issueAuthCode(redis, details, now) {
  const code = randomToken();
  const record = {
    client_id: details.client_id,
    redirect_uri: details.redirect_uri,
    code_challenge: details.code_challenge,
    uid: details.uid,
    iat: now
  };
  await redis.set('mcp:code:' + hashToken(code), JSON.stringify(record), { ex: CODE_TTL_SECONDS });
  return code;
}

async function issueTokenPair(redis, clientId, uid, now) {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const record = JSON.stringify({ client_id: clientId, uid: uid, iat: now });
  await redis.set('mcp:access:' + hashToken(accessToken), record, { ex: ACCESS_TTL_SECONDS });
  await redis.set('mcp:refresh:' + hashToken(refreshToken), record, { ex: REFRESH_TTL_SECONDS });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: refreshToken
  };
}

function grantError(code, description) {
  return { error: code, error_description: description };
}

// authorization_code grant. The code is deleted on first read (single use).
async function exchangeCode(redis, params, now) {
  if (typeof params.code !== 'string' || !params.code) return grantError('invalid_request', 'code is required');
  const record = parseStored(await redis.getdel('mcp:code:' + hashToken(params.code)));
  if (!record) return grantError('invalid_grant', 'Authorization code is invalid or expired');
  if (!Number.isFinite(Number(record.iat)) || now - Number(record.iat) > CODE_TTL_SECONDS * 1000) {
    return grantError('invalid_grant', 'Authorization code is invalid or expired');
  }
  if (!timingSafeStringEqual(params.client_id, record.client_id)) return grantError('invalid_grant', 'Client mismatch');
  if (!timingSafeStringEqual(params.redirect_uri, record.redirect_uri)) return grantError('invalid_grant', 'Redirect URI mismatch');
  if (!verifyPkce(params.code_verifier, record.code_challenge, 'S256')) return grantError('invalid_grant', 'PKCE verification failed');
  if (!expectedUid() || !timingSafeStringEqual(record.uid, expectedUid())) return grantError('invalid_grant', 'Authorization is no longer valid');
  if (isRevoked(record, await revokedBefore(redis))) return grantError('invalid_grant', 'Authorization has been revoked');
  if (!await getClient(redis, record.client_id)) return grantError('invalid_client', 'Client is not registered');
  return { tokens: await issueTokenPair(redis, record.client_id, record.uid, now) };
}

// refresh_token grant. The old refresh token is deleted before a new pair is issued.
async function rotateRefresh(redis, params, now) {
  if (typeof params.refresh_token !== 'string' || !params.refresh_token) return grantError('invalid_request', 'refresh_token is required');
  const record = parseStored(await redis.getdel('mcp:refresh:' + hashToken(params.refresh_token)));
  if (!record) return grantError('invalid_grant', 'Refresh token is invalid or expired');
  if (!timingSafeStringEqual(params.client_id, record.client_id)) return grantError('invalid_grant', 'Client mismatch');
  if (!expectedUid() || !timingSafeStringEqual(record.uid, expectedUid())) return grantError('invalid_grant', 'Authorization is no longer valid');
  if (isRevoked(record, await revokedBefore(redis))) return grantError('invalid_grant', 'Authorization has been revoked');
  if (!await getClient(redis, record.client_id)) return grantError('invalid_client', 'Client is not registered');
  return { tokens: await issueTokenPair(redis, record.client_id, record.uid, now) };
}

async function verifyAccessToken(redis, token, now) {
  if (typeof token !== 'string' || !token || token.length > 512) return null;
  const record = parseStored(await redis.get('mcp:access:' + hashToken(token)));
  if (!record) return null;
  if (!Number.isFinite(Number(record.iat)) || now - Number(record.iat) > ACCESS_TTL_SECONDS * 1000) return null;
  if (!expectedUid() || !timingSafeStringEqual(record.uid, expectedUid())) return null;
  if (isRevoked(record, await revokedBefore(redis))) return null;
  return record;
}

function clientIp(req) {
  const forwarded = String((req.headers && (req.headers['x-real-ip'] || req.headers['x-forwarded-for'])) || '');
  return forwarded.split(',')[0].trim().slice(0, 64) || 'unknown';
}

// Vercel parses form and JSON bodies; accept a raw string as a fallback.
function formBody(req) {
  const body = req.body;
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return body;
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    const out = {};
    new URLSearchParams(String(body)).forEach(function (value, key) { out[key] = value; });
    return out;
  }
  return {};
}

module.exports = {
  ACCESS_TTL_SECONDS,
  CLAUDE_REDIRECT_URIS,
  CODE_TTL_SECONDS,
  REFRESH_TTL_SECONDS,
  REVOKE_KEY,
  allowedRedirectUri,
  clientIp,
  exchangeCode,
  formBody,
  getClient,
  getRedis,
  hashToken,
  issueAuthCode,
  issuerOrigin,
  registerClient,
  resourceMetadataUrl,
  rotateRefresh,
  timingSafeStringEqual,
  validChallenge,
  validClientId,
  verifyAccessToken,
  verifyPkce
};
