const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const { sendResponse, formatDate } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const LEAVES_TABLE = process.env.LEAVES_TABLE;
const USERS_TABLE = process.env.USERS_TABLE;

const VALID_DURATIONS = ['full_day', 'half_day'];
const VALID_SESSIONS = ['morning', 'afternoon'];
const VALID_PAY_TYPES = ['paid', 'unpaid'];
const VALID_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn'];

const getAuth = (event) => {
  const a = event?.requestContext?.authorizer?.lambda || event?.requestContext?.authorizer || {};
  return { username: a.username || 'system', role: (a.role || '').toLowerCase() };
};

const monthKey = (date) => String(date || '').slice(0, 7);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const normalizeDate = (s) => String(s || '').slice(0, 10);

const getUser = async (userId) => {
  const res = await dynamoDb.get({ TableName: USERS_TABLE, Key: { userId } }).promise();
  return res.Item || null;
};

const getUserByUsername = async (username) => {
  if (!username) return null;
  const res = await dynamoDb.query({
    TableName: USERS_TABLE,
    IndexName: 'username-index',
    KeyConditionExpression: 'username = :u',
    ExpressionAttributeValues: { ':u': username },
  }).promise();
  return (res.Items && res.Items[0]) || null;
};

const resolveTargetUser = async ({ userId, auth, allowAdminAny = true }) => {
  const isAdmin = auth.role === 'admin';
  if (userId) {
    const target = await getUser(userId);
    if (!target) return { error: { status: 404, message: 'User not found' } };
    if (!isAdmin && auth.username && target.username !== auth.username) {
      return { error: { status: 403, message: 'Not allowed' } };
    }
    return { target, isAdmin };
  }
  // no userId - resolve self from token
  const self = await getUserByUsername(auth.username);
  if (!self) return { error: { status: 400, message: 'userId is required (could not resolve current user)' } };
  return { target: self, isAdmin };
};

const putLeave = async (item) => {
  await dynamoDb.put({ TableName: LEAVES_TABLE, Item: item }).promise();
  return item;
};

const getLeave = async (leaveId) => {
  const res = await dynamoDb.get({ TableName: LEAVES_TABLE, Key: { leaveId } }).promise();
  return res.Item || null;
};

// Expand a request into per-day units (supports range for full_day; half_day must be single date)
const expandLeaveDays = ({ fromDate, toDate, duration, halfSession }) => {
  if (!isDate(fromDate)) throw new Error('fromDate must be YYYY-MM-DD');
  const end = toDate ? normalizeDate(toDate) : fromDate;
  if (!isDate(end)) throw new Error('toDate must be YYYY-MM-DD');
  if (end < fromDate) throw new Error('toDate cannot be before fromDate');
  if (duration === 'half_day') {
    if (end !== fromDate) throw new Error('Half-day leave must be a single date');
    if (!VALID_SESSIONS.includes(halfSession)) throw new Error('halfSession must be morning or afternoon');
    return [{ date: fromDate, duration: 'half_day', halfSession, units: 0.5 }];
  }
  // full day range
  const days = [];
  let d = new Date(fromDate + 'T00:00:00Z');
  const endD = new Date(end + 'T00:00:00Z');
  let guard = 0;
  while (d <= endD) {
    if (guard++ > 366) throw new Error('Date range too large');
    const iso = d.toISOString().slice(0, 10);
    days.push({ date: iso, duration: 'full_day', halfSession: null, units: 1 });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
};

// POST /leaves - apply leave (any logged-in user for self)
module.exports.applyLeave = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const auth = getAuth(event);
    const { fromDate, toDate, duration = 'full_day', halfSession = null, reason = '', userId: bodyUserId } = body || {};

    const resolved = await resolveTargetUser({ userId: bodyUserId, auth });
    if (resolved.error) return sendResponse(resolved.error.status, { message: resolved.error.message });
    const targetUser = resolved.target;

    if (!VALID_DURATIONS.includes(duration)) return sendResponse(400, { message: 'Invalid duration' });
    let days;
    try { days = expandLeaveDays({ fromDate, toDate: toDate || fromDate, duration, halfSession }); }
    catch (e) { return sendResponse(400, { message: e.message }); }

    const now = formatDate(new Date().toISOString());
    const leaveId = uuidv4();
    const item = {
      leaveId,
      userId: targetUser.userId,
      userName: targetUser.name || targetUser.username,
      userRole: targetUser.role || '',
      userType: targetUser.userType || 'cognito',
      fromDate: normalizeDate(fromDate),
      toDate: normalizeDate(toDate || fromDate),
      month: monthKey(fromDate),
      months: [...new Set(days.map(d => monthKey(d.date)))],
      duration,
      halfSession: duration === 'half_day' ? halfSession : null,
      days, // expanded per-day units
      totalUnits: days.reduce((s, d) => s + d.units, 0),
      reason: String(reason || '').slice(0, 500),
      status: 'pending',
      payType: 'unpaid', // decided on approval; default unpaid
      source: 'user_applied',
      appliedBy: auth.username,
      appliedAt: now,
      decidedBy: '',
      decidedAt: '',
      adminNote: '',
      createdDateTime: now,
      lastUpdatedDateTime: now,
    };
    await putLeave(item);
    return sendResponse(201, { message: 'Leave applied', data: item });
  } catch (err) {
    console.error('applyLeave error:', err);
    return sendResponse(500, { message: err.message || 'Failed to apply leave' });
  }
};

const queryLeavesByUser = async (userId) => {
  const res = await dynamoDb.query({
    TableName: LEAVES_TABLE,
    IndexName: 'userId-index',
    KeyConditionExpression: 'userId = :uid',
    ExpressionAttributeValues: { ':uid': userId },
    ScanIndexForward: false,
  }).promise();
  return res.Items || [];
};

const queryLeavesByMonth = async (month) => {
  const res = await dynamoDb.query({
    TableName: LEAVES_TABLE,
    IndexName: 'month-index',
    KeyConditionExpression: '#m = :month',
    ExpressionAttributeNames: { '#m': 'month' },
    ExpressionAttributeValues: { ':month': month },
    ScanIndexForward: false,
  }).promise();
  return res.Items || [];
};

const scanAllLeaves = async () => {
  const res = await dynamoDb.scan({ TableName: LEAVES_TABLE }).promise();
  return res.Items || [];
};

// GET /leaves?userId=&month=&status=&mine=true
module.exports.listLeaves = async (event) => {
  try {
    const auth = getAuth(event);
    const qs = event.queryStringParameters || {};
    const { userId, month, status, mine } = qs;
    const isAdmin = auth.role === 'admin';

    let items = [];
    if (userId) {
      // non-admin can only view own
      if (!isAdmin) {
        const target = await getUser(userId);
        if (!target || (auth.username && target.username !== auth.username)) {
          return sendResponse(403, { message: 'Not allowed' });
        }
      }
      items = await queryLeavesByUser(userId);
      if (month) items = items.filter(i => i.month === month || (i.months || []).includes(month) || (i.fromDate || '').slice(0,7) === month || (i.toDate || '').slice(0,7) >= month && (i.fromDate || '').slice(0,7) <= month);
    } else if (month) {
      items = await queryLeavesByMonth(month);
      if (!isAdmin) {
        // filter to self by username
        items = items.filter(i => i.appliedBy === auth.username);
      }
    } else {
      if (!isAdmin) {
        const self = await getUserByUsername(auth.username);
        if (!self) return sendResponse(400, { message: 'userId is required' });
        items = await queryLeavesByUser(self.userId);
      } else {
        items = await scanAllLeaves();
      }
    }

    if (status) items = items.filter(i => i.status === status);
    // if mine flag and admin passed, no-op; if non-admin without userId handled above
    if (mine === 'true' && !userId) {
      items = items.filter(i => i.appliedBy === auth.username);
    }

    items.sort((a, b) => (b.createdDateTime || b.appliedAt || '').localeCompare(a.createdDateTime || a.appliedAt || ''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listLeaves error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list leaves' });
  }
};

const updateLeaveStatus = async (leaveId, patch) => {
  const names = Object.keys(patch);
  const expNames = {};
  const expValues = {};
  const sets = names.map((k, i) => { expNames[`#k${i}`] = k; expValues[`:v${i}`] = patch[k]; return `#k${i} = :v${i}`; });
  const res = await dynamoDb.update({
    TableName: LEAVES_TABLE,
    Key: { leaveId },
    UpdateExpression: 'SET ' + sets.join(', '),
    ExpressionAttributeNames: expNames,
    ExpressionAttributeValues: expValues,
    ReturnValues: 'ALL_NEW',
  }).promise();
  return res.Attributes;
};

// POST /leaves/{leaveId}/withdraw
module.exports.withdrawLeave = async (event) => {
  try {
    const auth = getAuth(event);
    const leaveId = event.pathParameters?.leaveId;
    if (!leaveId) return sendResponse(400, { message: 'leaveId is required' });
    const leave = await getLeave(leaveId);
    if (!leave) return sendResponse(404, { message: 'Leave not found' });
    const isAdmin = auth.role === 'admin';
    if (!isAdmin && auth.username !== leave.appliedBy && auth.username !== leave.userName) {
      // also allow if same user by username match on record
      const target = await getUser(leave.userId);
      if (!target || target.username !== auth.username) return sendResponse(403, { message: 'Not allowed' });
    }
    if (leave.status !== 'pending') return sendResponse(400, { message: 'Only pending leaves can be withdrawn' });
    const now = formatDate(new Date().toISOString());
    const updated = await updateLeaveStatus(leaveId, { status: 'withdrawn', withdrawnBy: auth.username, withdrawnAt: now, lastUpdatedDateTime: now });
    return sendResponse(200, { message: 'Leave withdrawn', data: updated });
  } catch (err) {
    console.error('withdrawLeave error:', err);
    return sendResponse(500, { message: err.message || 'Failed to withdraw leave' });
  }
};

// POST /leaves/{leaveId}/approve (admin)
module.exports.approveLeave = async (event) => {
  try {
    const auth = getAuth(event);
    const leaveId = event.pathParameters?.leaveId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const { payType = 'paid', adminNote = '' } = body || {};
    if (!leaveId) return sendResponse(400, { message: 'leaveId is required' });
    if (!VALID_PAY_TYPES.includes(payType)) return sendResponse(400, { message: 'payType must be paid or unpaid' });
    const leave = await getLeave(leaveId);
    if (!leave) return sendResponse(404, { message: 'Leave not found' });
    if (leave.status === 'withdrawn') return sendResponse(400, { message: 'Withdrawn leave cannot be approved' });
    const now = formatDate(new Date().toISOString());
    const updated = await updateLeaveStatus(leaveId, {
      status: 'approved', payType, adminNote: String(adminNote || '').slice(0, 500),
      decidedBy: auth.username, decidedAt: now, lastUpdatedDateTime: now,
    });
    return sendResponse(200, { message: 'Leave approved', data: updated });
  } catch (err) {
    console.error('approveLeave error:', err);
    return sendResponse(500, { message: err.message || 'Failed to approve leave' });
  }
};

// POST /leaves/{leaveId}/reject (admin) - allowed anytime, even after approved/taken
module.exports.rejectLeave = async (event) => {
  try {
    const auth = getAuth(event);
    const leaveId = event.pathParameters?.leaveId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const { adminNote = '' } = body || {};
    if (!leaveId) return sendResponse(400, { message: 'leaveId is required' });
    const leave = await getLeave(leaveId);
    if (!leave) return sendResponse(404, { message: 'Leave not found' });
    if (leave.status === 'withdrawn') return sendResponse(400, { message: 'Withdrawn leave cannot be rejected' });
    const now = formatDate(new Date().toISOString());
    // Default: rejected leaves do NOT deduct (treated as present/default). Audit preserved.
    const updated = await updateLeaveStatus(leaveId, {
      status: 'rejected', adminNote: String(adminNote || '').slice(0, 500),
      decidedBy: auth.username, decidedAt: now, lastUpdatedDateTime: now,
    });
    return sendResponse(200, { message: 'Leave rejected', data: updated });
  } catch (err) {
    console.error('rejectLeave error:', err);
    return sendResponse(500, { message: err.message || 'Failed to reject leave' });
  }
};

// POST /leaves/mark (admin) - direct mark leave for a user/staff
module.exports.markLeave = async (event) => {
  try {
    const auth = getAuth(event);
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { userId, staffId, userType: reqUserType, fromDate, toDate, duration = 'full_day', halfSession = null, payType = 'unpaid', reason = '', adminNote = '' } = body || {};
    if (!VALID_DURATIONS.includes(duration)) return sendResponse(400, { message: 'Invalid duration' });
    if (!VALID_PAY_TYPES.includes(payType)) return sendResponse(400, { message: 'payType must be paid or unpaid' });
    let days;
    try { days = expandLeaveDays({ fromDate, toDate: toDate || fromDate, duration, halfSession }); }
    catch (e) { return sendResponse(400, { message: e.message }); }

    let target = null; let resolvedUserId = userId || staffId; let userType = reqUserType || 'cognito';
    if (userId) {
      target = await getUser(userId);
      if (!target) return sendResponse(404, { message: 'User not found' });
      userType = target.userType || 'cognito';
    } else if (staffId) {
      // temp staff stored in STAFF_TABLE (loaded lazily)
      const STAFF_TABLE = process.env.STAFF_TABLE;
      const res = await dynamoDb.get({ TableName: STAFF_TABLE, Key: { staffId } }).promise();
      target = res.Item;
      if (!target) return sendResponse(404, { message: 'Staff not found' });
      resolvedUserId = staffId;
      userType = 'temporary';
    } else {
      return sendResponse(400, { message: 'userId or staffId is required' });
    }

    const now = formatDate(new Date().toISOString());
    const leaveId = uuidv4();
    const item = {
      leaveId,
      userId: resolvedUserId,
      userName: target.name || target.username || '',
      userRole: target.role || '',
      userType,
      fromDate: normalizeDate(fromDate),
      toDate: normalizeDate(toDate || fromDate),
      month: monthKey(fromDate),
      months: [...new Set(days.map(d => monthKey(d.date)))],
      duration,
      halfSession: duration === 'half_day' ? halfSession : null,
      days,
      totalUnits: days.reduce((s, d) => s + d.units, 0),
      reason: String(reason || '').slice(0, 500),
      status: 'approved',
      payType,
      source: 'admin_marked',
      appliedBy: auth.username,
      appliedAt: now,
      decidedBy: auth.username,
      decidedAt: now,
      adminNote: String(adminNote || '').slice(0, 500),
      createdDateTime: now,
      lastUpdatedDateTime: now,
    };
    await putLeave(item);
    return sendResponse(201, { message: 'Leave marked', data: item });
  } catch (err) {
    console.error('markLeave error:', err);
    return sendResponse(500, { message: err.message || 'Failed to mark leave' });
  }
};
