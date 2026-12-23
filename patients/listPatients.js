require('dotenv').config();
const AWS = require('aws-sdk');
const { sendResponse } = require('../utils');
// const isOffline = process.env.IS_OFFLINE === 'dev';
const isOffline = true;

// const dynamoDB = new AWS.DynamoDB.DocumentClient({
//   region: isOffline ? 'localhost' : 'ap-south-1',
//   endpoint: isOffline ? 'http://localhost:8000' : undefined,
// });

const dynamoDB = new AWS.DynamoDB.DocumentClient({
  region: process.env.aws_region,
   credentials: {
     accessKeyId: process.env.AWS_ACC,   // Optional if aws-cli is configured
     secretAccessKey: process.env.AWS_SECR
   }
 });

const PATIENTS_TABLE = process.env.PATIENTS_TABLE;
const PATIENTS_LIST_GSI = "patientname-index";

/**
 * List Patients
 */
exports.handler = async (event) => {
  const qs = event.queryStringParameters || {};
  const searchName = String(qs.name || '').trim();
  const searchPhone = String(qs.phone || '').trim();
  const searchPatientId = String(qs.patientId || '').trim();
  const limit = Math.min(Math.max(parseInt(qs.limit, 10) || 30, 1), 100);

  let exclusiveStartKey;
  try {
    exclusiveStartKey = qs.lastEvaluatedKey ? JSON.parse(qs.lastEvaluatedKey) : undefined;
  } catch (error) {
    // Ignore a malformed pagination key rather than failing the whole search.
    exclusiveStartKey = undefined;
  }

  const params = {
    TableName: PATIENTS_TABLE,
    ProjectionExpression: 'patientId, #name, age, gender, createdDateTime, lastVisits, lastVisitedDateTime, phone, nameLower, review, place, advice, observation',
    ExpressionAttributeNames: {
      '#name': 'name',
    },
  };

  const respond = (items, lastEvaluatedKey) => sendResponse(200, {
    items,
    lastEvaluatedKey: lastEvaluatedKey ? JSON.stringify(lastEvaluatedKey) : null,
  });

  const sortByLastVisit = (items) => items.sort((a, b) =>
    new Date(b.lastVisitedDateTime || 0).getTime() - new Date(a.lastVisitedDateTime || 0).getTime());

  try {
    // Exact patient-id lookups are the common case; use the table key directly.
    if (/^\d+$/.test(searchPatientId)) {
      const result = await dynamoDB.query({
        TableName: PATIENTS_TABLE,
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': Number(searchPatientId) },
        ProjectionExpression: params.ProjectionExpression,
        ExpressionAttributeNames: params.ExpressionAttributeNames,
      }).promise();

      if (result.Items && result.Items.length > 0) return respond(result.Items, null);
    }

    // Name/phone/partial-id searches are not indexed. Filter in application
    // code so older records without nameLower (or numeric phone values) still
    // match instead of throwing a DynamoDB expression error.
    if (searchName || searchPhone || searchPatientId) {
      const lowerName = searchName.toLowerCase();
      const matches = [];
      let lastEvaluatedKey = exclusiveStartKey;

      do {
        const page = await dynamoDB.scan({
          ...params,
          ExclusiveStartKey: lastEvaluatedKey,
        }).promise();

        const filtered = (page.Items || []).filter((patient) => {
          if (searchPatientId) return String(patient.patientId ?? '').includes(searchPatientId);
          if (searchPhone) return String(patient.phone ?? '').includes(searchPhone);
          const fullName = `${patient.nameLower || ''} ${patient.name || ''}`.toLowerCase();
          return fullName.includes(lowerName);
        });

        matches.push(...filtered);
        lastEvaluatedKey = page.LastEvaluatedKey;
      } while (lastEvaluatedKey && matches.length < limit);

      sortByLastVisit(matches);
      return respond(matches.slice(0, limit), lastEvaluatedKey);
    }

    // Default listing: sorted by last visit via the patientName GSI.
    const result = await dynamoDB.query({
      ...params,
      Limit: limit,
      IndexName: PATIENTS_LIST_GSI,
      KeyConditionExpression: 'patientName = :pname',
      ExpressionAttributeValues: { ':pname': 'all' },
      ScanIndexForward: false,
      ExclusiveStartKey: exclusiveStartKey,
    }).promise();

    return respond(result.Items || [], result.LastEvaluatedKey);
  } catch (error) {
    return sendResponse(500, { error: error.message });
  }
};

module.exports.getPatientDetails = async (event) => {
  const rawPatientId = event.queryStringParameters?.patientId;
  const patientId = Number(rawPatientId);

  if (!rawPatientId || !Number.isInteger(patientId) || patientId <= 0) {
    return sendResponse(400, { message: 'A valid patientId is required' });
  }

  try {
    const queryParams = {
      TableName: PATIENTS_TABLE,
      KeyConditionExpression: 'patientId = :patientId',
      ExpressionAttributeValues: {
        ':patientId': patientId,
      },
    };

    const result = await dynamoDB.query(queryParams).promise();

    return sendResponse(200, { message: 'Patient details', data: result.Items || [] });
  } catch (error) {
    return sendResponse(500, { error: error.message });
  }
};