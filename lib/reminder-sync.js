'use strict';

const crypto = require('crypto');
const { cronForSchedule, isRetiredReminder, localParts } = require('./reminder-schedule.js');

function scheduleIdFor(userId, reminderId) {
  const owner = crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 20);
  return 'lifehub-' + owner + '-' + reminderId;
}

function parseBody(schedule) {
  try {
    const body = JSON.parse(schedule.body);
    return body && typeof body === 'object' ? body : {};
  } catch (error) { return {}; }
}

function parseUrl(value) {
  try { return new URL(value); } catch (error) { return null; }
}

// True for schedules this backend created. Older releases used other user ids,
// random schedule ids and per-deployment Vercel hosts, so those count too.
// Schedules of any other project in the same QStash account never match.
function isLifeHubSchedule(schedule, baseUrl) {
  if (parseBody(schedule).__telegram === true) return true;
  const target = parseUrl(schedule.destination);
  const base = parseUrl(baseUrl);
  if (!target || !base) return false;
  const ownHost = target.hostname === base.hostname ||
    /^lifehub-notifications(-[a-z0-9-]+)?\.vercel\.app$/.test(target.hostname);
  return ownHost && (target.pathname === '/api/send-one' || target.pathname.startsWith('/api/telegram/'));
}

// Makes QStash match the enabled reminders. Leftovers go first, because the
// QStash free plan allows 10 schedules and they can use up every slot. Current
// reminders are updated in place, so a failure never leaves fewer than before.
async function syncSchedules(qstash, options) {
  const { userId, reminders, baseUrl, callbackSecret } = options;
  const now = options.now || new Date();
  const wanted = reminders.filter(function (reminder) {
    if (!reminder.enabled || isRetiredReminder(reminder.id)) return false;
    return !(reminder.endDate && localParts(now, reminder.timeZone).dateKey > reminder.endDate);
  });
  const wantedIds = new Set(wanted.map(function (reminder) { return scheduleIdFor(userId, reminder.id); }));

  let removed = 0;
  for (const schedule of await qstash.schedules.list()) {
    if (wantedIds.has(schedule.scheduleId)) continue;
    if (parseBody(schedule).userId !== userId && !isLifeHubSchedule(schedule, baseUrl)) continue;
    try {
      await qstash.schedules.delete(schedule.scheduleId);
      removed++;
    } catch (error) {
      // Another device's sync may have removed it already.
      console.error('Schedule cleanup failed:', error.message);
    }
  }

  for (const reminder of wanted) {
    await qstash.schedules.create({
      destination: baseUrl.replace(/\/$/, '') + '/api/send-one',
      scheduleId: scheduleIdFor(userId, reminder.id),
      cron: cronForSchedule(reminder.schedule, reminder.timeZone),
      body: JSON.stringify({
        userId: userId,
        id: reminder.id,
        label: reminder.label,
        emoji: reminder.emoji,
        message: reminder.message,
        schedule: reminder.schedule,
        startDate: reminder.startDate,
        endDate: reminder.endDate,
        timeZone: reminder.timeZone
      }),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + callbackSecret
      }
    });
  }
  return { scheduled: wanted.length, removed: removed };
}

module.exports = { isLifeHubSchedule, scheduleIdFor, syncSchedules };
