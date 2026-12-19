'use strict';

// Web Push subscriptions, one per device endpoint.
// `subs:<uid>` is a Redis hash: field = sha256(endpoint), value = JSON
// { endpoint, keys, updatedAt }. The pre-v95 single key `sub:<uid>` is still
// read and kept as a mirror of the latest device, so the device subscribed
// before v95 keeps receiving pushes and a rollback to the old backend works.

const crypto = require('crypto');

const MAX_SUBSCRIPTIONS = 10;

function legacyKey(uid) { return 'sub:' + uid; }
function hashKey(uid) { return 'subs:' + uid; }
function fieldFor(endpoint) { return crypto.createHash('sha256').update(String(endpoint)).digest('hex'); }

// Upstash deserialises JSON values automatically; older values may be strings.
function parseSubscription(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch (error) { return null; }
  }
  if (!value || typeof value !== 'object' || typeof value.endpoint !== 'string' || !value.keys) return null;
  return value;
}

async function listSubscriptions(redis, uid) {
  const results = await Promise.all([redis.hgetall(hashKey(uid)), redis.get(legacyKey(uid))]);
  const byEndpoint = new Map();
  const hash = results[0] || {};
  Object.keys(hash).forEach(function (field) {
    const sub = parseSubscription(hash[field]);
    if (sub) byEndpoint.set(sub.endpoint, sub);
  });
  const legacy = parseSubscription(results[1]);
  if (legacy && !byEndpoint.has(legacy.endpoint)) byEndpoint.set(legacy.endpoint, legacy);
  return Array.from(byEndpoint.values());
}

// Saves one device and returns how many devices are now stored.
async function saveSubscription(redis, uid, subscription, now) {
  const record = JSON.stringify({ endpoint: subscription.endpoint, keys: subscription.keys, updatedAt: now || Date.now() });
  const legacy = parseSubscription(await redis.get(legacyKey(uid)));
  if (legacy && legacy.endpoint !== subscription.endpoint) {
    // Copy the pre-v95 device into the hash before the mirror is overwritten.
    await redis.hsetnx(hashKey(uid), fieldFor(legacy.endpoint),
      JSON.stringify({ endpoint: legacy.endpoint, keys: legacy.keys, updatedAt: legacy.updatedAt || 0 }));
  }
  await redis.hset(hashKey(uid), { [fieldFor(subscription.endpoint)]: record });
  await redis.set(legacyKey(uid), record);

  const hash = (await redis.hgetall(hashKey(uid))) || {};
  const fields = Object.keys(hash);
  if (fields.length <= MAX_SUBSCRIPTIONS) return fields.length;
  const oldest = fields
    .map(function (field) { const sub = parseSubscription(hash[field]); return { field: field, at: (sub && sub.updatedAt) || 0 }; })
    .sort(function (left, right) { return left.at - right.at; })
    .slice(0, fields.length - MAX_SUBSCRIPTIONS)
    .map(function (item) { return item.field; });
  await redis.hdel(hashKey(uid), ...oldest);
  return MAX_SUBSCRIPTIONS;
}

async function removeSubscription(redis, uid, endpoint) {
  await redis.hdel(hashKey(uid), fieldFor(endpoint));
  const legacy = parseSubscription(await redis.get(legacyKey(uid)));
  if (legacy && legacy.endpoint === endpoint) await redis.del(legacyKey(uid));
}

// Sends one payload to every device. 404/410 from the push service means the
// device unsubscribed, so it is pruned; other failures are counted and logged.
async function sendToAll(redis, uid, subscriptions, payload, send) {
  const result = { total: subscriptions.length, sent: 0, pruned: 0, failed: 0 };
  await Promise.all(subscriptions.map(async function (sub) {
    try {
      await send({ endpoint: sub.endpoint, keys: sub.keys }, payload);
      result.sent++;
    } catch (error) {
      if (error && (error.statusCode === 404 || error.statusCode === 410)) {
        result.pruned++;
        try { await removeSubscription(redis, uid, sub.endpoint); } catch (cleanupError) {
          console.error('Push subscription prune failed:', cleanupError.message);
        }
      } else {
        result.failed++;
        console.error('Push send failed:', (error && (error.statusCode || error.message)) || 'unknown');
      }
    }
  }));
  return result;
}

module.exports = {
  MAX_SUBSCRIPTIONS,
  fieldFor,
  hashKey,
  legacyKey,
  listSubscriptions,
  removeSubscription,
  saveSubscription,
  sendToAll
};
