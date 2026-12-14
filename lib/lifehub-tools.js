'use strict';
// Read-only summaries of Life Hub domain documents for the MCP connector.
// Every function returns an explicit allowlist of keys: numbers, dates and
// names only. Notes, free text, metrics and body data are never copied.
const TIME_ZONE = 'Europe/London';
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_HISTORY_POINTS = 400;
const R3_EFFECTIVE_DATE = '2026-11-23';
const R3_PLAN_ID = 'daily-basics-recurring-2026';
// Mirrors DAILY_BASICS_RECURRING_PLAN_R3 in the app (js/training-plan-v1.js).
const R3_WEEK = {
  1: { code: 'UPPER-A', label: 'Upper A', kind: 'strength', required: true },
  2: { code: 'MOBILITY-PILATES', label: 'Mobility + Pilates', kind: 'recovery', required: false },
  3: { code: 'LOWER-A', label: 'Lower A', kind: 'strength', required: true },
  4: { code: 'UPPER-B', label: 'Upper B', kind: 'strength', required: true },
  5: { code: 'CARDIO', label: '25-minute cycle + 20-minute StairMaster', kind: 'cardio', required: false },
  6: { code: 'LOWER-B', label: 'Lower B', kind: 'strength', required: true },
  0: { code: 'EXTRA-LONG-WALK', label: 'Minimum 90-minute walk', kind: 'walk', required: true }
};
const ALTERNATIVE_TYPES = ['Hike', 'Walk', 'Cycle', 'Pilates', 'Mobility', 'Other'];

const FINANCE_DOMAINS = ['savingsGoals', 'accounts', 'debts', 'income', 'expenses'];
const HISTORY_DOMAINS = ['savingsGoals', 'savingsDeposits', 'savingsWithdrawals'];
const FITNESS_DOMAINS = ['trainingSessions', 'workouts', 'movementOverrides', 'dailyCheckIns'];

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function list(value) {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function validDateKey(value) {
  const match = typeof value === 'string' && value.match(DATE_PATTERN);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
}

function londonDateKey(now) {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).forEach(function (part) { parts[part.type] = part.value; });
  return parts.year + '-' + parts.month + '-' + parts.day;
}

function addDays(key, amount) {
  const parts = key.split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + amount)).toISOString().slice(0, 10);
}

function dayOfWeek(key) {
  const parts = key.split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
}

function mondayOf(key) {
  return addDays(key, -((dayOfWeek(key) + 6) % 7));
}

function daysBetween(from, to) {
  const a = from.split('-').map(Number);
  const b = to.split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
}

// Integer pence, preferring the canonical *Pence field over the legacy pound value.
function pence(row, penceField, legacyField) {
  if (Number.isInteger(row[penceField])) return row[penceField];
  const legacy = Number(row[legacyField]);
  return Number.isFinite(legacy) ? Math.round(legacy * 100) : 0;
}

function optionalPence(row, penceField, legacyField) {
  if (Number.isInteger(row[penceField])) return row[penceField];
  if (row[legacyField] === undefined || row[legacyField] === null || row[legacyField] === '') return null;
  const legacy = Number(row[legacyField]);
  return Number.isFinite(legacy) ? Math.round(legacy * 100) : null;
}

function money(valuePence) {
  const whole = valuePence % 100 === 0;
  return new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency: 'GBP',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2
  }).format(valuePence / 100);
}

function safeName(value, fallback) {
  const clean = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  return clean ? clean.slice(0, 120) : fallback;
}

function depositGoal(domains, goalId) {
  const goals = list(domains.savingsGoals);
  if (goalId) return goals.find(function (goal) { return goal.id === goalId; }) || null;
  return goals.find(function (goal) { return typeof goal.name === 'string' && /deposit/i.test(goal.name); }) || null;
}

function entryYear(entry) {
  if (validDateKey(entry.date)) return entry.date.slice(0, 4);
  if (typeof entry.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(entry.createdAt)) return entry.createdAt.slice(0, 4);
  return null;
}

function sideTotal(entries, year) {
  return list(entries).reduce(function (sum, entry) {
    if (entry.stream !== 'side') return sum;
    const entryYearValue = entryYear(entry);
    if (entryYearValue !== null && entryYearValue !== year) return sum;
    return sum + pence(entry, 'amountPence', 'amount');
  }, 0);
}

function financeSummary(domains, options) {
  const now = options.now;
  const goal = depositGoal(domains, options.depositGoalId);
  let houseDeposit = null;
  if (goal) {
    const currentPence = pence(goal, 'currentPence', 'current');
    const targetPence = pence(goal, 'targetPence', 'target');
    houseDeposit = {
      name: safeName(goal.name, 'House deposit'),
      currentPence: currentPence,
      targetPence: targetPence,
      deadline: validDateKey(goal.deadline) ? goal.deadline : null,
      display: money(currentPence) + ' of ' + money(targetPence)
    };
  }
  const savingsAccounts = list(domains.accounts).filter(function (account) { return account.type === 'savings'; }).map(function (account) {
    return {
      name: safeName(account.name, 'Savings account'),
      balancePence: pence(account, 'balancePence', 'balance'),
      targetPence: optionalPence(account, 'targetPence', 'target')
    };
  });
  const debts = list(domains.debts);
  const debt = {
    totalBalancePence: debts.reduce(function (sum, row) { return sum + pence(row, 'balancePence', 'balance'); }, 0),
    totalStartingPence: debts.reduce(function (sum, row) {
      return sum + (Number.isInteger(row.startingBalancePence) || row.startingBalance !== undefined
        ? pence(row, 'startingBalancePence', 'startingBalance')
        : pence(row, 'balancePence', 'balance'));
    }, 0),
    count: debts.length
  };
  const incomePence = sideTotal(domains.income, '2027');
  const costsPence = sideTotal(domains.expenses, '2027');
  const profitPence = incomePence - costsPence;
  return {
    asOf: now.toISOString(),
    houseDeposit: houseDeposit,
    savingsAccounts: savingsAccounts,
    debt: debt,
    sideIncome2027: {
      incomePence: incomePence,
      costsPence: costsPence,
      profitPence: profitPence,
      display: money(profitPence) + ' profit'
    }
  };
}

function savingsHistory(domains, args, options) {
  const today = londonDateKey(options.now);
  const input = args || {};
  if (input.from !== undefined && !validDateKey(input.from)) return { error: 'from must be a real date in YYYY-MM-DD format' };
  if (input.to !== undefined && !validDateKey(input.to)) return { error: 'to must be a real date in YYYY-MM-DD format' };
  const to = input.to || today;
  let from = input.from || '2027-01-01';
  if (from > to) return { error: 'from must be on or before to' };
  if (daysBetween(from, to) + 1 > MAX_HISTORY_POINTS) from = addDays(to, -(MAX_HISTORY_POINTS - 1));
  const goal = depositGoal(domains, options.depositGoalId);
  if (!goal) return { goalName: null, points: [] };
  const net = {};
  function apply(rows, sign) {
    list(rows).forEach(function (row) {
      if (row.goalId !== goal.id || !validDateKey(row.date)) return;
      net[row.date] = (net[row.date] || 0) + sign * pence(row, 'amountPence', 'amount');
    });
  }
  apply(domains.savingsDeposits, 1);
  apply(domains.savingsWithdrawals, -1);
  // Work backwards from the current balance so opening balances are kept.
  let total = pence(goal, 'currentPence', 'current');
  Object.keys(net).forEach(function (date) { if (date > to) total -= net[date]; });
  const points = [];
  for (let day = to; day >= from; day = addDays(day, -1)) {
    points.push({ date: day, totalPence: total });
    total -= net[day] || 0;
  }
  points.reverse();
  return { goalName: safeName(goal.name, 'House deposit'), points: points };
}

// ---- Fitness (mirrors js/winter-arc.js R3 rules and legacy session rules) ----

function r3OccurrenceId(key, code) {
  return R3_PLAN_ID + '__R3__' + key + '__' + code;
}

function fixedOccurrence(key) {
  if (!validDateKey(key) || key < R3_EFFECTIVE_DATE) return null;
  const base = R3_WEEK[dayOfWeek(key)];
  return Object.assign({ id: r3OccurrenceId(key, base.code), date: key, originalDate: key }, base);
}

function weekRecord(domains, key) {
  const root = domains.movementOverrides;
  if (!isRecord(root)) return null;
  const record = root[mondayOf(key)];
  return isRecord(record) ? record : null;
}

function effectiveOccurrence(domains, key) {
  const record = weekRecord(domains, key);
  const moves = record && isRecord(record.moves) ? record.moves : {};
  const movedId = Object.keys(moves).find(function (id) { return isRecord(moves[id]) && moves[id].toDate === key; });
  if (movedId) {
    const move = moves[movedId];
    const original = fixedOccurrence(move.fromDate);
    if (!original || original.id !== move.occurrenceId || original.code !== move.code) return null;
    return Object.assign({}, original, { date: key, originalDate: move.fromDate });
  }
  const base = fixedOccurrence(key);
  if (base && moves[base.id]) return null;
  return base;
}

function occurrenceCompleted(domains, occurrence) {
  const record = weekRecord(domains, occurrence.date);
  const entry = record && isRecord(record.completions) ? record.completions[occurrence.id] : null;
  if (isRecord(entry) && entry.date === occurrence.date) return true;
  const checkIns = isRecord(domains.dailyCheckIns) ? domains.dailyCheckIns : {};
  return occurrence.originalDate === occurrence.date && isRecord(checkIns[occurrence.date]) && checkIns[occurrence.date].plannedWorkoutCompleted === true;
}

// One R3 day -> at most one activity: { category: 'strength'|'optional'|'walk', name }.
function r3DayActivity(domains, key) {
  const record = weekRecord(domains, key);
  const alternative = record && isRecord(record.alternatives) && isRecord(record.alternatives[key]) ? record.alternatives[key] : null;
  const scheduled = fixedOccurrence(key);
  if (alternative) {
    const name = ALTERNATIVE_TYPES.indexOf(alternative.type) !== -1 ? alternative.type : 'Other';
    if (scheduled && scheduled.kind === 'strength' && alternative.resolution === 'replace') return { category: 'strength', name: name };
    if (scheduled && scheduled.kind === 'walk') return { category: 'walk', name: name };
    return { category: 'optional', name: name };
  }
  const occurrence = effectiveOccurrence(domains, key);
  if (!occurrence || !occurrenceCompleted(domains, occurrence)) return null;
  if (occurrence.kind === 'strength') return { category: 'strength', name: occurrence.label };
  if (occurrence.kind === 'walk') return { category: 'walk', name: occurrence.label };
  return { category: 'optional', name: occurrence.label };
}

function legacyIndex(domains) {
  const byDate = {};
  const sessions = isRecord(domains.trainingSessions) ? domains.trainingSessions : {};
  const seen = {};
  Object.keys(sessions).forEach(function (id) {
    const session = sessions[id];
    if (!isRecord(session) || session.status !== 'completed' || session.qualifies !== true || !validDateKey(session.date)) return;
    const occurrence = typeof session.occurrenceId === 'string' ? session.occurrenceId : id;
    if (seen[occurrence]) return;
    seen[occurrence] = true;
    (byDate[session.date] = byDate[session.date] || { sessions: [], workouts: [], workoutKinds: [] }).sessions.push(safeName(session.label, 'Workout').slice(0, 60));
  });
  list(domains.workouts).forEach(function (workout) {
    if (!validDateKey(workout.date)) return;
    const type = String(workout.type || workout.name || '').trim();
    if (!type || /^rest( day)?$/i.test(type)) return;
    const entry = byDate[workout.date] = byDate[workout.date] || { sessions: [], workouts: [], workoutKinds: [] };
    const kind = type.toLowerCase();
    if (entry.workoutKinds.indexOf(kind) === -1) {
      entry.workoutKinds.push(kind);
      entry.workouts.push('Workout');
    }
  });
  return byDate;
}

// Legacy (pre-R3) days: completed qualifying sessions; quick-logged workouts
// count only on dates without a detailed session, so nothing is counted twice.
function legacyDayActivities(index, key) {
  const entry = index[key];
  if (!entry) return [];
  const names = entry.sessions.length ? entry.sessions : entry.workouts;
  return names.map(function (name) { return { category: 'strength', name: name }; });
}

function dayActivities(domains, index, key) {
  if (key >= R3_EFFECTIVE_DATE) {
    const activity = r3DayActivity(domains, key);
    return activity ? [activity] : [];
  }
  return legacyDayActivities(index, key);
}

function countRange(domains, index, from, to) {
  const totals = { strength: 0, optional: 0, walk: 0 };
  for (let day = from; day <= to; day = addDays(day, 1)) {
    dayActivities(domains, index, day).forEach(function (activity) { totals[activity.category] += 1; });
  }
  return totals;
}

function plannedStrength(domains, monday) {
  if (addDays(monday, 6) < R3_EFFECTIVE_DATE) return null;
  let planned = 0;
  for (let i = 0; i < 7; i++) {
    const key = addDays(monday, i);
    if (key < R3_EFFECTIVE_DATE) return null;
    const occurrence = effectiveOccurrence(domains, key);
    if (occurrence && occurrence.kind === 'strength' && occurrence.required) planned += 1;
  }
  return planned;
}

function stepsAverage(domains, today) {
  const checkIns = isRecord(domains.dailyCheckIns) ? domains.dailyCheckIns : {};
  const values = [];
  for (let i = 0; i < 7; i++) {
    const row = checkIns[addDays(today, -i)];
    if (isRecord(row) && Number.isInteger(row.steps) && row.steps >= 0) values.push(row.steps);
  }
  if (!values.length) return null;
  return Math.round(values.reduce(function (sum, value) { return sum + value; }, 0) / values.length);
}

function fitnessSummary(domains, options) {
  const now = options.now;
  const today = londonDateKey(now);
  const index = legacyIndex(domains);
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);
  const week = countRange(domains, index, monday, sunday < today ? sunday : today);
  const month = countRange(domains, index, today.slice(0, 8) + '01', today);
  let year = 0;
  if (today >= '2027-01-01') year = countRange(domains, index, '2027-01-01', today < '2027-12-31' ? today : '2027-12-31').strength;
  let lastSession = null;
  for (let i = 0; i < 400 && !lastSession; i++) {
    const key = addDays(today, -i);
    const activities = dayActivities(domains, index, key);
    if (activities.length) lastSession = { date: key, name: activities[activities.length - 1].name };
  }
  return {
    asOf: now.toISOString(),
    thisWeek: {
      sessionsDone: week.strength,
      sessionsPlanned: plannedStrength(domains, monday),
      optionalDone: week.optional,
      walksDone: week.walk
    },
    thisMonth: { sessionsDone: month.strength },
    year2027: { sessionsDone: year },
    lastSession: lastSession,
    steps7dayAverage: stepsAverage(domains, today)
  };
}

// Reads users/{userId}/domains/{name}; tombstoned or missing domains are absent.
// The legacy root `state` string is never read.
async function loadDomains(db, userId, names) {
  const base = db.collection('users').doc(userId).collection('domains');
  const snapshots = await db.getAll.apply(db, names.map(function (name) { return base.doc(name); }));
  return domainsFromDocs(names.map(function (name, i) {
    return { name: name, doc: snapshots[i] && snapshots[i].exists ? snapshots[i].data() : null };
  }));
}

function domainsFromDocs(entries) {
  const out = {};
  entries.forEach(function (entry) {
    const doc = entry.doc;
    if (!isRecord(doc) || doc.deleted === true) return;
    if (doc.data === null || typeof doc.data !== 'object') return;
    out[entry.name] = doc.data;
  });
  return out;
}

module.exports = {
  FINANCE_DOMAINS,
  FITNESS_DOMAINS,
  HISTORY_DOMAINS,
  domainsFromDocs,
  financeSummary,
  fitnessSummary,
  loadDomains,
  londonDateKey,
  savingsHistory
};
