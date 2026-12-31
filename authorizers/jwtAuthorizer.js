const { decodeAndVerifyIdToken } = require("../utils");

const routeRoleAccess = {
  '/register': ['admin', 'doctors', 'staff'],
  '/drugs': ['admin', 'pharmacist'],
  '/labtests': ['admin', 'labtech'],
  '/listPatients': ['admin', 'doctors', 'staff'],
  '/getPatientDetails': ['admin', 'doctors', 'staff'],
  '/updatePatient': ['admin', 'doctors', 'staff'],
  '/labtests-patients-list': ['admin', 'doctors', 'technician', 'staff'],
  '/patient-labtests': ['admin', 'doctors', 'staff'],
  '/labtest-results': ['admin', 'doctors', 'technician', 'staff'],
  '/labtest-consumption': ['admin', 'doctors', 'technician', 'labtech', 'staff'],
  '/patient-confirmLabtests': ['admin', 'doctors', 'staff'],
  '/update-patient-labtests': ['admin', 'doctors', 'staff'],
  '/prescriptions': ['admin', 'doctors'],
  '/prescriptions/{prescriptionId}': ['admin', 'doctors'],
  '/deleteReviewObservation': ['admin', 'doctors'],
  '/dashboard': ['admin', 'doctors'],
  '/users': ['admin'],
  '/users/{userId}': ['admin'],
  '/attendance': ['admin'],
  '/salary': ['admin'],
  // Leaves: all authenticated roles can apply/list/withdraw own; admin can manage all
  '/leaves': ['admin','doctors','staff','pharmacist','labtech','technician','patient'],
  '/leaves/mark': ['admin'],
  '/leaves/{leaveId}/withdraw': ['admin','doctors','staff','pharmacist','labtech','technician','patient'],
  '/leaves/{leaveId}/approve': ['admin'],
  '/leaves/{leaveId}/reject': ['admin'],
  // Temporary staff (no Cognito) - admin only
  '/staff': ['admin'],
  '/staff/{staffId}': ['admin'],
  // Payroll - admin only
  '/payroll': ['admin'],
  '/payroll/increment': ['admin'],
  '/payroll/increments': ['admin'],
  '/payroll/incentive': ['admin'],
  '/payroll/incentives': ['admin'],
  '/payroll/incentive/{incentiveId}': ['admin'],
  '/payroll/release': ['admin'],
  '/payroll/payments': ['admin'],
  '/payroll/payment/{paymentId}': ['admin'],
  // Expenses / bills / salary dues
  '/expenses': ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician'],
  '/expenses/salary-generate': ['admin'],
  '/expenses/partners': ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician'],
  '/expenses/partners/summary': ['admin'],
  '/expenses/partners/{partnerId}': ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician'],
  '/expenses/{expenseId}': ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician'],
  '/expenses/{expenseId}/settle': ['admin', 'doctors', 'staff', 'pharmacist', 'labtech', 'technician'],
  // Laboratory supplies & reagent bottle tracking
  '/lab-supplies': ['admin', 'doctors', 'technician', 'labtech', 'staff'],
  '/lab-supplies/{supplyId}': ['admin', 'doctors', 'technician', 'labtech', 'staff'],
  '/lab-supplies/{supplyId}/stocks': ['admin', 'doctors'],
  '/lab-supplies/{supplyId}/stocks/{stockId}': ['admin', 'doctors'],
  '/lab-supplies/{supplyId}/open': ['admin', 'doctors', 'technician', 'labtech', 'staff'],
  '/lab-supplies/{supplyId}/finish': ['admin', 'doctors', 'technician', 'labtech', 'staff'],
  '/lab-supplies/{supplyId}/usage': ['admin', 'doctors', 'technician', 'labtech', 'staff'],
  // Add more paths and their allowed roles here
};

module.exports.handler = async (event) => {
  const authHeader = event.headers?.authorization || event.headers?.Authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return {
      principalId: 'Unauthorized',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Action: 'execute-api:Invoke',
            Effect: 'Deny',
            Resource: event.routeArn,
          },
        ],
      },
    };
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = await decodeAndVerifyIdToken(token);
    const userRole = decoded['cognito:groups']?.[0]?.toLowerCase(); // e.g., 'doctors'

    const requestPath = event.rawPath || event.path || ''; // /prescriptions/f0913ee6...

    // --- Enhanced path matching ---
    // 1. Exact match first
    let matchedRoles = routeRoleAccess[requestPath];

    // 2. Try dynamic path match if no exact match
    if (!matchedRoles) {
      const matchedKey = Object.keys(routeRoleAccess).find((pattern) => {
        // convert /prescriptions/{prescriptionId} -> ^/prescriptions/[^/]+$
        const regex = new RegExp('^' + pattern.replace(/\{[^/]+\}/g, '[^/]+') + '$');
        return regex.test(requestPath);
      });
      matchedRoles = matchedKey ? routeRoleAccess[matchedKey] : [];
    }

    const effect = matchedRoles.includes(userRole) ? 'Allow' : 'Deny';

    return {
      principalId: decoded.sub || 'user',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Action: 'execute-api:Invoke',
            Effect: effect,
            Resource: event.routeArn,
          },
        ],
      },
      context: {
        role: userRole || '',
        username: decoded['cognito:username'] || decoded.email || decoded.sub || '',
        userId: decoded.sub || '',
        name: decoded.name || decoded['cognito:username'] || '',
        email: decoded.email || '',
      },
    };
  } catch (err) {
    console.error('Auth error:', err);
    return {
      principalId: 'Unauthorized',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Action: 'execute-api:Invoke',
            Effect: 'Deny',
            Resource: event.routeArn,
          },
        ],
      },
    };
  }
};
