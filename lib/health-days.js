'use strict';
// Read-only: the saved Apple Health steps and water, for the signed-in Life Hub app.
// The app can't read healthDays itself, because Firestore rules only open domains/* to it.
// Served by api/vapid-key.js to stay within the Vercel Hobby function limit (see vercel.json).
// Weight, food and workouts are left out on purpose: the app has its own weight and workout logs.
const { getFirebaseApp } = require('./firebase.js');
const { appHealthDays, healthStore, readRange } = require('./daily-health.js');
const { enforceRateLimit, handleCors, requireFirebaseUser } = require('./security.js');

module.exports = async function handler(req, res) {
  if (!handleCors(req, res, ['GET', 'OPTIONS'])) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const user = await requireFirebaseUser(req, res);
  if (!user) return;
  if (!await enforceRateLimit(res, 'health-days', user.uid, 60, 60 * 60)) return;
  try {
    const range = readRange({}, new Date());
    const rows = await healthStore(getFirebaseApp().firestore(), process.env.LIFEHUB_USER_ID || 'kai').read(range.from, range.to);
    return res.status(200).json({ days: appHealthDays(rows) });
  } catch (error) {
    console.error('Health days error:', error.message);
    return res.status(500).json({ error: 'Server error' });
  }
};
