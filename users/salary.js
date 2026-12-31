const AWS = require('aws-sdk');
const { sendResponse } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const USERS_TABLE = process.env.USERS_TABLE;
const ATTENDANCE_TABLE = process.env.ATTENDANCE_TABLE;

// Salary calculation (monthly):
// - workingDays in month are counted from attendance records present in that month.
// - If no attendance records exist, we fall back to calendar days in month.
// - present = 1 day, half_day = 0.5 day (paid/unpaid based on leaveType), absent/leave = 0 day unless paid.
// - paid leave (leaveType=paid) counts as paid day (1 for full day, 0.5 for half day).
// - unpaid leave/absent counts as 0.
const daysInMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};

const computeSalary = (user, records, month) => {
  const baseSalary = Number(user.baseSalary || 0);
  const calDays = daysInMonth(month);
  const perDay = calDays > 0 ? baseSalary / calDays : 0;

  let presentDays = 0;
  let halfDays = 0;
  let absentDays = 0;
  let leaveDays = 0;
  let paidLeaveDays = 0;
  let unpaidLeaveDays = 0;
  let payableDays = 0;

  for (const r of records) {
    const status = r.status;
    const leaveType = r.leaveType || 'none';
    const dayType = r.dayType || 'full_day';
    const halfFactor = (status === 'half_day' || dayType === 'half_day') ? 0.5 : 1;
    const isPaid = leaveType === 'paid';

    if (status === 'present') {
      presentDays += 1;
      payableDays += 1;
    } else if (status === 'half_day') {
      halfDays += 1;
      // Worked half day always payable. Remaining half payable only when marked paid.
      payableDays += 0.5 + (isPaid ? 0.5 : 0);
      if (isPaid) paidLeaveDays += 0.5; else unpaidLeaveDays += 0.5;
    } else if (status === 'leave') {
      leaveDays += halfFactor;
      if (isPaid) { paidLeaveDays += halfFactor; payableDays += halfFactor; }
      else { unpaidLeaveDays += halfFactor; }
    } else if (status === 'absent') {
      absentDays += halfFactor;
      if (isPaid) { paidLeaveDays += halfFactor; payableDays += halfFactor; }
      else { unpaidLeaveDays += halfFactor; }
    }
  }

  // For days with no attendance record: treat as not marked. We compute based on marked records.
  // Net payable is based on payableDays out of calendar days.
  const grossSalary = baseSalary;
  const deduction = Math.max(0, (calDays - payableDays) * perDay);
  const netSalary = Math.max(0, grossSalary - deduction);

  return {
    month,
    baseSalary,
    calendarDays: calDays,
    perDay: Number(perDay.toFixed(2)),
    markedDays: records.length,
    presentDays,
    halfDays,
    absentDays,
    leaveDays,
    paidLeaveDays,
    unpaidLeaveDays,
    payableDays,
    unmarkedDays: Math.max(0, calDays - records.length),
    deduction: Number(deduction.toFixed(2)),
    netSalary: Number(netSalary.toFixed(2)),
  };
};

module.exports.getSalary = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { userId, month } = qs;
    if (!userId || !month) return sendResponse(400, { message: 'userId and month (YYYY-MM) are required' });

    const userRes = await dynamoDb.get({ TableName: USERS_TABLE, Key: { userId } }).promise();
    if (!userRes.Item) return sendResponse(404, { message: 'User not found' });
    const user = userRes.Item;

    const attRes = await dynamoDb.query({
      TableName: ATTENDANCE_TABLE,
      IndexName: 'userId-index',
      KeyConditionExpression: 'userId = :uid',
      FilterExpression: '#m = :month',
      ExpressionAttributeNames: { '#m': 'month' },
      ExpressionAttributeValues: { ':uid': userId, ':month': month },
    }).promise();

    const salary = computeSalary(user, attRes.Items || [], month);
    return sendResponse(200, { data: { user: { userId: user.userId, name: user.name, role: user.role, baseSalary: user.baseSalary }, salary } });
  } catch (err) {
    console.error('getSalary error:', err);
    return sendResponse(500, { message: err.message || 'Failed to calculate salary' });
  }
};
