'use strict';
// OAuth authorization endpoint.
// GET renders a Life Hub sign-in page (Firebase email/password, like the app).
// POST verifies the Firebase ID token, binds it to LIFEHUB_FIREBASE_UID and
// redirects to Claude with a single-use 60-second code.
const crypto = require('crypto');
const { enforceRateLimit } = require('../../lib/security.js');
const {
  allowedRedirectUri, clientIp, formBody, getClient, getRedis, issueAuthCode, issuerOrigin,
  timingSafeStringEqual, validChallenge
} = require('../../lib/oauth.js');

const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/10.8.0/';
const SDK_INTEGRITY = {
  'firebase-app-compat.js': 'sha384-4gq9w/AGf72FXdNQ3Kn3EqWP7633NbCMjpYHt8YCZyXf23o2opcuAr4cif41tLrC',
  'firebase-auth-compat.js': 'sha384-xtdq4MQqPj1dB5DQsuw9O7dh4kHhMP/Wp5u8O1jiaWiou13ZfJIgiccjtVK2pBhL'
};
const HOST_PATTERN = /^[a-z0-9.-]{1,253}$/i;

function firebaseWebConfig() {
  try {
    const parsed = JSON.parse(String(process.env.FIREBASE_WEB_CONFIG || ''));
    if (!parsed || typeof parsed.apiKey !== 'string' || typeof parsed.projectId !== 'string' ||
        typeof parsed.authDomain !== 'string' || !HOST_PATTERN.test(parsed.authDomain)) return null;
    const out = { apiKey: parsed.apiKey, authDomain: parsed.authDomain, projectId: parsed.projectId };
    if (typeof parsed.appId === 'string') out.appId = parsed.appId;
    return out;
  } catch (error) {
    return null;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

// JSON placed in a non-executable <script type="application/json"> island.
function jsonIsland(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function securityHeaders(res, nonce, authDomain) {
  const csp = [
    "default-src 'none'",
    nonce ? "script-src 'nonce-" + nonce + "' https://www.gstatic.com" : "script-src 'none'",
    nonce ? "style-src 'nonce-" + nonce + "'" : "style-src 'none'",
    'connect-src https://identitytoolkit.googleapis.com https://securetoken.googleapis.com',
    authDomain ? 'frame-src https://' + authDomain : "frame-src 'none'",
    "img-src 'self' data:",
    "form-action 'self' https://claude.ai https://claude.com",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join('; ');
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

const STYLE = 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#FBF6EE;color:#2B1620;font-family:Georgia,"Times New Roman",serif}' +
  'main{width:min(420px,92vw);background:#fff;border:1px solid #E8D9C4;border-radius:18px;padding:28px;box-shadow:0 10px 30px rgba(82,28,58,.10)}' +
  'h1{margin:0 0 8px;color:#7D183F;font-size:26px}p{margin:0 0 18px;line-height:1.5;font-family:system-ui,sans-serif;font-size:15px}' +
  'label{display:block;margin:0 0 12px;font:600 13px system-ui,sans-serif;color:#521C3A}input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:11px 12px;border:1px solid #D9C6AA;border-radius:10px;font-size:16px}' +
  'button{width:100%;padding:12px;border:0;border-radius:999px;background:#7D183F;color:#fff;font:600 16px system-ui,sans-serif;cursor:pointer}button:disabled{opacity:.6}' +
  '.lh-kicker{font:700 11px system-ui,sans-serif;letter-spacing:.12em;color:#B08A45;margin-bottom:6px}#lh-status{min-height:20px;margin:12px 0 0;color:#521C3A}';

function page(res, status, nonce, authDomain, body) {
  securityHeaders(res, nonce, authDomain);
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>Connect Life Hub to Claude</title>' +
    '<style nonce="' + escapeHtml(nonce) + '">' + STYLE + '</style></head><body><main>' + body + '</main></body></html>');
}

// Fixed messages only; request values are never placed in error pages.
function messagePage(res, status, title, message) {
  const nonce = crypto.randomBytes(16).toString('base64');
  return page(res, status, nonce, null, '<div class="lh-kicker">LIFE HUB</div><h1>' + escapeHtml(title) + '</h1><p>' + escapeHtml(message) + '</p>');
}

function signInPage(res, firebase, params) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const config = jsonIsland({ firebase: firebase, params: params });
  const scripts = Object.keys(SDK_INTEGRITY).map(function (file) {
    return '<script src="' + FIREBASE_SDK + file + '" integrity="' + SDK_INTEGRITY[file] + '" crossorigin="anonymous" nonce="' + nonce + '"></script>';
  }).join('');
  const script = '(function(){var cfg=JSON.parse(document.getElementById("lh-config").textContent);' +
    'var form=document.getElementById("lh-signin"),status=document.getElementById("lh-status"),button=document.getElementById("lh-submit");' +
    'firebase.initializeApp(cfg.firebase);var auth=firebase.auth();' +
    'form.addEventListener("submit",function(event){event.preventDefault();status.textContent="Signing in…";button.disabled=true;' +
    'var email=document.getElementById("lh-email").value.trim(),password=document.getElementById("lh-password").value;' +
    'auth.setPersistence(firebase.auth.Auth.Persistence.NONE).then(function(){return auth.signInWithEmailAndPassword(email,password)})' +
    '.then(function(cred){return cred.user.getIdToken(true)}).then(function(token){' +
    'var out=document.createElement("form");out.method="POST";out.action="/oauth/authorize";' +
    'var fields=Object.assign({},cfg.params,{id_token:token});Object.keys(fields).forEach(function(name){' +
    'var input=document.createElement("input");input.type="hidden";input.name=name;input.value=fields[name];out.appendChild(input)});' +
    'document.body.appendChild(out);status.textContent="Connecting…";out.submit()})' +
    '.catch(function(){status.textContent="Sign-in failed. Check your email and password and try again.";button.disabled=false;' +
    'document.getElementById("lh-password").value=""})})})();';
  return page(res, 200, nonce, firebase.authDomain,
    '<div class="lh-kicker">LIFE HUB</div><h1>Connect Life Hub to Claude</h1>' +
    '<p>Claude can read summaries of your savings, side income, workouts and daily health figures, and save daily health figures. It cannot change anything else in Life Hub.</p>' +
    '<form id="lh-signin" autocomplete="on"><label>Email<input id="lh-email" type="email" autocomplete="username" required></label>' +
    '<label>Password<input id="lh-password" type="password" autocomplete="current-password" required></label>' +
    '<button id="lh-submit" type="submit">Sign in with Life Hub</button><p id="lh-status" role="status" aria-live="polite"></p></form>' +
    '<script type="application/json" id="lh-config">' + config + '</script>' + scripts +
    '<script nonce="' + nonce + '">' + script + '</script>');
}

// Returns the clean OAuth params or null. Checks the registered client too.
async function validateRequest(redis, input) {
  const state = input.state;
  if (input.response_type !== 'code') return null;
  if (!allowedRedirectUri(input.redirect_uri)) return null;
  if (!validChallenge(input.code_challenge, input.code_challenge_method)) return null;
  if (typeof state !== 'string' || !state || state.length > 1024 || /[\u0000-\u001f\u007f]/.test(state)) return null;
  const client = await getClient(redis, input.client_id);
  if (!client || !Array.isArray(client.redirect_uris) || client.redirect_uris.indexOf(input.redirect_uri) === -1) return null;
  return {
    response_type: 'code',
    client_id: input.client_id,
    redirect_uri: input.redirect_uri,
    code_challenge: input.code_challenge,
    code_challenge_method: 'S256',
    state: state
  };
}

async function handler(req, res, deps) {
  deps = deps || {};
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return messagePage(res, 405, 'Not available', 'This address only supports Life Hub sign-in.');
  }
  const issuer = issuerOrigin();
  const firebase = firebaseWebConfig();
  const redis = deps.redis || getRedis();
  if (!issuer || !firebase || !process.env.LIFEHUB_FIREBASE_UID || !redis) {
    return messagePage(res, 503, 'Not configured', 'The Life Hub connector is not configured yet.');
  }
  if (!deps.redis && !await enforceRateLimit(res, 'mcp-authorize', clientIp(req), 30, 10 * 60)) return;
  const input = req.method === 'GET' ? (req.query || {}) : formBody(req);
  let params;
  try {
    params = await validateRequest(redis, input);
  } catch (error) {
    console.error('Authorize validation failed:', error.message);
    return messagePage(res, 503, 'Unavailable', 'Life Hub sign-in is unavailable right now. Try again shortly.');
  }
  if (!params) return messagePage(res, 400, 'Invalid request', 'This sign-in link is not valid. Start again from Claude.');
  if (req.method === 'GET') return signInPage(res, firebase, params);

  const origin = String((req.headers && req.headers.origin) || '');
  if (origin && origin !== 'null' && origin !== issuer) return messagePage(res, 403, 'Not allowed', 'This sign-in request was not sent from Life Hub.');
  const idToken = typeof input.id_token === 'string' ? input.id_token : '';
  if (!idToken || idToken.length > 4096) return messagePage(res, 401, 'Sign-in required', 'Sign in with your Life Hub account to continue.');
  let decoded;
  try {
    const verify = deps.verifyIdToken || function (token) {
      const { getFirebaseApp } = require('../../lib/firebase.js');
      return getFirebaseApp().auth().verifyIdToken(token, true);
    };
    decoded = await verify(idToken);
  } catch (error) {
    return messagePage(res, 401, 'Sign-in failed', 'Your sign-in could not be verified. Start again from Claude.');
  }
  if (!decoded || !timingSafeStringEqual(decoded.uid, process.env.LIFEHUB_FIREBASE_UID)) {
    return messagePage(res, 403, 'Access denied', 'This account cannot connect Life Hub to Claude.');
  }
  let code;
  try {
    code = await issueAuthCode(redis, {
      client_id: params.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      uid: decoded.uid
    }, Date.now());
  } catch (error) {
    console.error('Authorization code storage failed:', error.message);
    return messagePage(res, 503, 'Unavailable', 'Life Hub sign-in is unavailable right now. Try again shortly.');
  }
  const target = new URL(params.redirect_uri);
  target.searchParams.set('code', code);
  target.searchParams.set('state', params.state);
  securityHeaders(res, null, null);
  res.statusCode = 302;
  res.setHeader('Location', target.toString());
  return res.end();
}

module.exports = function (req, res) { return handler(req, res); };
module.exports.handler = handler;
module.exports.escapeHtml = escapeHtml;
module.exports.jsonIsland = jsonIsland;
