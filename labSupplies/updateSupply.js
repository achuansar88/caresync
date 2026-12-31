const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { formatDate } = require('../utils');
const {
  SUPPLY_CATEGORIES,
  TRACKING_MODES,
  USAGE_SCOPES,
  DEFAULT_UNITS,
  getTables,
  normalizeTests,
} = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    if (!supplyId) {
      return error({ message: 'supplyId is required' }, 400);
    }

    const body = JSON.parse(event.body || '{}');
    const { supplies } = getTables();

    const existingRes = await dynamodb.get({
      TableName: supplies,
      Key: { supplyId },
    }).promise();
    const existing = existingRes?.Item;
    if (!existing) {
      return error({ message: 'Lab supply not found' }, 404);
    }

    if (body.isDelete === true) {
      if (existing.currentOpenUsageId) {
        return error({ message: 'Finish the currently open bottle before deleting this supply' }, 400);
      }
      const deleted = await dynamodb.update({
        TableName: supplies,
        Key: { supplyId },
        UpdateExpression: 'SET isDelete = :del, lastUpdatedDateTime = :now',
        ExpressionAttributeValues: {
          ':del': true,
          ':now': formatDate(new Date().toISOString()),
        },
        ReturnValues: 'ALL_NEW',
      }).promise();
      return success(deleted.Attributes);
    }

    const supplyName = body.supplyName !== undefined
      ? String(body.supplyName).trim().toUpperCase()
      : existing.supplyName;
    const category = body.category !== undefined
      ? String(body.category).trim().toLowerCase()
      : existing.category;
    const trackingMode = body.trackingMode !== undefined
      ? String(body.trackingMode).trim().toLowerCase()
      : existing.trackingMode;
    const usageScope = body.usageScope !== undefined
      ? String(body.usageScope).trim().toLowerCase()
      : existing.usageScope;
    const color = body.color !== undefined ? String(body.color).trim() : (existing.color || '');
    const unit = body.unit !== undefined
      ? String(body.unit).trim().toLowerCase()
      : (existing.unit || DEFAULT_UNITS[category] || 'piece');
    const description = body.description !== undefined
      ? String(body.description).trim()
      : (existing.description || '');
    const minStockCount = body.minStockCount !== undefined
      ? Math.max(0, Math.floor(Number(body.minStockCount) || 0))
      : Number(existing.minStockCount || 0);

    if (!supplyName) {
      return error({ message: 'Supply name is required' }, 400);
    }
    if (!SUPPLY_CATEGORIES.includes(category)) {
      return error({ message: `Invalid category. Allowed: ${SUPPLY_CATEGORIES.join(', ')}` }, 400);
    }
    if (!TRACKING_MODES.includes(trackingMode)) {
      return error({ message: `Invalid tracking mode. Allowed: ${TRACKING_MODES.join(', ')}` }, 400);
    }
    if (!USAGE_SCOPES.includes(usageScope)) {
      return error({ message: `Invalid usage scope. Allowed: ${USAGE_SCOPES.join(', ')}` }, 400);
    }
    if (existing.currentOpenUsageId && trackingMode !== existing.trackingMode) {
      return error({ message: 'Cannot change tracking mode while a bottle is currently open' }, 400);
    }

    const labTests = normalizeTests(
      usageScope,
      body.labTests !== undefined ? body.labTests : existing.labTests
    );
    if (usageScope === 'test_specific' && labTests.length === 0) {
      return error({ message: 'Select at least one lab test for test-specific supplies' }, 400);
    }

    const updated = await dynamodb.update({
      TableName: supplies,
      Key: { supplyId },
      UpdateExpression: `SET supplyName = :name, category = :category, color = :color, #unit = :unit,
        trackingMode = :trackingMode, usageScope = :usageScope, labTests = :labTests,
        minStockCount = :minStockCount, description = :description, lastUpdatedDateTime = :now`,
      ExpressionAttributeNames: {
        '#unit': 'unit',
      },
      ExpressionAttributeValues: {
        ':name': supplyName,
        ':category': category,
        ':color': color,
        ':unit': unit,
        ':trackingMode': trackingMode,
        ':usageScope': usageScope,
        ':labTests': labTests,
        ':minStockCount': minStockCount,
        ':description': description,
        ':now': formatDate(new Date().toISOString()),
      },
      ReturnValues: 'ALL_NEW',
    }).promise();

    return success(updated.Attributes);
  } catch (err) {
    console.error('Error updating lab supply:', err);
    return error(err, err.statusCode || 500);
  }
};
