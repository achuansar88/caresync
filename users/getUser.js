const AWS = require('aws-sdk');
const { sendResponse } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const USERS_TABLE = process.env.USERS_TABLE;

module.exports.handler = async (event) => {
  try {
    const userId = event.pathParameters?.userId;
    if (!userId) return sendResponse(400, { message: 'userId is required' });

    const res = await dynamoDb.get({ TableName: USERS_TABLE, Key: { userId } }).promise();
    if (!res.Item) return sendResponse(404, { message: 'User not found' });
    return sendResponse(200, { data: res.Item });
  } catch (err) {
    console.error('getUser error:', err);
    return sendResponse(500, { message: err.message || 'Failed to get user' });
  }
};
