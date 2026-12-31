const { putItem } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { generateId } = require('../utils/validations');
const { formatDate } = require('../utils');
const {
  SUPPLY_CATEGORIES,
  TRACKING_MODES,
  USAGE_SCOPES,
  DEFAULT_UNITS,
  getTables,
  normalizeTests,
  scanAll,
} = require('./supplyHelper');

module.exports.handler = async (event) => {
  try {
    const body = JSON.parse(event.body || '{}');
    const supplyName = String(body.supplyName || '').trim().toUpperCase();
    const category = String(body.category || '').trim().toLowerCase();
    const trackingMode = String(
      body.trackingMode || (category === 'reagent' ? 'bottle' : 'manual')
    ).trim().toLowerCase();
    const usageScope = String(
      body.usageScope || (Array.isArray(body.labTests) && body.labTests.length > 0 ? 'test_specific' : 'common')
    ).trim().toLowerCase();
    const color = String(body.color || '').trim();
    const unit = String(body.unit || DEFAULT_UNITS[category] || 'piece').trim().toLowerCase();
    const description = String(body.description || '').trim();
    const minStockCount = Math.max(0, Math.floor(Number(body.minStockCount) || 0));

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

    const labTests = normalizeTests(usageScope, body.labTests);
    if (usageScope === 'test_specific' && labTests.length === 0) {
      return error({ message: 'Select at least one lab test for test-specific supplies' }, 400);
    }

    const { supplies } = getTables();
    const existing = await scanAll({
      TableName: supplies,
      FilterExpression: 'supplyName = :name AND isDelete = :isDelete',
      ExpressionAttributeValues: {
        ':name': supplyName,
        ':isDelete': false,
      },
    });

    const duplicate = existing.find(
      (item) =>
        item.category === category &&
        String(item.color || '').toLowerCase() === color.toLowerCase()
    );
    if (duplicate) {
      return error({ message: 'A supply with the same name, category, and color already exists' }, 409);
    }

    const now = formatDate(new Date().toISOString());
    const item = {
      supplyId: generateId(),
      supplyName,
      category,
      color,
      unit,
      trackingMode,
      usageScope,
      labTests,
      minStockCount,
      balanceQuantity: 0,
      openUnitCount: 0,
      currentOpenUsageId: null,
      totalBottlesOpened: 0,
      totalTestsConducted: 0,
      description,
      createdDateTime: now,
      lastUpdatedDateTime: now,
      isDelete: false,
    };

    await putItem(supplies, item);
    return success(item, 201);
  } catch (err) {
    console.error('Error creating lab supply:', err);
    return error(err, err.statusCode || 500);
  }
};
