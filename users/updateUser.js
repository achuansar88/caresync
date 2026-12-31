const AWS = require('aws-sdk');
const { sendResponse, formatDate } = require('../utils');

const cognito = new AWS.CognitoIdentityServiceProvider({ region: process.env.aws_region });
const dynamoDb = new AWS.DynamoDB.DocumentClient();

const USER_POOL_ID = process.env.userpool_id;
const USERS_TABLE = process.env.USERS_TABLE;
const ALLOWED_ROLES = ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician', 'patient'];

module.exports.handler = async (event) => {
  try {
    const userId = event.pathParameters?.userId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    if (!userId) return sendResponse(400, { message: 'userId is required' });

    const existing = await dynamoDb.get({ TableName: USERS_TABLE, Key: { userId } }).promise();
    if (!existing.Item) return sendResponse(404, { message: 'User not found' });
    const current = existing.Item;

    const updates = {};
    const allowed = ['name', 'email', 'phone', 'baseSalary', 'salaryType', 'status'];
    for (const k of allowed) {
      if (body[k] !== undefined) updates[k] = body[k];
    }

    // Handle role change (move Cognito group)
    let newRole = current.role;
    if (body.role && body.role !== current.role) {
      if (!ALLOWED_ROLES.includes(body.role)) return sendResponse(400, { message: 'Invalid role' });
      newRole = body.role;
      try {
        if (current.role) {
          await cognito.adminRemoveUserFromGroup({ UserPoolId: USER_POOL_ID, Username: current.username, GroupName: current.role }).promise();
        }
      } catch (e) { console.warn('remove group warn:', e.message); }
      try {
        await cognito.adminAddUserToGroup({ UserPoolId: USER_POOL_ID, Username: current.username, GroupName: newRole }).promise();
      } catch (e) { console.warn('add group warn:', e.message); }
      updates.role = newRole;
    }

    // Handle enable/disable via Cognito
    if (body.status && body.status !== current.status) {
      if (body.status === 'DISABLED') {
        await cognito.adminDisableUser({ UserPoolId: USER_POOL_ID, Username: current.username }).promise();
      } else if (body.status === 'ENABLED') {
        await cognito.adminEnableUser({ UserPoolId: USER_POOL_ID, Username: current.username }).promise();
      } else {
        return sendResponse(400, { message: 'status must be ENABLED or DISABLED' });
      }
      updates.status = body.status;
    }

    // Optional password reset by admin
    if (body.password) {
      if (String(body.password).length < 8) return sendResponse(400, { message: 'Password must be at least 8 characters' });
      await cognito.adminSetUserPassword({
        UserPoolId: USER_POOL_ID,
        Username: current.username,
        Password: body.password,
        Permanent: true,
      }).promise();
    }

    updates.lastUpdatedDateTime = formatDate(new Date().toISOString());
    if (updates.baseSalary !== undefined) updates.baseSalary = Number(updates.baseSalary) || 0;

    const names = Object.keys(updates);
    if (names.length === 0) return sendResponse(200, { message: 'No changes', data: current });

    const expNames = {};
    const expValues = {};
    const sets = names.map((k, i) => { expNames[`#k${i}`] = k; expValues[`:v${i}`] = updates[k]; return `#k${i} = :v${i}`; });

    const res = await dynamoDb.update({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: 'SET ' + sets.join(', '),
      ExpressionAttributeNames: expNames,
      ExpressionAttributeValues: expValues,
      ReturnValues: 'ALL_NEW',
    }).promise();

    return sendResponse(200, { message: 'User updated', data: res.Attributes });
  } catch (err) {
    console.error('updateUser error:', err);
    return sendResponse(500, { message: err.message || 'Failed to update user' });
  }
};
