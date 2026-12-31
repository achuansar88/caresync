const AWS = require('aws-sdk');
const { sendResponse } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const USERS_TABLE = process.env.USERS_TABLE;

module.exports.handler = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const role = qs.role;
    const status = qs.status;
    const search = (qs.search || '').toLowerCase().trim();

    let items = [];
    if (role) {
      const res = await dynamoDb.query({
        TableName: USERS_TABLE,
        IndexName: 'role-index',
        KeyConditionExpression: '#role = :role',
        ExpressionAttributeNames: { '#role': 'role' },
        ExpressionAttributeValues: { ':role': role },
      }).promise();
      items = res.Items || [];
    } else {
      const res = await dynamoDb.scan({ TableName: USERS_TABLE }).promise();
      items = res.Items || [];
    }

    if (status) items = items.filter(u => u.status === status);
    if (search) {
      items = items.filter(u =>
        (u.name || '').toLowerCase().includes(search) ||
        (u.username || '').toLowerCase().includes(search) ||
        (u.email || '').toLowerCase().includes(search) ||
        (u.phone || '').toLowerCase().includes(search)
      );
    }

    items.sort((a, b) => (b.createdDateTime || '').localeCompare(a.createdDateTime || ''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listUsers error:', err);
    return sendResponse(500, { message: err.message || 'Failed to list users' });
  }
};
