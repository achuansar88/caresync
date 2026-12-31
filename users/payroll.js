const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const { sendResponse, formatDate } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const USERS_TABLE = process.env.USERS_TABLE;
const STAFF_TABLE = process.env.STAFF_TABLE;
const LEAVES_TABLE = process.env.LEAVES_TABLE;
const SALARY_INCREMENTS_TABLE = process.env.SALARY_INCREMENTS_TABLE;
const SALARY_INCENTIVES_TABLE = process.env.SALARY_INCENTIVES_TABLE;
const SALARY_PAYMENTS_TABLE = process.env.SALARY_PAYMENTS_TABLE || `${process.env.stage || 'dev'}SalaryPaymentsTable`;
const EXPENSES_TABLE = process.env.EXPENSES_TABLE || `${process.env.stage || 'dev'}ExpensesTable`;

const getAuth = (event) => {
  const a = event?.requestContext?.authorizer?.lambda || event?.requestContext?.authorizer || {};
  return {
    username: a.username || 'system',
    role: (a.role || '').toLowerCase(),
    userId: a.userId || a.sub || '',
    name: a.name || a.username || 'Admin',
  };
};

const getPayments = async (personId, month) => {
  if (!SALARY_PAYMENTS_TABLE || !personId) return [];
  try {
    const params = {
      TableName: SALARY_PAYMENTS_TABLE,
      IndexName: 'personId-index',
      KeyConditionExpression: month ? 'personId = :pid AND #m = :month' : 'personId = :pid',
      ExpressionAttributeValues: month ? { ':pid': personId, ':month': month } : { ':pid': personId },
    };
    if (month) params.ExpressionAttributeNames = { '#m': 'month' };
    const items = await listAll(params);
    items.sort((a, b) => String(b.date || b.releasedAt || '').localeCompare(String(a.date || a.releasedAt || '')));
    return items;
  } catch (err) {
    console.error('getPayments failed:', err.message);
    return [];
  }
};

const daysInMonth = (month) => { const [y,m] = month.split('-').map(Number); return new Date(y,m,0).getDate(); };
const monthKey = (d) => String(d||'').slice(0,7);
const clamp = (n,min,max) => Math.max(min, Math.min(max,n));

const getPerson = async ({ userId, staffId }) => {
  if (userId) {
    const res = await dynamoDb.get({ TableName: USERS_TABLE, Key: { userId } }).promise();
    if (res.Item) return { ...res.Item, id: res.Item.userId, userType: res.Item.userType || 'cognito', sourceTable: 'users' };
  }
  if (staffId) {
    const res = await dynamoDb.get({ TableName: STAFF_TABLE, Key: { staffId } }).promise();
    if (res.Item) return { ...res.Item, id: res.Item.staffId, userType: 'temporary', sourceTable: 'staff' };
  }
  return null;
};

const listAll = async (params) => {
  let items = []; let ExclusiveStartKey;
  do {
    const res = await dynamoDb.query({ ...params, ExclusiveStartKey }).promise();
    items = items.concat(res.Items || []);
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const getIncrements = async (personId) => {
  const items = await listAll({
    TableName: SALARY_INCREMENTS_TABLE, IndexName: 'personId-index',
    KeyConditionExpression: 'personId = :pid', ExpressionAttributeValues: { ':pid': personId },
  });
  items.sort((a,b)=> (a.effectiveFrom||'').localeCompare(b.effectiveFrom||''));
  return items;
};

const getEffectiveBaseSalary = (person, increments, month) => {
  const monthStart = `${month}-01`;
  let base = Number(person.baseSalary || 0);
  for (const inc of increments) {
    const eff = String(inc.effectiveFrom || '').slice(0,10);
    if (eff && eff <= `${month}-${String(daysInMonth(month)).padStart(2,'0')}` && eff.slice(0,7) <= month) {
      // effective if effectiveFrom month <= month (use month granularity if day provided)
      if (eff.slice(0,7) <= month) base = Number(inc.newSalary || inc.amount || base);
    }
  }
  return base;
};

const getIncentives = async (personId, month) => {
  const items = await listAll({
    TableName: SALARY_INCENTIVES_TABLE, IndexName: 'personId-index',
    KeyConditionExpression: 'personId = :pid', ExpressionAttributeValues: { ':pid': personId },
  });
  return items.filter(i => i.month === month);
};

const getApprovedLeavesForMonth = async (personId, month) => {
  const items = await listAll({
    TableName: LEAVES_TABLE, IndexName: 'userId-index',
    KeyConditionExpression: 'userId = :uid', ExpressionAttributeValues: { ':uid': personId },
  });
  // include leaves that overlap month and are approved
  return items.filter(l => l.status === 'approved' && ((l.months || []).includes(month) || monthKey(l.fromDate) === month || monthKey(l.toDate) === month || (l.fromDate <= `${month}-31` && l.toDate >= `${month}-01`)));
};

const calcLeaveUnitsInMonth = (leave, month) => {
  const days = Array.isArray(leave.days) ? leave.days : [];
  let units = 0;
  for (const d of days) {
    if (monthKey(d.date) !== month) continue;
    // count only unpaid as deduction; paid counts as payable
    units += Number(d.units || (d.duration === 'half_day' ? 0.5 : 1));
  }
  // fallback when no expanded days
  if (!days.length) {
    if (monthKey(leave.fromDate) !== month) return { total:0, paid:0, unpaid:0 };
    const total = Number(leave.totalUnits || (leave.duration === 'half_day' ? 0.5 : 1));
    return { total, paid: leave.payType === 'paid' ? total : 0, unpaid: leave.payType === 'unpaid' ? total : 0 };
  }
  const paid = leave.payType === 'paid' ? units : 0;
  const unpaid = leave.payType === 'unpaid' ? units : 0;
  return { total: units, paid, unpaid };
};

const activeDaysInMonth = (person, month) => {
  const calDays = daysInMonth(month);
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(calDays).padStart(2,'0')}`;
  // for cognito users: active full month unless disabled? keep simple: full month
  if ((person.userType || 'cognito') !== 'temporary') return { activeDays: calDays, calDays, prorated: false };
  const start = (person.startDate || monthStart).slice(0,10);
  const end = (person.status === 'INACTIVE' && person.endDate) ? person.endDate.slice(0,10) : (person.endDate ? person.endDate.slice(0,10) : monthEnd);
  const from = start > monthStart ? start : monthStart;
  const to = end < monthEnd ? end : monthEnd;
  if (to < from) return { activeDays: 0, calDays, prorated: true, from, to };
  const fromD = new Date(from+'T00:00:00Z'); const toD = new Date(to+'T00:00:00Z');
  const activeDays = Math.round((toD - fromD) / 86400000) + 1;
  return { activeDays: clamp(activeDays,0,calDays), calDays, prorated: activeDays !== calDays, from, to };
};

const computePayroll = async (person, month) => {
  const increments = await getIncrements(person.id);
  const baseSalary = getEffectiveBaseSalary(person, increments, month);
  const { activeDays, calDays, prorated, from, to } = activeDaysInMonth(person, month);
  const perDay = calDays > 0 ? baseSalary / calDays : 0;
  const proratedBase = perDay * activeDays;

  const leaves = await getApprovedLeavesForMonth(person.id, month);
  let paidLeaveUnits = 0; let unpaidLeaveUnits = 0; let totalLeaveUnits = 0;
  const leaveDetails = [];
  for (const l of leaves) {
    const u = calcLeaveUnitsInMonth(l, month);
    // only count leave units that fall within active period for temp staff
    let adj = u;
    if ((person.userType || 'cognito') === 'temporary' && from && to) {
      // recompute within active window
      let t=0,p=0,un=0;
      for (const d of (l.days||[])) {
        if (monthKey(d.date)!==month) continue;
        if (d.date < from || d.date > to) continue;
        const units = Number(d.units || (d.duration==='half_day'?0.5:1));
        t+=units; if (l.payType==='paid') p+=units; else un+=units;
      }
      if ((l.days||[]).length) adj = { total:t, paid:p, unpaid:un };
    }
    paidLeaveUnits += adj.paid; unpaidLeaveUnits += adj.unpaid; totalLeaveUnits += adj.total;
    leaveDetails.push({ leaveId:l.leaveId, fromDate:l.fromDate, toDate:l.toDate, duration:l.duration, halfSession:l.halfSession, payType:l.payType, units:adj.total, paidUnits:adj.paid, unpaidUnits:adj.unpaid, status:l.status, source:l.source });
  }

  const incentives = await getIncentives(person.id, month);
  const totalIncentives = incentives.reduce((s,i)=> s + Number(i.amount||0), 0);
  // Unpaid leave cannot exceed active days
  const effectiveUnpaidUnits = Math.min(unpaidLeaveUnits, activeDays);
  const leaveDeduction = perDay * effectiveUnpaidUnits;
  const netSalary = Math.max(0, proratedBase - leaveDeduction + totalIncentives);

  const monthEndDate = `${month}-${String(calDays).padStart(2, '0')}`;
  const rawPayments = await getPayments(person.id, month);
  const payments = rawPayments.map((p) => {
    const payDate = String(p.date || '').slice(0, 10);
    const isBeforeMonthEnd = !!payDate && payDate < monthEndDate;
    return {
      paymentId: p.paymentId,
      personId: p.personId,
      userType: p.userType || person.userType || 'cognito',
      personName: p.personName || person.name,
      month: p.month || month,
      date: payDate,
      amount: Number(p.amount || 0),
      paymentType: p.paymentType || (isBeforeMonthEnd ? 'advance' : 'final'),
      isBeforeMonthEnd,
      status: p.status || 'unpaid',
      expenseId: p.expenseId || '',
      notes: p.notes || '',
      releasedBy: p.releasedBy || '',
      releasedAt: p.releasedAt || '',
      paidAt: p.paidAt || null,
      paidByAdminName: p.paidByAdminName || '',
    };
  });

  const paidSalary = payments
    .filter((p) => p.status === 'paid')
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);
  const releasedUnpaidSalary = payments
    .filter((p) => p.status !== 'paid')
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);
  const totalReleased = paidSalary + releasedUnpaidSalary;
  const remainingSalary = Math.max(0, netSalary - totalReleased);
  const unpaidBalance = Math.max(0, netSalary - paidSalary);
  const advancePayments = payments.filter((p) => p.isBeforeMonthEnd || p.paymentType === 'advance');
  const advancePaidAmount = advancePayments
    .filter((p) => p.status === 'paid')
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);

  return {
    month,
    personId: person.id,
    userType: person.userType || 'cognito',
    name: person.name,
    role: person.role,
    baseSalary: Number(baseSalary.toFixed(2)),
    calendarDays: calDays,
    activeDays,
    prorated,
    activeFrom: from || `${month}-01`,
    activeTo: to || monthEndDate,
    perDay: Number(perDay.toFixed(2)),
    proratedBase: Number(proratedBase.toFixed(2)),
    paidLeaveUnits,
    unpaidLeaveUnits: effectiveUnpaidUnits,
    leaveDeduction: Number(leaveDeduction.toFixed(2)),
    incentives: incentives.map(i=>({ incentiveId:i.incentiveId, amount:Number(i.amount||0), reason:i.reason||'', date:i.date||i.createdDateTime||'', createdBy:i.createdBy||'' })),
    totalIncentives: Number(totalIncentives.toFixed(2)),
    netSalary: Number(netSalary.toFixed(2)),
    paidSalary: Number(paidSalary.toFixed(2)),
    releasedUnpaidSalary: Number(releasedUnpaidSalary.toFixed(2)),
    totalReleased: Number(totalReleased.toFixed(2)),
    remainingSalary: Number(remainingSalary.toFixed(2)),
    unpaidBalance: Number(unpaidBalance.toFixed(2)),
    hasAdvancePayments: advancePayments.length > 0,
    advancePaidAmount: Number(advancePaidAmount.toFixed(2)),
    payments,
    leaveDetails,
    increments: increments.map(i=>({ incrementId:i.incrementId, previousSalary:Number(i.previousSalary||0), newSalary:Number(i.newSalary||0), effectiveFrom:i.effectiveFrom, reason:i.reason||'', createdBy:i.createdBy||'' })),
  };
};

// GET /payroll?userId=&staffId=&month=
module.exports.getPayroll = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { userId, staffId, month } = qs;
    if ((!userId && !staffId) || !month) return sendResponse(400, { message: 'userId or staffId, and month (YYYY-MM) are required' });
    const person = await getPerson({ userId, staffId });
    if (!person) return sendResponse(404, { message: 'Person not found' });
    const payroll = await computePayroll(person, month);
    return sendResponse(200, { data: { person: { id: person.id, name: person.name, role: person.role, userType: person.userType, baseSalary: person.baseSalary, status: person.status, startDate: person.startDate, endDate: person.endDate }, payroll } });
  } catch (err) {
    console.error('getPayroll error:', err);
    return sendResponse(500, { message: err.message || 'Failed to calculate payroll' });
  }
};

// POST /payroll/increment
module.exports.addIncrement = async (event) => {
  try {
    const auth = getAuth(event);
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const { userId, staffId, newSalary, effectiveFrom, reason = '' } = body;
    if ((!userId && !staffId) || newSalary === undefined || !effectiveFrom) return sendResponse(400, { message: 'userId/staffId, newSalary, effectiveFrom are required' });
    const person = await getPerson({ userId, staffId });
    if (!person) return sendResponse(404, { message: 'Person not found' });
    const prev = Number(person.baseSalary || 0);
    const now = formatDate(new Date().toISOString());
    const item = {
      incrementId: uuidv4(),
      personId: person.id,
      userType: person.userType || 'cognito',
      previousSalary: prev,
      newSalary: Number(newSalary) || 0,
      effectiveFrom: String(effectiveFrom).slice(0,10),
      reason: String(reason || '').slice(0,500),
      createdBy: auth.username,
      createdDateTime: now,
    };
    await dynamoDb.put({ TableName: SALARY_INCREMENTS_TABLE, Item: item }).promise();

    // also update baseSalary on the person record so UI shows latest
    if (person.sourceTable === 'users') {
      await dynamoDb.update({ TableName: USERS_TABLE, Key: { userId: person.id }, UpdateExpression: 'SET baseSalary = :b, lastUpdatedDateTime = :n', ExpressionAttributeValues: { ':b': Number(newSalary)||0, ':n': now } }).promise();
    } else {
      await dynamoDb.update({ TableName: STAFF_TABLE, Key: { staffId: person.id }, UpdateExpression: 'SET baseSalary = :b, lastUpdatedDateTime = :n', ExpressionAttributeValues: { ':b': Number(newSalary)||0, ':n': now } }).promise();
    }
    return sendResponse(201, { message: 'Salary increment saved', data: item });
  } catch (err) {
    console.error('addIncrement error:', err);
    return sendResponse(500, { message: err.message || 'Failed to add increment' });
  }
};

// GET /payroll/increments?userId=&staffId=
module.exports.listIncrements = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const personId = qs.userId || qs.staffId;
    if (!personId) return sendResponse(400, { message: 'userId or staffId is required' });
    const items = await getIncrements(personId);
    items.sort((a,b)=> (b.effectiveFrom||'').localeCompare(a.effectiveFrom||''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listIncrements error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list increments' });
  }
};

// POST /payroll/incentive
module.exports.addIncentive = async (event) => {
  try {
    const auth = getAuth(event);
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const { userId, staffId, month, amount, reason = '', date } = body;
    if ((!userId && !staffId) || !month || amount === undefined) return sendResponse(400, { message: 'userId/staffId, month, amount are required' });
    const person = await getPerson({ userId, staffId });
    if (!person) return sendResponse(404, { message: 'Person not found' });
    const now = formatDate(new Date().toISOString());
    const incentiveDate = date ? String(date).slice(0,10) : now.slice(0,10);
    const item = {
      incentiveId: uuidv4(),
      personId: person.id,
      userType: person.userType || 'cognito',
      month: String(month || incentiveDate.slice(0,7)).slice(0,7),
      amount: Number(amount) || 0,
      reason: String(reason || '').slice(0,500),
      date: incentiveDate,
      createdBy: auth.username,
      createdDateTime: now,
    };
    await dynamoDb.put({ TableName: SALARY_INCENTIVES_TABLE, Item: item }).promise();
    return sendResponse(201, { message: 'Incentive added', data: item });
  } catch (err) {
    console.error('addIncentive error:', err);
    return sendResponse(500, { message: err.message || 'Failed to add incentive' });
  }
};

// GET /payroll/incentives?userId=&staffId=&month=
module.exports.listIncentives = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const personId = qs.userId || qs.staffId;
    const { month } = qs;
    if (!personId) return sendResponse(400, { message: 'userId or staffId is required' });
    let items = await listAll({
      TableName: SALARY_INCENTIVES_TABLE, IndexName: 'personId-index',
      KeyConditionExpression: 'personId = :pid', ExpressionAttributeValues: { ':pid': personId },
    });
    if (month) items = items.filter(i => i.month === month);
    items.sort((a,b)=> (b.date||b.createdDateTime||'').localeCompare(a.date||a.createdDateTime||''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listIncentives error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list incentives' });
  }
};

// DELETE /payroll/incentive/{incentiveId}
module.exports.deleteIncentive = async (event) => {
  try {
    const incentiveId = event.pathParameters?.incentiveId;
    if (!incentiveId) return sendResponse(400, { message: 'incentiveId is required' });
    await dynamoDb.delete({ TableName: SALARY_INCENTIVES_TABLE, Key: { incentiveId } }).promise();
    return sendResponse(200, { message: 'Incentive deleted' });
  } catch (err) {
    console.error('deleteIncentive error:', err);
    return sendResponse(500, { message: err.message || 'Failed to delete incentive' });
  }
};

// PUT /payroll/incentive/{incentiveId}
module.exports.updateIncentive = async (event) => {
  try {
    const auth = getAuth(event);
    const incentiveId = event.pathParameters?.incentiveId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    if (!incentiveId) return sendResponse(400, { message: 'incentiveId is required' });
    const existing = await dynamoDb.get({ TableName: SALARY_INCENTIVES_TABLE, Key: { incentiveId } }).promise();
    if (!existing.Item) return sendResponse(404, { message: 'Incentive not found' });
    const updates = {};
    if (body.amount !== undefined) updates.amount = Number(body.amount) || 0;
    if (body.reason !== undefined) updates.reason = String(body.reason || '').slice(0, 500);
    if (body.date !== undefined) updates.date = String(body.date).slice(0, 10);
    if (body.month !== undefined) updates.month = String(body.month).slice(0, 7);
    // if date changed but month not provided, derive month
    if (updates.date && !updates.month) updates.month = updates.date.slice(0, 7);
    updates.lastUpdatedDateTime = formatDate(new Date().toISOString());
    updates.updatedBy = auth.username;
    const names = Object.keys(updates);
    const expNames = {}; const expValues = {};
    const sets = names.map((k, i) => { expNames[`#k${i}`] = k; expValues[`:v${i}`] = updates[k]; return `#k${i} = :v${i}`; });
    const res = await dynamoDb.update({
      TableName: SALARY_INCENTIVES_TABLE, Key: { incentiveId },
      UpdateExpression: 'SET ' + sets.join(', '),
      ExpressionAttributeNames: expNames, ExpressionAttributeValues: expValues,
      ReturnValues: 'ALL_NEW',
    }).promise();
    return sendResponse(200, { message: 'Incentive updated', data: res.Attributes });
  } catch (err) {
    console.error('updateIncentive error:', err);
    return sendResponse(500, { message: err.message || 'Failed to update incentive' });
  }
};

// POST /payroll/release - release salary (full remaining or mid-month advance) and create unpaid expense
module.exports.releaseSalary = async (event) => {
  try {
    const auth = getAuth(event);
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const { userId, staffId, month, amount, date, notes = '', paymentType: reqType } = body;
    if ((!userId && !staffId) || !month || !/^\d{4}-\d{2}$/.test(String(month))) {
      return sendResponse(400, { message: 'userId or staffId, and month (YYYY-MM) are required' });
    }

    const person = await getPerson({ userId, staffId });
    if (!person) return sendResponse(404, { message: 'Person not found' });

    const currentPayroll = await computePayroll(person, month);
    const releaseAmount = amount !== undefined && amount !== null && amount !== ''
      ? Number(amount)
      : Number(currentPayroll.remainingSalary);

    if (!Number.isFinite(releaseAmount) || releaseAmount <= 0) {
      return sendResponse(400, { message: 'Release amount must be greater than 0 (no remaining salary to release)' });
    }

    const now = formatDate(new Date().toISOString());
    const releaseDate = date ? String(date).slice(0, 10) : now.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
      return sendResponse(400, { message: 'date must be YYYY-MM-DD' });
    }

    const calDays = daysInMonth(month);
    const monthEndDate = `${month}-${String(calDays).padStart(2, '0')}`;
    const isBeforeMonthEnd = releaseDate < monthEndDate;
    const isPartial = releaseAmount < currentPayroll.remainingSalary;
    const paymentType = reqType === 'advance' || reqType === 'final'
      ? reqType
      : (isBeforeMonthEnd || isPartial ? 'advance' : 'final');

    const paymentId = uuidv4();
    const expenseId = uuidv4();
    const isTemp = (person.userType || 'cognito') === 'temporary';

    const title = paymentType === 'advance'
      ? `Advance Salary - ${person.name} (${month})`
      : `Salary - ${person.name} (${month})`;

    const description = paymentType === 'advance'
      ? `Advance / mid-month salary released on ${releaseDate} for ${month}${notes ? ` - ${notes}` : ''}`
      : `Salary released on ${releaseDate} for ${month}${notes ? ` - ${notes}` : ''}`;

    const expenseItem = {
      expenseId,
      date: releaseDate,
      month: releaseDate.slice(0, 7),
      category: 'salary',
      title,
      description,
      amount: Number(releaseAmount.toFixed(2)),
      status: 'unpaid',
      approvalStatus: 'approved',
      paidBy: null,
      userPaid: false,
      adminPaid: false,
      settledByUser: false,
      completed: false,
      completedAt: null,
      paidAt: null,
      paidByAdminName: '',
      paidByAdminId: '',
      payeeType: 'staff',
      payeeId: person.id,
      payeeName: person.name || '',
      vendorId: '',
      partnerId: '',
      patientName: '',
      patientId: '',
      outsideLabTestName: '',
      billReference: `PAY-${paymentId.slice(0, 8).toUpperCase()}`,
      notes: String(notes || '').trim(),
      salaryMonth: month,
      salaryUserId: isTemp ? '' : person.id,
      salaryStaffId: isTemp ? person.id : '',
      salaryPaymentId: paymentId,
      salaryPaymentType: paymentType,
      createdBy: auth.username,
      createdByUserId: auth.userId || '',
      createdByName: auth.name || auth.username || 'Admin',
      createdByRole: auth.role || 'admin',
      createdDateTime: now,
      lastUpdatedDateTime: now,
      lastUpdatedBy: auth.username,
    };

    const paymentItem = {
      paymentId,
      personId: person.id,
      userType: person.userType || 'cognito',
      personName: person.name || '',
      month,
      date: releaseDate,
      amount: Number(releaseAmount.toFixed(2)),
      paymentType,
      isBeforeMonthEnd,
      status: 'unpaid',
      expenseId,
      notes: String(notes || '').trim(),
      releasedBy: auth.name || auth.username || 'Admin',
      releasedAt: now,
      paidAt: null,
      paidByAdminName: '',
      paidByAdminId: '',
      createdDateTime: now,
      lastUpdatedDateTime: now,
    };

    // Create unpaid expense first, then linked salary payment
    await dynamoDb.put({ TableName: EXPENSES_TABLE, Item: expenseItem }).promise();
    await dynamoDb.put({ TableName: SALARY_PAYMENTS_TABLE, Item: paymentItem }).promise();

    const updatedPayroll = await computePayroll(person, month);
    return sendResponse(201, {
      message: `${paymentType === 'advance' ? 'Advance salary' : 'Salary'} released and added to Expenses as unpaid`,
      data: { payment: paymentItem, expense: expenseItem, payroll: updatedPayroll },
    });
  } catch (err) {
    console.error('releaseSalary error:', err);
    return sendResponse(500, { message: err.message || 'Failed to release salary' });
  }
};

// GET /payroll/payments?userId=&staffId=&month=
module.exports.listPayments = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const personId = qs.userId || qs.staffId;
    const { month } = qs;
    if (!personId) return sendResponse(400, { message: 'userId or staffId is required' });
    const items = await getPayments(personId, month || undefined);
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listPayments error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list salary payments' });
  }
};

// PUT /payroll/payment/{paymentId}
module.exports.updatePayment = async (event) => {
  try {
    const auth = getAuth(event);
    const paymentId = event.pathParameters?.paymentId;
    if (!paymentId) return sendResponse(400, { message: 'paymentId is required' });
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});

    const existingRes = await dynamoDb.get({ TableName: SALARY_PAYMENTS_TABLE, Key: { paymentId } }).promise();
    const existing = existingRes.Item;
    if (!existing) return sendResponse(404, { message: 'Salary payment not found' });
    if (existing.status === 'paid') {
      return sendResponse(400, { message: 'Paid salary payment cannot be edited' });
    }

    const now = formatDate(new Date().toISOString());
    const amount = body.amount !== undefined ? Number(body.amount) : Number(existing.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendResponse(400, { message: 'Amount must be greater than 0' });
    }
    const date = body.date ? String(body.date).slice(0, 10) : existing.date;
    const notes = body.notes !== undefined ? String(body.notes).trim() : (existing.notes || '');
    const monthEndDate = `${existing.month}-${String(daysInMonth(existing.month)).padStart(2, '0')}`;
    const isBeforeMonthEnd = date < monthEndDate;

    const updated = {
      ...existing,
      amount: Number(amount.toFixed(2)),
      date,
      isBeforeMonthEnd,
      notes,
      lastUpdatedDateTime: now,
    };

    await dynamoDb.put({ TableName: SALARY_PAYMENTS_TABLE, Item: updated }).promise();

    // Sync linked expense if still unpaid/not completed
    if (existing.expenseId) {
      try {
        const expRes = await dynamoDb.get({ TableName: EXPENSES_TABLE, Key: { expenseId: existing.expenseId } }).promise();
        const exp = expRes.Item;
        if (exp && !(exp.status === 'paid' && exp.paidBy === 'clinic')) {
          await dynamoDb.put({
            TableName: EXPENSES_TABLE,
            Item: {
              ...exp,
              amount: Number(amount.toFixed(2)),
              date,
              month: date.slice(0, 7),
              notes,
              lastUpdatedDateTime: now,
              lastUpdatedBy: auth.username,
            },
          }).promise();
        }
      } catch (syncErr) {
        console.error('Failed to sync updated salary expense:', syncErr.message);
      }
    }

    return sendResponse(200, { message: 'Salary payment updated', data: updated });
  } catch (err) {
    console.error('updatePayment error:', err);
    return sendResponse(500, { message: err.message || 'Failed to update salary payment' });
  }
};

// DELETE /payroll/payment/{paymentId}
module.exports.deletePayment = async (event) => {
  try {
    const paymentId = event.pathParameters?.paymentId;
    if (!paymentId) return sendResponse(400, { message: 'paymentId is required' });

    const existingRes = await dynamoDb.get({ TableName: SALARY_PAYMENTS_TABLE, Key: { paymentId } }).promise();
    const existing = existingRes.Item;
    if (!existing) return sendResponse(404, { message: 'Salary payment not found' });
    if (existing.status === 'paid') {
      return sendResponse(400, { message: 'Paid salary payment cannot be deleted' });
    }

    await dynamoDb.delete({ TableName: SALARY_PAYMENTS_TABLE, Key: { paymentId } }).promise();

    if (existing.expenseId) {
      try {
        await dynamoDb.delete({ TableName: EXPENSES_TABLE, Key: { expenseId: existing.expenseId } }).promise();
      } catch (delErr) {
        console.error('Failed to delete linked salary expense:', delErr.message);
      }
    }

    return sendResponse(200, { message: 'Salary payment deleted' });
  } catch (err) {
    console.error('deletePayment error:', err);
    return sendResponse(500, { message: err.message || 'Failed to delete salary payment' });
  }
};
