const { success, error } = require('../utils/responses');
const { getTables, scanAll } = require('./supplyHelper');
const { dynamodb } = require('../utils/db');

module.exports.handler = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const search = String(qs.search || '').trim().toLowerCase();
    const category = String(qs.category || '').trim().toLowerCase();
    const usageScope = String(qs.usageScope || '').trim().toLowerCase();
    const trackingMode = String(qs.trackingMode || '').trim().toLowerCase();
    const testName = String(qs.testName || '').trim().toUpperCase();
    const labTestsId = String(qs.labTestsId || '').trim();
    const lowStockOnly = qs.lowStockOnly === 'true';
    const openOnly = qs.openOnly === 'true';
    const includeCommon = qs.includeCommon === 'true';

    const { supplies, usage } = getTables();
    const allItems = await scanAll({
      TableName: supplies,
      FilterExpression: 'isDelete = :isDelete',
      ExpressionAttributeValues: { ':isDelete': false },
    });

    // Fetch active open bottle details in parallel for quick status badges
    const openIds = allItems
      .filter((s) => s.currentOpenUsageId)
      .map((s) => s.currentOpenUsageId);

    const openBottleMap = {};
    await Promise.all(
      openIds.map(async (usageId) => {
        try {
          const res = await dynamodb.get({
            TableName: usage,
            Key: { usageId },
          }).promise();
          if (res?.Item && res.Item.status === 'open') {
            openBottleMap[usageId] = {
              usageId: res.Item.usageId,
              stockId: res.Item.stockId,
              batchNumber: res.Item.batchNumber || '',
              tradeName: res.Item.tradeName || '',
              expiryDate: res.Item.expiryDate || '',
              openedAt: res.Item.openedAt,
              openedBy: res.Item.openedBy || '',
              testsCount: Number(res.Item.testsCount || 0),
              ratePerUnit: Number(res.Item.ratePerUnit || 0),
            };
          }
        } catch (err) {
          console.error(`Error loading open bottle ${usageId}:`, err);
        }
      })
    );

    const enrichedAll = allItems.map((item) => ({
      ...item,
      isLowStock: Number(item.balanceQuantity || 0) <= Number(item.minStockCount || 0),
      openBottle: item.currentOpenUsageId ? openBottleMap[item.currentOpenUsageId] || null : null,
    }));

    // Compute global summary before applying view filters
    const summary = {
      totalSupplies: enrichedAll.length,
      openBottles: enrichedAll.filter((i) => i.openBottle).length,
      lowStockCount: enrichedAll.filter((i) => i.isLowStock).length,
      reagentsCount: enrichedAll.filter((i) => i.category === 'reagent').length,
      totalTestsTracked: enrichedAll.reduce((sum, i) => sum + Number(i.totalTestsConducted || 0), 0),
    };

    let filtered = enrichedAll;

    if (search) {
      filtered = filtered.filter((item) => {
        const nameMatch = String(item.supplyName || '').toLowerCase().includes(search);
        const colorMatch = String(item.color || '').toLowerCase().includes(search);
        const categoryMatch = String(item.category || '').toLowerCase().includes(search);
        const testMatch = (item.labTests || []).some((t) =>
          String(t.testName || '').toLowerCase().includes(search)
        );
        return nameMatch || colorMatch || categoryMatch || testMatch;
      });
    }

    if (category) {
      filtered = filtered.filter((item) => item.category === category);
    }

    if (usageScope) {
      filtered = filtered.filter((item) => item.usageScope === usageScope);
    }

    if (trackingMode) {
      filtered = filtered.filter((item) => item.trackingMode === trackingMode);
    }

    if (testName || labTestsId) {
      const requestedTests = testName
        ? testName.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
        : [];
      const requestedIds = labTestsId
        ? labTestsId.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

      filtered = filtered.filter((item) => {
        if (includeCommon && item.usageScope === 'common') return true;
        if (item.usageScope !== 'test_specific') return false;
        return (item.labTests || []).some(
          (t) =>
            requestedIds.includes(t.labTestsId) ||
            requestedTests.includes(String(t.testName || '').toUpperCase())
        );
      });
    }

    if (lowStockOnly) {
      filtered = filtered.filter((item) => item.isLowStock);
    }

    if (openOnly) {
      filtered = filtered.filter((item) => !!item.openBottle);
    }

    filtered.sort((a, b) => String(a.supplyName || '').localeCompare(String(b.supplyName || '')));

    return success({
      items: filtered,
      summary,
    });
  } catch (err) {
    console.error('Error listing lab supplies:', err);
    return error(err, err.statusCode || 500);
  }
};
