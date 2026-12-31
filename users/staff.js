const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const { sendResponse, formatDate } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const STAFF_TABLE = process.env.STAFF_TABLE;

const getAuth = (event) => {
  const a = event?.requestContext?.authorizer?.lambda || event?.requestContext?.authorizer || {};
  return { username: a.username || 'system', role: (a.role || '').toLowerCase() };
};

// POST /staff - create temporary staff (admin)
module.exports.createStaff = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { name, role = 'temporary', phone = '', email = '', baseSalary = 0, startDate, endDate = '', notes = '' } = body || {};
    if (!name || !String(name).trim()) return sendResponse(400, { message: 'name is required' });
    if (!startDate) return sendResponse(400, { message: 'startDate is required (YYYY-MM-DD)' });
    const now = formatDate(new Date().toISOString());
    const auth = getAuth(event);
    const item = {
      staffId: uuidv4(),
      name: String(name).trim(),
      role: String(role || 'temporary'),
      phone: String(phone || ''),
      email: String(email || ''),
      baseSalary: Number(baseSalary) || 0,
      salaryType: 'monthly',
      startDate: String(startDate).slice(0, 10),
      endDate: endDate ? String(endDate).slice(0, 10) : '',
      status: 'ACTIVE', // ACTIVE | INACTIVE
      userType: 'temporary',
      notes: String(notes || '').slice(0, 500),
      createdBy: auth.username,
      createdDateTime: now,
      lastUpdatedDateTime: now,
    };
    await dynamoDb.put({ TableName: STAFF_TABLE, Item: item, ConditionExpression: 'attribute_not_exists(staffId)' }).promise();
    return sendResponse(201, { message: 'Temporary staff created', data: item });
  } catch (err) {
    console.error('createStaff error:', err);
    return sendResponse(500, { message: err.message || 'Failed to create staff' });
  }
};

// GET /staff?status=
module.exports.listStaff = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { status, search } = qs;
    let items = [];
    if (status) {
      const res = await dynamoDb.query({
        TableName: STAFF_TABLE,
        IndexName: 'status-index',
        KeyConditionExpression: '#s = :status',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':status': status },
      }).promise();
      items = res.Items || [];
    } else {
      const res = await dynamoDb.scan({ TableName: STAFF_TABLE }).promise();
      items = res.Items || [];
    }
    if (search) {
      const q = String(search).toLowerCase();
      items = items.filter(s => (s.name||'').toLowerCase().includes(q) || (s.phone||'').toLowerCase().includes(q) || (s.role||'').toLowerCase().includes(q));
    }
    items.sort((a, b) => (b.createdDateTime || '').localeCompare(a.createdDateTime || ''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listStaff error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list staff' });
  }
};

// GET /staff/{staffId}
module.exports.getStaff = async (event) => {
  try {
    const staffId = event.pathParameters?.staffId;
    if (!staffId) return sendResponse(400, { message: 'staffId is required' });
    const res = await dynamoDb.get({ TableName: STAFF_TABLE, Key: { staffId } }).promise();
    if (!res.Item) return sendResponse(404, { message: 'Staff not found' });
    return sendResponse(200, { data: res.Item });
  } catch (err) {
    console.error('getStaff error:', err);
    return sendResponse(500, { message: err.message || 'Failed to get staff' });
  }
};

// PUT /staff/{staffId}
module.exports.updateStaff = async (event) => {
  try {
    const staffId = event.pathParameters?.staffId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    if (!staffId) return sendResponse(400, { message: 'staffId is required' });
    const existing = await dynamoDb.get({ TableName: STAFF_TABLE, Key: { staffId } }).promise();
    if (!existing.Item) return sendResponse(404, { message: 'Staff not found' });

    const allowed = ['name','role','phone','email','baseSalary','startDate','endDate','status','notes'];
    const updates = {};
    for (const k of allowed) if (body[k] !== undefined) updates[k] = body[k];
    if (updates.baseSalary !== undefined) updates.baseSalary = Number(updates.baseSalary) || 0;
    if (updates.name !== undefined) updates.name = String(updates.name).trim();
    if (updates.status !== undefined && !['ACTIVE','INACTIVE'].includes(updates.status)) return sendResponse(400, { message: 'status must be ACTIVE or INACTIVE' });
    if (updates.startDate) updates.startDate = String(updates.startDate).slice(0,10);
    if (updates.endDate !== undefined) updates.endDate = updates.endDate ? String(updates.endDate).slice(0,10) : '';
    updates.lastUpdatedDateTime = formatDate(new Date().toISOString());

    const names = Object.keys(updates);
    const expNames = {}; const expValues = {};
    const sets = names.map((k, i) => { expNames[`#k${i}`] = k; expValues[`:v${i}`] = updates[k]; return `#k${i} = :v${i}`; });
    const res = await dynamoDb.update({
      TableName: STAFF_TABLE, Key: { staffId },
      UpdateExpression: 'SET ' + sets.join(', '),
      ExpressionAttributeNames: expNames, ExpressionAttributeValues: expValues,
      ReturnValues: 'ALL_NEW',
    }).promise();
    return sendResponse(200, { message: 'Staff updated', data: res.Attributes });
  } catch (err) {
    console.error('updateStaff error:', err);
    return sendResponse(500, { message: err.message || 'Failed to update staff' });
  }
};
