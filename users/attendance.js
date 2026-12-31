const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const { sendResponse, formatDate } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const ATTENDANCE_TABLE = process.env.ATTENDANCE_TABLE;
const USERS_TABLE = process.env.USERS_TABLE;

const VALID_STATUS = ['present', 'absent', 'leave', 'half_day'];
const VALID_LEAVE_TYPES = ['paid', 'unpaid', 'none'];
const VALID_DAY_TYPES = ['full_day', 'half_day'];

const monthKey = (date) => String(date || '').slice(0, 7); // YYYY-MM

module.exports.markAttendance = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { userId, date, status, leaveType = 'none', dayType = 'full_day', notes = '' } = body || {};
    if (!userId || !date || !status) return sendResponse(400, { message: 'userId, date, status are required' });
    if (!VALID_STATUS.includes(status)) return sendResponse(400, { message: `Invalid status. Allowed: ${VALID_STATUS.join(', ')}` });
    if (!VALID_LEAVE_TYPES.includes(leaveType)) return sendResponse(400, { message: 'Invalid leaveType' });
    if (!VALID_DAY_TYPES.includes(dayType)) return sendResponse(400, { message: 'Invalid dayType' });

    const userRes = await dynamoDb.get({ TableName: USERS_TABLE, Key: { userId } }).promise();
    if (!userRes.Item) return sendResponse(404, { message: 'User not found' });
    const user = userRes.Item;

    // Find existing record for user+date (query by userId then filter) - small data per user
    const existing = await dynamoDb.query({
      TableName: ATTENDANCE_TABLE,
      IndexName: 'userId-index',
      KeyConditionExpression: 'userId = :uid',
      FilterExpression: '#dt = :date',
      ExpressionAttributeNames: { '#dt': 'date' },
      ExpressionAttributeValues: { ':uid': userId, ':date': date },
    }).promise();

    const now = formatDate(new Date().toISOString());
    const recordedBy = event?.requestContext?.authorizer?.lambda?.username || event?.requestContext?.authorizer?.username || 'admin';

    const item = {
      attendanceId: existing.Items && existing.Items[0] ? existing.Items[0].attendanceId : uuidv4(),
      userId,
      userName: user.name,
      role: user.role,
      date,
      month: monthKey(date),
      status,
      leaveType: status === 'leave' || status === 'absent' || status === 'half_day' ? leaveType : 'none',
      dayType: status === 'half_day' ? 'half_day' : dayType,
      notes,
      recordedBy,
      createdDateTime: existing.Items && existing.Items[0] ? existing.Items[0].createdDateTime : now,
      lastUpdatedDateTime: now,
    };

    await dynamoDb.put({ TableName: ATTENDANCE_TABLE, Item: item }).promise();
    return sendResponse(200, { message: 'Attendance saved', data: item });
  } catch (err) {
    console.error('markAttendance error:', err);
    return sendResponse(500, { message: err.message || 'Failed to mark attendance' });
  }
};

module.exports.listAttendance = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { userId, month, date } = qs;
    let items = [];

    if (userId) {
      const params = {
        TableName: ATTENDANCE_TABLE,
        IndexName: 'userId-index',
        KeyConditionExpression: 'userId = :uid',
        ExpressionAttributeValues: { ':uid': userId },
      };
      if (month) {
        params.FilterExpression = '#m = :month';
        params.ExpressionAttributeNames = { '#m': 'month' };
        params.ExpressionAttributeValues[':month'] = month;
      } else if (date) {
        params.FilterExpression = '#d = :date';
        params.ExpressionAttributeNames = { '#d': 'date' };
        params.ExpressionAttributeValues[':date'] = date;
      }
      const res = await dynamoDb.query(params).promise();
      items = res.Items || [];
    } else if (month) {
      const res = await dynamoDb.query({
        TableName: ATTENDANCE_TABLE,
        IndexName: 'month-index',
        KeyConditionExpression: '#m = :month',
        ExpressionAttributeNames: { '#m': 'month' },
        ExpressionAttributeValues: { ':month': month },
      }).promise();
      items = res.Items || [];
    } else if (date) {
      // scan with filter (small scale)
      const res = await dynamoDb.scan({
        TableName: ATTENDANCE_TABLE,
        FilterExpression: '#d = :date',
        ExpressionAttributeNames: { '#d': 'date' },
        ExpressionAttributeValues: { ':date': date },
      }).promise();
      items = res.Items || [];
    } else {
      return sendResponse(400, { message: 'Provide userId, month (YYYY-MM), or date (YYYY-MM-DD)' });
    }

    items.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listAttendance error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list attendance' });
  }
};
