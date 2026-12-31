const AWS = require('aws-sdk')
const { sendResponse, validateInput, decodeAndVerifyIdToken } = require("../utils");

const { aws_region } = process.env;
const cognito = new AWS.CognitoIdentityServiceProvider({
  region: aws_region,
});

module.exports.handler = async (event) => {
    try {
        // const isValid = validateInput(event.body)
        // if (!isValid)
        //     return sendResponse(400, { message: 'Invalid input' })

        const { username, password } = JSON.parse(event.body)
        const { client_id } = process.env
        const params = {
          AuthFlow: 'USER_PASSWORD_AUTH',
          ClientId: client_id,
          AuthParameters: {
            USERNAME: username,
            PASSWORD: password,
          },
        };
        const response = await cognito.initiateAuth(params).promise();

        if (!response.AuthenticationResult || !response.AuthenticationResult.IdToken) {
            const challenge = response.ChallengeName || 'Authentication challenge';
            return sendResponse(400, { message: `Login requires additional step: ${challenge}` });
        }

        const user = await decodeAndVerifyIdToken(response.AuthenticationResult.IdToken);
        const groups = user['cognito:groups'];
        const role = Array.isArray(groups) && groups.length > 0 ? groups[0] : undefined;
        if (!role) {
            return sendResponse(400, { message: 'User is not assigned to a role group' });
        }

        // Resolve internal userId (UsersTable) for convenience
        let userId = user.sub || '';
        try {
          const db = new AWS.DynamoDB.DocumentClient();
          const byName = await db.query({
            TableName: process.env.USERS_TABLE,
            IndexName: 'username-index',
            KeyConditionExpression: 'username = :u',
            ExpressionAttributeValues: { ':u': username },
          }).promise();
          if (byName.Items && byName.Items[0]) userId = byName.Items[0].userId;
        } catch (e) { console.warn('userId lookup failed', e.message); }

        return sendResponse(200, { message: 'Success', token: response.AuthenticationResult.IdToken, role, name: user.name, userId, username });

    }
    catch (error) {
        const message = error.message ? error.message : 'Internal server error';
        const clientErrorNames = new Set([
            'NotAuthorizedException',
            'UserNotFoundException',
            'UserNotConfirmedException',
            'InvalidParameterException',
            'InvalidPasswordException',
            'PasswordResetRequiredException',
            'UserLambdaValidationException',
        ]);
        const isClientError = clientErrorNames.has(error.name) || error?.$metadata?.httpStatusCode === 400;
        return sendResponse(isClientError ? 400 : 500, { message });
    }
}