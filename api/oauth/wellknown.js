'use strict';
// OAuth discovery documents, served from one function to stay within the
// Vercel Hobby function limit. vercel.json rewrites pass ?doc=resource
// (RFC 9728 protected resource metadata for /mcp) or ?doc=server
// (RFC 8414 authorization server metadata).
const { issuerOrigin } = require('../../lib/oauth.js');

function protectedResource(issuer) {
  return {
    resource: issuer + '/mcp',
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    resource_name: 'Life Hub'
  };
}

function authorizationServer(issuer) {
  return {
    issuer: issuer,
    authorization_endpoint: issuer + '/oauth/authorize',
    token_endpoint: issuer + '/oauth/token',
    registration_endpoint: issuer + '/oauth/register',
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none']
  };
}

module.exports = function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const doc = req.query && req.query.doc;
  const build = doc === 'resource' ? protectedResource : doc === 'server' ? authorizationServer : null;
  if (!build) return res.status(404).json({ error: 'Not found' });
  const issuer = issuerOrigin();
  if (!issuer) return res.status(503).json({ error: 'MCP_ISSUER is not configured' });
  return res.status(200).json(build(issuer));
};
