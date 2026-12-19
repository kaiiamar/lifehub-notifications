'use strict';

const { Redis } = require('@upstash/redis');
const webpush = require('web-push');
const { assertBodySize, requireServiceBearer } = require('../lib/security.js');
const { eligibleOccurrence, isRetiredReminder, localParts, normalizeSchedule, validDateKey, validTimeZone } = require('../lib/reminder-schedule.js');
const { listSubscriptions, sendToAll } = require('../lib/push-subscriptions.js');
const tools = require('../lib/lifehub-tools.js');

function validCallbackReminder(body) {
  if (!body || typeof body.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(body.id)) return false;
  if (!normalizeSchedule(body.schedule) || !validTimeZone(body.timeZone)) return false;
  if (body.startDate && !validDateKey(body.startDate)) return false;
  if (body.endDate && !validDateKey(body.endDate)) return false;
  if (body.startDate && body.endDate && body.startDate > body.endDate) return false;
  return true;
}

// QStash schedule bodies are fixed, so the today-v2 text is built at send time
// from the day's plan (with moves) and payday. Other reminders send as stored.
async function reminderMessage(id, message, dateKey, load) {
  if (id !== 'today-v2') return message;
  let domains = {};
  try { domains = (await load(['movementOverrides'])) || {}; } catch (error) {
    console.error('Reminder plan load failed:', error.message);
  }
  return tools.todayPlanMessage(domains, dateKey);
}

function defaultLoad(names) {
  const { getFirebaseApp } = require('../lib/firebase.js');
  return tools.loadDomains(getFirebaseApp().firestore(), process.env.LIFEHUB_USER_ID || 'kai', names);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireServiceBearer(req, res, 'QSTASH_CALLBACK_SECRET')) return;
  if (!assertBodySize(req, res, 4096)) return;

  const { userId, id, label, emoji, message, schedule, startDate, endDate, timeZone } = req.body || {};
  const expectedUid = process.env.LIFEHUB_FIREBASE_UID;
  if (!expectedUid) return res.status(503).json({ error: 'LIFEHUB_FIREBASE_UID is not configured' });
  if (userId !== expectedUid) return res.status(403).json({ error: 'Forbidden' });
  if (isRetiredReminder(id)) return res.status(200).json({ ok: true, skipped: true, retired: true });
  if (!validCallbackReminder({ id, schedule, startDate, endDate, timeZone })) {
    return res.status(400).json({ error: 'Invalid reminder schedule' });
  }
  if (String(label || '').length > 80 || String(emoji || '').length > 24 || String(message || '').length > 280) {
    return res.status(400).json({ error: 'Reminder content is too long' });
  }
  if (!eligibleOccurrence({ schedule, startDate, endDate, timeZone }, new Date())) {
    return res.status(200).json({ ok: true, skipped: true });
  }
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_EMAIL) {
    return res.status(503).json({ error: 'Push notifications are not configured' });
  }

  const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
  const occurrence = localParts(new Date(), timeZone).dateKey;
  const dedupeKey = 'reminder-fired:' + userId + ':' + id + ':' + occurrence;
  let claimed = false;
  try {
    const result = await redis.set(dedupeKey, '1', { nx: true, ex: 35 * 24 * 60 * 60 });
    if (result === null) return res.status(200).json({ ok: true, deduplicated: true });
    claimed = true;
    const subscriptions = await listSubscriptions(redis, userId);
    if (!subscriptions.length) {
      await redis.del(dedupeKey);
      return res.status(404).json({ error: 'No subscription found' });
    }
    const body = await reminderMessage(id, message, occurrence, defaultLoad);
    webpush.setVapidDetails(process.env.VAPID_EMAIL, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    const delivery = await sendToAll(redis, userId, subscriptions, JSON.stringify({
      title: (emoji || '') + ' ' + (label || 'Reminder'),
      body: body || 'Time to check in!',
      // Relative, so the service worker resolves it against its own scope on
      // either frontend origin.
      icon: 'icon-192.jpg',
      tag: id + ':' + occurrence
    }), function (subscription, payload) { return webpush.sendNotification(subscription, payload); });
    // The claim stays once any device received it, so a retry never repeats it.
    if (delivery.sent > 0) return res.status(200).json({ ok: true, sent: delivery.sent, pruned: delivery.pruned, failed: delivery.failed });
    await redis.del(dedupeKey);
    claimed = false;
    return res.status(500).json({ error: 'Push failed' });
  } catch (error) {
    if (claimed) {
      try { await redis.del(dedupeKey); } catch (cleanupError) { console.error('Reminder dedupe cleanup failed:', cleanupError.message); }
    }
    console.error('Send-one error:', error.statusCode || error.message);
    return res.status(500).json({ error: 'Push failed' });
  }
};

module.exports.validCallbackReminder = validCallbackReminder;
module.exports.reminderMessage = reminderMessage;
