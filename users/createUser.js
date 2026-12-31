const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const { sendResponse, formatDate } = require('../utils');

const cognito = new AWS.CognitoIdentityServiceProvider({ region: process.env.aws_region });
const dynamoDb = new AWS.DynamoDB.DocumentClient();

const USER_POOL_ID = process.env.userpool_id;
const USERS_TABLE = process.env.USERS_TABLE;

const ALLOWED_ROLES = ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician', 'patient'];

module.exports.handler = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { username, password, name, email, phone, role, baseSalary = 0, salaryType = 'monthly' } = body || {};

    if (!username || !password || !name || !role) {
      return sendResponse(400, { message: 'username, password, name and role are required' });
    }
    if (!ALLOWED_ROLES.includes(role)) {
      return sendResponse(400, { message: `Invalid role. Allowed: ${ALLOWED_ROLES.join(', ')}` });
    }
    if (String(password).length < 8) {
      return sendResponse(400, { message: 'Password must be at least 8 characters' });
    }

    const userAttributes = [
      { Name: 'name', Value: String(name) },
    ];
    if (email) userAttributes.push({ Name: 'email', Value: String(email) }, { Name: 'email_verified', Value: 'true' });
    if (phone) userAttributes.push({ Name: 'phone_number', Value: String(phone).startsWith('+') ? String(phone) : `+91${phone}` });

    // Create user in Cognito (suppress email)
    let cognitoUser;
    try {
      cognitoUser = await cognito.adminCreateUser({
        UserPoolId: USER_POOL_ID,
        Username: username,
        TemporaryPassword: password,
        MessageAction: 'SUPPRESS',
        UserAttributes: userAttributes,
      }).promise();
    } catch (err) {
      if (err.code === 'UsernameExistsException') {
        return sendResponse(400, { message: 'A user with this username already exists in Cognito' });
      }
      throw err;
    }

    // Set permanent password so admin can share it
    await cognito.adminSetUserPassword({
      UserPoolId: USER_POOL_ID,
      Username: username,
      Password: password,
      Permanent: true,
    }).promise();

    // Add to role group (group must exist in Cognito)
    try {
      await cognito.adminAddUserToGroup({
        UserPoolId: USER_POOL_ID,
        Username: username,
        GroupName: role,
      }).promise();
    } catch (err) {
      // If group doesn't exist, still create profile but report warning
      console.error('Group assign failed:', err.message);
    }

    const now = formatDate(new Date().toISOString());
    const subAttr = (cognitoUser.User?.Attributes || []).find(a => a.Name === 'sub');
    const userId = subAttr?.Value || uuidv4();
    const createdBy = event?.requestContext?.authorizer?.lambda?.username || event?.requestContext?.authorizer?.username || 'admin';

    const item = {
      userId,
      username,
      name,
      email: email || '',
      phone: phone || '',
      role,
      baseSalary: Number(baseSalary) || 0,
      salaryType: salaryType || 'monthly', // monthly
      status: 'ENABLED',
      createdBy,
      createdDateTime: now,
      lastUpdatedDateTime: now,
    };

    await dynamoDb.put({
      TableName: USERS_TABLE,
      Item: item,
      ConditionExpression: 'attribute_not_exists(userId)',
    }).promise();

    return sendResponse(201, { message: 'User created successfully', data: item });
  } catch (err) {
    console.error('createUser error:', err);
    return sendResponse(500, { message: err.message || 'Failed to create user' });
  }
};
