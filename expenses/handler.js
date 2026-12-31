const { v4: uuidv4 } = require('uuid');
const { dynamodb } = require('../utils/db');
const { sendResponse, formatDate } = require('../utils');

const EXPENSES_TABLE = process.env.EXPENSES_TABLE;
const EXPENSE_PARTNERS_TABLE = process.env.EXPENSE_PARTNERS_TABLE;
const USERS_TABLE = process.env.USERS_TABLE;
const SALARY_PAYMENTS_TABLE = process.env.SALARY_PAYMENTS_TABLE || `${process.env.stage || 'dev'}SalaryPaymentsTable`;

const getAuth = (event) => {
  const a = event?.requestContext?.authorizer?.lambda || event?.requestContext?.authorizer || {};
  return {
    username: a.username || 'system',
    role: (a.role || '').toLowerCase(),
    userId: a.userId || a.sub || '',
    name: a.name || a.username || 'User',
  };
};

const nowIso = () => formatDate(new Date().toISOString());
const today = () => new Date().toISOString().slice(0, 10);
const asMonth = (d) => String(d || today()).slice(0, 7);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const cleanStr = (v) => (v === undefined || v === null) ? '' : String(v).trim();

const parseBody = (event) => {
  if (!event?.body) return {};
  return typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
};

const normalizePath = (event) => {
  const raw = event.rawPath || event.path || '';
  const stage = event.requestContext?.stage;
  if (stage && stage !== '$default' && raw.startsWith(`/${stage}/`)) {
    return raw.slice(stage.length + 1);
  }
  return raw;
};

const response = (statusCode, body) => sendResponse(statusCode, body);

const isCompletedExpense = (item) => {
  if (!item) return false;
  if (item.completed === true) return true;
  // Backwards compatibility: previously clinic-paid expenses had status === 'paid' and paidBy !== 'user'/'admin'
  return item.status === 'paid' && item.paidBy !== 'user' && item.paidBy !== 'admin';
};

const scanAll = async (params) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await dynamodb.scan({ ...params, ExclusiveStartKey }).promise();
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const getUserProfile = async (auth) => {
  if (auth.userId && USERS_TABLE) {
    try {
      const res = await dynamodb.get({ TableName: USERS_TABLE, Key: { userId: auth.userId } }).promise();
      if (res.Item) return res.Item;
    } catch (_) { /* ignore */ }
  }
  if (auth.username && USERS_TABLE) {
    try {
      const res = await dynamodb.query({
        TableName: USERS_TABLE,
        IndexName: 'username-index',
        KeyConditionExpression: 'username = :u',
        ExpressionAttributeValues: { ':u': auth.username },
      }).promise();
      if (res.Items && res.Items[0]) return res.Items[0];
    } catch (_) { /* ignore */ }
  }
  return null;
};

const isOwnerOf = (existing, auth, profile) => {
  const uid = profile?.userId || auth.userId;
  return Boolean(
    (existing.createdBy && existing.createdBy === auth.username) ||
    (uid && existing.createdByUserId === uid)
  );
};

const syncSalaryPaymentFromExpense = async (expense, isPaid, adminName, adminId) => {
  if (!expense?.salaryPaymentId || !SALARY_PAYMENTS_TABLE) return;
  try {
    const res = await dynamodb.get({
      TableName: SALARY_PAYMENTS_TABLE,
      Key: { paymentId: expense.salaryPaymentId },
    }).promise();
    const payment = res.Item;
    if (!payment) return;

    const now = nowIso();
    await dynamodb.update({
      TableName: SALARY_PAYMENTS_TABLE,
      Key: { paymentId: payment.paymentId },
      UpdateExpression: 'SET #s = :s, paidAt = :paidAt, paidByAdminName = :name, paidByAdminId = :id, lastUpdatedDateTime = :now',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':s': isPaid ? 'paid' : 'unpaid',
        ':paidAt': isPaid ? (payment.paidAt || now) : null,
        ':name': isPaid ? (adminName || payment.paidByAdminName || '') : '',
        ':id': isPaid ? (adminId || payment.paidByAdminId || '') : '',
        ':now': now,
      },
    }).promise();
  } catch (err) {
    console.error(`Failed to sync salary payment ${expense.salaryPaymentId}:`, err.message);
  }
};

const buildExpenseItem = (body, auth, creatorProfile) => {
  const isAdmin = auth.role === 'admin';
  const date = cleanStr(body.date) || today();
  const amount = num(body.amount);
  if (amount < 0) throw new Error('Amount must be 0 or greater');

  const requestedStatus = body.status === 'paid' ? 'paid' : 'unpaid';
  const rawPaidBy = cleanStr(body.paidBy || body.claimPaymentMode).toLowerCase();
  const requestedPaidBy = ['user', 'clinic', 'admin'].includes(rawPaidBy) ? rawPaidBy : null;

  const createdByName = creatorProfile?.name || auth.name || auth.username || 'User';
  const createdByUserId = creatorProfile?.userId || auth.userId || '';
  const now = nowIso();

  const item = {
    expenseId: uuidv4(),
    date,
    month: asMonth(date),
    category: cleanStr(body.category) || 'general',
    title: cleanStr(body.title),
    description: cleanStr(body.description),
    amount,
    status: 'unpaid',
    approvalStatus: isAdmin ? 'approved' : 'pending',
    completed: false,
    completedAt: null,
    paidBy: null,
    claimPaymentMode: requestedPaidBy || 'unpaid',
    userPaid: false,
    adminPaid: false,
    settledByUser: false,
    paidAt: null,
    paidByAdminName: '',
    paidByAdminId: '',
    payeeType: cleanStr(body.payeeType) || 'other', // vendor | partner | staff | patient | other
    payeeId: cleanStr(body.payeeId),
    payeeName: cleanStr(body.payeeName),
    vendorId: cleanStr(body.vendorId),
    partnerId: cleanStr(body.partnerId),
    patientName: cleanStr(body.patientName),
    patientId: cleanStr(body.patientId),
    outsideLabTestName: cleanStr(body.outsideLabTestName),
    billReference: cleanStr(body.billReference),
    notes: cleanStr(body.notes),
    createdBy: auth.username || '',
    createdByUserId,
    createdByName,
    createdByRole: auth.role || '',
    createdDateTime: now,
    lastUpdatedDateTime: now,
    lastUpdatedBy: auth.username || '',
    salaryMonth: cleanStr(body.salaryMonth),
    salaryUserId: cleanStr(body.salaryUserId),
    salaryStaffId: cleanStr(body.salaryStaffId),
    salaryPaymentId: cleanStr(body.salaryPaymentId),
  };

  if (!item.title) throw new Error('Title is required');
  if (!item.date) throw new Error('Date is required');

  if (isAdmin) {
    item.approvalStatus = 'approved';
    if (requestedStatus === 'paid' && (!requestedPaidBy || requestedPaidBy === 'clinic')) {
      // Final completion: Clinic paid
      item.status = 'paid';
      item.paidBy = 'clinic';
      item.completed = true;
      item.completedAt = now;
      item.paidAt = now;
      item.paidByAdminName = createdByName;
      item.paidByAdminId = createdByUserId;
    } else if (requestedPaidBy === 'admin') {
      // Admin paid from own pocket — NOT completed until clinic pays/reimburses
      item.status = 'unpaid';
      item.paidBy = 'admin';
      item.adminPaid = true;
      item.completed = false;
      item.completedAt = null;
      item.paidAt = null;
    } else {
      item.status = 'unpaid';
      item.paidBy = requestedPaidBy === 'user' ? 'user' : null;
      item.userPaid = requestedPaidBy === 'user';
      item.completed = false;
      item.completedAt = null;
    }
  } else {
    // Non-admin submissions always go to admin approval.
    // User can indicate: 'unpaid', 'user' (paid by self), or 'clinic' (paid by clinic already).
    item.approvalStatus = 'pending';
    item.status = 'unpaid';
    item.completed = false;
    item.completedAt = null;
    if (requestedPaidBy === 'user' || body.userPaid === true) {
      item.claimPaymentMode = 'user';
      item.userPaid = true;
      item.paidBy = 'user';
    } else if (requestedPaidBy === 'clinic') {
      item.claimPaymentMode = 'clinic';
      item.userPaid = false;
      item.paidBy = 'clinic';
    } else {
      item.claimPaymentMode = 'unpaid';
      item.userPaid = false;
      item.paidBy = null;
    }
  }

  return item;
};

const listExpenses = async (event) => {
  const auth = getAuth(event);
  const isAdmin = auth.role === 'admin';
  const qs = event.queryStringParameters || {};
  const month = cleanStr(qs.month);
  const status = cleanStr(qs.status);
  const category = cleanStr(qs.category);
  const approvalStatus = cleanStr(qs.approvalStatus);
  const mine = qs.mine === 'true';

  let items = [];
  if (month) {
    try {
      const res = await dynamodb.query({
        TableName: EXPENSES_TABLE,
        IndexName: 'month-index',
        KeyConditionExpression: '#m = :month',
        ExpressionAttributeNames: { '#m': 'month' },
        ExpressionAttributeValues: { ':month': month },
      }).promise();
      items = res.Items || [];
    } catch (err) {
      console.error('month-index query failed, falling back to scan:', err.message);
      items = await scanAll({
        TableName: EXPENSES_TABLE,
        FilterExpression: '#m = :month',
        ExpressionAttributeNames: { '#m': 'month' },
        ExpressionAttributeValues: { ':month': month },
      });
    }
  } else {
    items = await scanAll({ TableName: EXPENSES_TABLE });
  }

  // Rule #1: Non-admin users can ONLY view expenses created by themselves.
  if (!isAdmin || mine) {
    const profile = await getUserProfile(auth);
    items = items.filter((i) => isOwnerOf(i, auth, profile));
  }

  if (status === 'completed') {
    items = items.filter((i) => isCompletedExpense(i));
  } else if (status) {
    items = items.filter((i) => i.status === status);
  }
  if (category) items = items.filter((i) => i.category === category);
  if (approvalStatus) items = items.filter((i) => i.approvalStatus === approvalStatus);

  items = items.map((item) => ({
    ...item,
    completed: isCompletedExpense(item),
  }));

  items.sort((a, b) => {
    const d = String(b.date || '').localeCompare(String(a.date || ''));
    if (d !== 0) return d;
    return String(b.createdDateTime || '').localeCompare(String(a.createdDateTime || ''));
  });

  const summary = items.reduce((acc, it) => {
    const amt = num(it.amount);
    acc.total += amt;
    if (it.completed) {
      acc.paid += amt;
      acc.completed += amt;
    } else {
      acc.unpaid += amt;
    }
    if (it.approvalStatus === 'pending') acc.pendingApproval += 1;
    if (!it.completed && (it.userPaid || it.adminPaid)) acc.pendingReimbursement += amt;
    return acc;
  }, { total: 0, paid: 0, unpaid: 0, completed: 0, pendingApproval: 0, pendingReimbursement: 0 });

  return response(200, { data: items, summary });
};

const getExpense = async (event) => {
  const auth = getAuth(event);
  const expenseId = event.pathParameters?.expenseId;
  if (!expenseId) return response(400, { message: 'expenseId is required' });
  const res = await dynamodb.get({ TableName: EXPENSES_TABLE, Key: { expenseId } }).promise();
  if (!res.Item) return response(404, { message: 'Expense not found' });

  if (auth.role !== 'admin') {
    const profile = await getUserProfile(auth);
    if (!isOwnerOf(res.Item, auth, profile)) {
      return response(403, { message: 'Not allowed to view this expense' });
    }
  }
  return response(200, { data: { ...res.Item, completed: isCompletedExpense(res.Item) } });
};

const createExpense = async (event) => {
  const auth = getAuth(event);
  const body = parseBody(event);
  const creatorProfile = await getUserProfile(auth);
  let item;
  try {
    item = buildExpenseItem(body, auth, creatorProfile);
  } catch (e) {
    return response(400, { message: e.message });
  }

  await dynamodb.put({
    TableName: EXPENSES_TABLE,
    Item: item,
    ConditionExpression: 'attribute_not_exists(expenseId)',
  }).promise();

  return response(201, { message: 'Expense created', data: item });
};

const updateExpense = async (event) => {
  const auth = getAuth(event);
  const isAdmin = auth.role === 'admin';
  const expenseId = event.pathParameters?.expenseId;
  if (!expenseId) return response(400, { message: 'expenseId is required' });
  const body = parseBody(event);

  const existingRes = await dynamodb.get({ TableName: EXPENSES_TABLE, Key: { expenseId } }).promise();
  const existing = existingRes.Item;
  if (!existing) return response(404, { message: 'Expense not found' });

  // Rule #6: Completed (clinic-paid) expenses cannot be edited by anyone.
  if (isCompletedExpense(existing)) {
    return response(400, { message: 'Completed expense cannot be edited' });
  }

  const profile = await getUserProfile(auth);
  const isOwner = isOwnerOf(existing, auth, profile);
  if (!isAdmin && !isOwner) return response(403, { message: 'Not allowed to edit this expense' });

  // Rule #2: Non-admin can only edit their own expense before admin approval (pending or rejected).
  if (!isAdmin && existing.approvalStatus === 'approved') {
    return response(400, { message: 'Approved expenses cannot be edited' });
  }

  const date = cleanStr(body.date) || existing.date;
  const amount = body.amount !== undefined ? num(body.amount) : num(existing.amount);
  if (amount < 0) return response(400, { message: 'Amount must be 0 or greater' });

  let approvalStatus = existing.approvalStatus || 'pending';
  let status = existing.status || 'unpaid';
  let completed = false;
  let completedAt = null;
  let paidBy = existing.paidBy || null;
  let claimPaymentMode = existing.claimPaymentMode || 'unpaid';
  let userPaid = !!existing.userPaid;
  let adminPaid = !!existing.adminPaid;
  let paidAt = existing.paidAt || null;
  let paidByAdminName = existing.paidByAdminName || '';
  let paidByAdminId = existing.paidByAdminId || '';
  let settledByUser = !!existing.settledByUser;

  const now = nowIso();
  const adminName = profile?.name || auth.name || auth.username || '';
  const adminId = profile?.userId || auth.userId || '';

  if (isAdmin) {
    if (body.approvalStatus && ['pending', 'approved', 'rejected'].includes(body.approvalStatus)) {
      approvalStatus = body.approvalStatus;
    }
    const rawPaidBy = body.paidBy !== undefined ? cleanStr(body.paidBy).toLowerCase() : undefined;
    if (body.status && ['paid', 'unpaid'].includes(body.status)) {
      status = body.status;
    }
    if (rawPaidBy !== undefined && ['clinic', 'admin', 'user', ''].includes(rawPaidBy)) {
      paidBy = rawPaidBy || null;
    }

    if (
      approvalStatus === 'approved' &&
      existing.approvalStatus !== 'approved' &&
      existing.claimPaymentMode === 'clinic' &&
      body.status !== 'unpaid' &&
      paidBy !== 'admin' &&
      paidBy !== 'user'
    ) {
      status = 'paid';
      paidBy = 'clinic';
    }

    if (status === 'paid' && (!paidBy || paidBy === 'clinic')) {
      // Clinic payment = final completion
      approvalStatus = approvalStatus === 'rejected' ? 'approved' : approvalStatus;
      status = 'paid';
      paidBy = 'clinic';
      completed = true;
      completedAt = now;
      paidAt = existing.paidAt || now;
      paidByAdminName = adminName;
      paidByAdminId = adminId;
      if (userPaid) settledByUser = true;
    } else if (paidBy === 'admin') {
      // Admin paid personally — awaiting clinic reimbursement
      approvalStatus = 'approved';
      status = 'unpaid';
      adminPaid = true;
      completed = false;
      completedAt = null;
      paidAt = null;
      paidByAdminName = adminName;
      paidByAdminId = adminId;
    } else {
      status = 'unpaid';
      completed = false;
      completedAt = null;
      paidAt = null;
      if (paidBy === 'user') userPaid = true;
    }
  } else {
    // Non-admin edits while pending/rejected
    const mode = cleanStr(body.paidBy || body.claimPaymentMode).toLowerCase();
    status = 'unpaid';
    completed = false;
    completedAt = null;
    paidAt = null;
    paidByAdminName = '';
    paidByAdminId = '';
    if (mode === 'user' || body.userPaid === true) {
      claimPaymentMode = 'user';
      userPaid = true;
      paidBy = 'user';
    } else if (mode === 'clinic') {
      claimPaymentMode = 'clinic';
      userPaid = false;
      paidBy = 'clinic';
    } else if (mode === 'unpaid' || mode === '') {
      claimPaymentMode = 'unpaid';
      userPaid = false;
      paidBy = null;
    }
    if (approvalStatus === 'rejected') approvalStatus = 'pending';
  }

  const updated = {
    ...existing,
    date,
    month: asMonth(date),
    category: cleanStr(body.category) || existing.category || 'general',
    title: cleanStr(body.title) || existing.title,
    description: cleanStr(body.description),
    amount,
    status,
    approvalStatus,
    completed,
    completedAt,
    paidBy,
    claimPaymentMode,
    userPaid,
    adminPaid,
    settledByUser,
    paidAt,
    paidByAdminName,
    paidByAdminId,
    payeeType: cleanStr(body.payeeType) || existing.payeeType || 'other',
    payeeId: cleanStr(body.payeeId),
    payeeName: cleanStr(body.payeeName),
    vendorId: cleanStr(body.vendorId),
    partnerId: cleanStr(body.partnerId),
    patientName: cleanStr(body.patientName),
    patientId: cleanStr(body.patientId),
    outsideLabTestName: cleanStr(body.outsideLabTestName),
    billReference: cleanStr(body.billReference),
    notes: cleanStr(body.notes),
    salaryMonth: cleanStr(body.salaryMonth) || existing.salaryMonth || '',
    salaryUserId: cleanStr(body.salaryUserId) || existing.salaryUserId || '',
    salaryStaffId: cleanStr(body.salaryStaffId) || existing.salaryStaffId || '',
    salaryPaymentId: existing.salaryPaymentId || '',
    lastUpdatedDateTime: now,
    lastUpdatedBy: auth.username || '',
  };

  await dynamodb.put({ TableName: EXPENSES_TABLE, Item: updated }).promise();

  if (updated.salaryPaymentId) {
    const salaryIsPaid = updated.completed || updated.adminPaid;
    await syncSalaryPaymentFromExpense(updated, salaryIsPaid, adminName, adminId);
  }

  return response(200, { message: 'Expense updated', data: updated });
};

const deleteExpense = async (event) => {
  const auth = getAuth(event);
  const isAdmin = auth.role === 'admin';
  const expenseId = event.pathParameters?.expenseId;
  if (!expenseId) return response(400, { message: 'expenseId is required' });

  const existingRes = await dynamodb.get({ TableName: EXPENSES_TABLE, Key: { expenseId } }).promise();
  const existing = existingRes.Item;
  if (!existing) return response(404, { message: 'Expense not found' });

  if (isCompletedExpense(existing)) {
    return response(400, { message: 'Completed expense cannot be deleted' });
  }

  if (!isAdmin) {
    const profile = await getUserProfile(auth);
    if (!isOwnerOf(existing, auth, profile)) {
      return response(403, { message: 'Not allowed to delete this expense' });
    }
    if (existing.approvalStatus === 'approved' || existing.status === 'paid') {
      return response(400, { message: 'Approved/paid expenses cannot be deleted' });
    }
  }

  await dynamodb.delete({ TableName: EXPENSES_TABLE, Key: { expenseId } }).promise();

  // If this was an unpaid salary expense linked to a SalaryPayments record, clean up that payment too
  if (existing.salaryPaymentId && SALARY_PAYMENTS_TABLE) {
    try {
      await dynamodb.delete({
        TableName: SALARY_PAYMENTS_TABLE,
        Key: { paymentId: existing.salaryPaymentId },
      }).promise();
    } catch (err) {
      console.error('Failed to delete linked salary payment:', err.message);
    }
  }

  return response(200, { message: 'Expense deleted' });
};

const settleExpense = async (event) => {
  const auth = getAuth(event);
  if (auth.role !== 'admin') return response(403, { message: 'Admin only' });
  const expenseId = event.pathParameters?.expenseId;
  if (!expenseId) return response(400, { message: 'expenseId is required' });
  const body = parseBody(event);

  const existingRes = await dynamodb.get({ TableName: EXPENSES_TABLE, Key: { expenseId } }).promise();
  const existing = existingRes.Item;
  if (!existing) return response(404, { message: 'Expense not found' });

  if (isCompletedExpense(existing)) {
    return response(400, { message: 'Completed expense cannot be modified' });
  }

  const profile = await getUserProfile(auth);
  const adminName = profile?.name || auth.name || auth.username || '';
  const adminId = profile?.userId || auth.userId || '';
  const now = nowIso();
  const action = cleanStr(body.action) || 'pay'; // pay | admin_paid | approve | reject

  let patch = {};
  if (action === 'reject') {
    patch = {
      approvalStatus: 'rejected',
      status: 'unpaid',
      completed: false,
      completedAt: null,
      paidAt: null,
      paidByAdminName: '',
      paidByAdminId: '',
    };
  } else if (action === 'approve') {
    const claimedClinicPaid =
      existing.claimPaymentMode === 'clinic' ||
      (existing.paidBy === 'clinic' && !existing.userPaid && !existing.adminPaid);
    if (claimedClinicPaid) {
      // User reported the clinic already paid — approving finalizes & completes it immediately
      patch = {
        approvalStatus: 'approved',
        status: 'paid',
        paidBy: 'clinic',
        completed: true,
        completedAt: now,
        paidAt: existing.paidAt || now,
        userPaid: false,
        adminPaid: false,
        settledByUser: false,
        paidByAdminName: adminName,
        paidByAdminId: adminId,
      };
    } else {
      patch = { approvalStatus: 'approved' };
    }
  } else if (action === 'admin_paid' || (action === 'pay' && body.paidBy === 'admin')) {
    // Admin paid personally — approved, awaiting clinic reimbursement (NOT completed yet)
    patch = {
      approvalStatus: 'approved',
      status: 'unpaid',
      paidBy: 'admin',
      adminPaid: true,
      completed: false,
      completedAt: null,
      paidAt: null,
      paidByAdminName: adminName,
      paidByAdminId: adminId,
    };
  } else {
    // Clinic paid = FINAL completion for every expense (including reimbursement of user/admin-paid items)
    patch = {
      approvalStatus: 'approved',
      status: 'paid',
      paidBy: 'clinic',
      completed: true,
      completedAt: now,
      paidAt: now,
      userPaid: !!existing.userPaid,
      adminPaid: !!existing.adminPaid,
      settledByUser: !!existing.userPaid,
      paidByAdminName: adminName,
      paidByAdminId: adminId,
    };
  }

  const updated = {
    ...existing,
    ...patch,
    notes: body.notes !== undefined ? cleanStr(body.notes) : (existing.notes || ''),
    lastUpdatedDateTime: now,
    lastUpdatedBy: auth.username || '',
  };

  await dynamodb.put({ TableName: EXPENSES_TABLE, Item: updated }).promise();

  // Keep linked salary payment in sync when clinic pays OR admin pays out of pocket
  if (updated.salaryPaymentId && (updated.completed || updated.adminPaid)) {
    await syncSalaryPaymentFromExpense(updated, true, adminName, adminId);
  } else if (updated.salaryPaymentId && action === 'reject') {
    await syncSalaryPaymentFromExpense(updated, false, adminName, adminId);
  }

  return response(200, {
    message: updated.completed
      ? action === 'approve'
        ? 'Expense approved and marked completed (clinic paid)'
        : 'Expense marked paid by clinic (completed)'
      : updated.adminPaid
        ? 'Marked as paid by admin (pending clinic reimbursement)'
        : 'Expense updated',
    data: updated,
  });
};

// Rule #9: Consolidated payments to partners (monthly + all-time total)
const getPartnerSummary = async (event) => {
  const auth = getAuth(event);
  if (auth.role !== 'admin') return response(403, { message: 'Admin only' });
  const qs = event.queryStringParameters || {};
  const month = cleanStr(qs.month) || asMonth(today());

  const [partners, expenses] = await Promise.all([
    scanAll({ TableName: EXPENSE_PARTNERS_TABLE }),
    scanAll({ TableName: EXPENSES_TABLE }),
  ]);

  const partnerMap = new Map();
  for (const p of partners) {
    partnerMap.set(p.partnerId, {
      partnerId: p.partnerId,
      name: p.name || 'Partner',
      type: p.type || 'lab',
      contactNumber: p.contactNumber || '',
      totalMonth: 0,
      paidMonth: 0,
      unpaidMonth: 0,
      countMonth: 0,
      totalAllTime: 0,
      paidAllTime: 0,
      unpaidAllTime: 0,
      countAllTime: 0,
      monthlyMap: {},
    });
  }

  const partnerExpenses = expenses.filter(
    (e) => e.partnerId || e.payeeType === 'partner' || e.category === 'outside_lab_test'
  );

  for (const e of partnerExpenses) {
    if (e.approvalStatus === 'rejected') continue;
    const key = e.partnerId || `name:${cleanStr(e.payeeName) || 'Unassigned'}`;
    if (!partnerMap.has(key)) {
      partnerMap.set(key, {
        partnerId: e.partnerId || key,
        name: cleanStr(e.payeeName) || 'Unassigned Partner',
        type: e.category === 'outside_lab_test' ? 'lab' : 'other',
        contactNumber: '',
        totalMonth: 0,
        paidMonth: 0,
        unpaidMonth: 0,
        countMonth: 0,
        totalAllTime: 0,
        paidAllTime: 0,
        unpaidAllTime: 0,
        countAllTime: 0,
        monthlyMap: {},
      });
    }

    const row = partnerMap.get(key);
    const amt = num(e.amount);
    const isPaid = isCompletedExpense(e);
    const m = cleanStr(e.month) || asMonth(e.date);

    row.totalAllTime += amt;
    row.countAllTime += 1;
    if (isPaid) row.paidAllTime += amt; else row.unpaidAllTime += amt;

    if (!row.monthlyMap[m]) row.monthlyMap[m] = { month: m, total: 0, paid: 0, unpaid: 0, count: 0 };
    row.monthlyMap[m].total += amt;
    row.monthlyMap[m].count += 1;
    if (isPaid) row.monthlyMap[m].paid += amt; else row.monthlyMap[m].unpaid += amt;

    if (m === month) {
      row.totalMonth += amt;
      row.countMonth += 1;
      if (isPaid) row.paidMonth += amt; else row.unpaidMonth += amt;
    }
  }

  const partnerRows = Array.from(partnerMap.values())
    .map(({ monthlyMap, ...rest }) => ({
      ...rest,
      monthlyBreakdown: Object.values(monthlyMap).sort((a, b) => b.month.localeCompare(a.month)),
    }))
    .sort((a, b) => b.totalAllTime - a.totalAllTime || a.name.localeCompare(b.name));

  const totals = partnerRows.reduce((acc, r) => {
    acc.totalMonth += r.totalMonth;
    acc.paidMonth += r.paidMonth;
    acc.unpaidMonth += r.unpaidMonth;
    acc.totalAllTime += r.totalAllTime;
    acc.paidAllTime += r.paidAllTime;
    acc.unpaidAllTime += r.unpaidAllTime;
    return acc;
  }, { totalMonth: 0, paidMonth: 0, unpaidMonth: 0, totalAllTime: 0, paidAllTime: 0, unpaidAllTime: 0 });

  return response(200, { data: { month, totals, partners: partnerRows } });
};

const listPartners = async () => {
  const items = await scanAll({ TableName: EXPENSE_PARTNERS_TABLE });
  items.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  return response(200, { data: items });
};

const createPartner = async (event) => {
  const auth = getAuth(event);
  if (auth.role !== 'admin') return response(403, { message: 'Admin only' });
  const body = parseBody(event);
  const name = cleanStr(body.name);
  if (!name) return response(400, { message: 'Name is required' });
  const item = {
    partnerId: uuidv4(),
    name,
    type: cleanStr(body.type) || 'lab',
    contactNumber: cleanStr(body.contactNumber),
    address: cleanStr(body.address),
    details: cleanStr(body.details),
    isActive: body.isActive !== false,
    createdDateTime: nowIso(),
    lastUpdatedDateTime: nowIso(),
  };
  await dynamodb.put({ TableName: EXPENSE_PARTNERS_TABLE, Item: item, ConditionExpression: 'attribute_not_exists(partnerId)' }).promise();
  return response(201, { message: 'Partner created', data: item });
};

const updatePartner = async (event) => {
  const auth = getAuth(event);
  if (auth.role !== 'admin') return response(403, { message: 'Admin only' });
  const partnerId = event.pathParameters?.partnerId;
  if (!partnerId) return response(400, { message: 'partnerId is required' });
  const body = parseBody(event);
  const existingRes = await dynamodb.get({ TableName: EXPENSE_PARTNERS_TABLE, Key: { partnerId } }).promise();
  const existing = existingRes.Item;
  if (!existing) return response(404, { message: 'Partner not found' });
  const updated = {
    ...existing,
    name: cleanStr(body.name) || existing.name,
    type: cleanStr(body.type) || existing.type,
    contactNumber: cleanStr(body.contactNumber),
    address: cleanStr(body.address),
    details: cleanStr(body.details),
    isActive: body.isActive !== undefined ? !!body.isActive : existing.isActive,
    lastUpdatedDateTime: nowIso(),
  };
  await dynamodb.put({ TableName: EXPENSE_PARTNERS_TABLE, Item: updated }).promise();
  return response(200, { message: 'Partner updated', data: updated });
};

const deletePartner = async (event) => {
  const auth = getAuth(event);
  if (auth.role !== 'admin') return response(403, { message: 'Admin only' });
  const partnerId = event.pathParameters?.partnerId;
  if (!partnerId) return response(400, { message: 'partnerId is required' });
  await dynamodb.delete({ TableName: EXPENSE_PARTNERS_TABLE, Key: { partnerId } }).promise();
  return response(200, { message: 'Partner deleted' });
};

module.exports.handler = async (event) => {
  try {
    const method = (event.requestContext?.http?.method || event.httpMethod || '').toUpperCase();
    const path = normalizePath(event).replace(/\/+$/, '') || '/';

    if (path === '/expenses') {
      if (method === 'GET') return await listExpenses(event);
      if (method === 'POST') return await createExpense(event);
      return response(405, { message: `Method ${method} not allowed on ${path}` });
    }

    if (path === '/expenses/salary-generate') {
      return response(410, { message: 'Bulk salary generation has moved to Users > Payroll > Release Salary.' });
    }

    if (path === '/expenses/partners/summary') {
      if (method === 'GET') return await getPartnerSummary(event);
      return response(405, { message: `Method ${method} not allowed on ${path}` });
    }

    if (path === '/expenses/partners') {
      if (method === 'GET') return await listPartners(event);
      if (method === 'POST') return await createPartner(event);
      return response(405, { message: `Method ${method} not allowed on ${path}` });
    }

    const partnerMatch = path.match(/^\/expenses\/partners\/([^/]+)$/);
    if (partnerMatch) {
      event.pathParameters = { ...(event.pathParameters || {}), partnerId: decodeURIComponent(partnerMatch[1]) };
      if (method === 'PUT') return await updatePartner(event);
      if (method === 'DELETE') return await deletePartner(event);
      return response(405, { message: `Method ${method} not allowed on ${path}` });
    }

    const settleMatch = path.match(/^\/expenses\/([^/]+)\/settle$/);
    if (settleMatch) {
      event.pathParameters = { ...(event.pathParameters || {}), expenseId: decodeURIComponent(settleMatch[1]) };
      if (method === 'POST') return await settleExpense(event);
      return response(405, { message: `Method ${method} not allowed on ${path}` });
    }

    const idMatch = path.match(/^\/expenses\/([^/]+)$/);
    if (idMatch) {
      event.pathParameters = { ...(event.pathParameters || {}), expenseId: decodeURIComponent(idMatch[1]) };
      if (method === 'GET') return await getExpense(event);
      if (method === 'PUT') return await updateExpense(event);
      if (method === 'DELETE') return await deleteExpense(event);
      return response(405, { message: `Method ${method} not allowed on ${path}` });
    }

    return response(404, { message: `Expense route not found: ${method} ${path}` });
  } catch (err) {
    console.error('Expenses handler error:', err);
    return response(500, { message: err.message || 'Internal server error' });
  }
};
