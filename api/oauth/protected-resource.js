'use strict';
// RFC 9728 protected resource metadata for /mcp.
const { issuerOrigin } = require('../../lib/oauth.js');

module.exports = function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const issuer = issuerOrigin();
  if (!issuer) return res.status(503).json({ error: 'MCP_ISSUER is not configured' });
  return res.status(200).json({
    resource: issuer + '/mcp',
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    resource_name: 'Life Hub'
  });
};
