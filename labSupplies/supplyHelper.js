const { dynamodb, putItem } = require('../utils/db');
const { formatDate } = require('../utils');
const { generateId } = require('../utils/validations');

const SUPPLY_CATEGORIES = [
  'reagent',
  'syringe',
  'pipette',
  'sample_bottle',
  'blood_tube',
  'consumable',
  'other',
];

const TRACKING_MODES = ['bottle', 'manual'];
const USAGE_SCOPES = ['common', 'test_specific'];

const DEFAULT_UNITS = {
  reagent: 'bottle',
  syringe: 'piece',
  pipette: 'piece',
  sample_bottle: 'bottle',
  blood_tube: 'tube',
  consumable: 'piece',
  other: 'piece',
};

const getTables = () => ({
  supplies: process.env.LAB_SUPPLIES_TABLE || `${process.env.stage || 'dev'}LabSuppliesTable`,
  stocks: process.env.LAB_SUPPLY_STOCKS_TABLE || `${process.env.stage || 'dev'}LabSupplyStocksTable`,
  usage: process.env.LAB_SUPPLY_USAGE_TABLE || `${process.env.stage || 'dev'}LabSupplyUsageTable`,
  vendors: process.env.VENDOR_TABLE || `${process.env.stage || 'dev'}VendorTable`,
});

const getActor = (event) => {
  const lambdaCtx = event?.requestContext?.authorizer?.lambda || {};
  return lambdaCtx.username || lambdaCtx.role || 'staff';
};

const canManageStock = (event) => {
  const auth = event?.requestContext?.authorizer || {};
  const role = String(auth.lambda?.role || auth.role || '').toLowerCase();
  if (!role) return true; // Allow direct/non-authorizer invocations; HTTP API authorizer enforces roles.
  return role === 'admin' || role === 'doctors';
};

const normalizeTests = (usageScope, labTests) => {
  if (usageScope !== 'test_specific' || !Array.isArray(labTests)) {
    return [];
  }
  const seen = new Set();
  const normalized = [];
  for (const t of labTests) {
    const labTestsId = String(t?.labTestsId || '').trim();
    const testName = String(t?.testName || '').trim().toUpperCase();
    if (!testName && !labTestsId) continue;
    const key = labTestsId || testName;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ labTestsId, testName });
  }
  return normalized;
};

const scanAll = async (params) => {
  const items = [];
  let lastKey;
  do {
    const pageParams = { ...params };
    if (lastKey) pageParams.ExclusiveStartKey = lastKey;
    const result = await dynamodb.scan(pageParams).promise();
    if (Array.isArray(result.Items)) items.push(...result.Items);
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);
  return items;
};

const queryBySupplyId = async (tableName, supplyId, scanIndexForward = true) => {
  const items = [];
  let lastKey;
  do {
    const params = {
      TableName: tableName,
      IndexName: 'supplyId-index',
      KeyConditionExpression: 'supplyId = :supplyId',
      ExpressionAttributeValues: { ':supplyId': supplyId },
      ScanIndexForward: scanIndexForward,
    };
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await dynamodb.query(params).promise();
    if (Array.isArray(result.Items)) items.push(...result.Items);
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);
  return items;
};

const findActiveOpenBottle = async (supplyId) => {
  const { usage } = getTables();
  const records = await queryBySupplyId(usage, supplyId, false);
  return records.find((r) => r.recordType === 'bottle' && r.status === 'open') || null;
};

const getActiveOpenBottle = async (supply) => {
  const { usage } = getTables();
  if (supply?.currentOpenUsageId) {
    const res = await dynamodb.get({
      TableName: usage,
      Key: { usageId: supply.currentOpenUsageId },
    }).promise();
    if (res?.Item && res.Item.status === 'open' && res.Item.supplyId === supply.supplyId) {
      return res.Item;
    }
  }
  return findActiveOpenBottle(supply?.supplyId);
};

const findOpenBottleForSupply = async (supply, usageId) => {
  const { usage } = getTables();
  const targetId = usageId || supply.currentOpenUsageId;
  if (targetId) {
    const res = await dynamodb.get({
      TableName: usage,
      Key: { usageId: targetId },
    }).promise();
    if (res?.Item && res.Item.supplyId === supply.supplyId && res.Item.status === 'open') {
      return res.Item;
    }
    if (usageId) return null; // Explicitly requested usage is invalid/finished.
  }
  return findActiveOpenBottle(supply.supplyId);
};

/**
 * Deducts `quantity` from a specific stock batch (if stockId supplied) or
 * from available batches ordered by earliest expiryDate (FIFO).
 * Uses conditional updates to avoid negative balances under concurrent use.
 */
const deductStock = async ({ supplyId, quantity, stockId }) => {
  const { supplies, stocks } = getTables();
  const qty = Math.floor(Number(quantity) || 0);
  if (qty <= 0) {
    const err = new Error('Quantity must be greater than 0');
    err.statusCode = 400;
    throw err;
  }

  let deducted = [];
  const now = formatDate(new Date().toISOString());

  if (stockId) {
    const stockRes = await dynamodb.get({
      TableName: stocks,
      Key: { stockId },
    }).promise();
    const batch = stockRes?.Item;
    if (!batch || batch.supplyId !== supplyId) {
      const err = new Error('Selected stock batch not found for this supply');
      err.statusCode = 404;
      throw err;
    }
    if (Number(batch.balanceQuantity || 0) < qty) {
      const err = new Error(`Insufficient stock in selected batch (${batch.balanceQuantity || 0} remaining)`);
      err.statusCode = 400;
      throw err;
    }

    await dynamodb.update({
      TableName: stocks,
      Key: { stockId },
      UpdateExpression: 'SET balanceQuantity = balanceQuantity - :q, lastUpdatedDate = :now',
      ConditionExpression: 'balanceQuantity >= :q',
      ExpressionAttributeValues: { ':q': qty, ':now': now },
    }).promise();

    deducted.push({
      stockId: batch.stockId,
      tradeName: batch.tradeName || '',
      batchNumber: batch.batchNumber || '',
      expiryDate: batch.expiryDate || '',
      ratePerUnit: Number(batch.ratePerUnit || 0),
      quantityUsed: qty,
    });
  } else {
    const allBatches = await queryBySupplyId(stocks, supplyId, true);
    const available = allBatches
      .filter((b) => Number(b.balanceQuantity || 0) > 0)
      .sort((a, b) => String(a.expiryDate || '9999-12-31').localeCompare(String(b.expiryDate || '9999-12-31')));

    const totalAvailable = available.reduce((sum, b) => sum + Number(b.balanceQuantity || 0), 0);
    if (totalAvailable < qty) {
      const err = new Error(`Insufficient stock (${totalAvailable} remaining, ${qty} requested)`);
      err.statusCode = 400;
      throw err;
    }

    let remaining = qty;
    for (const batch of available) {
      if (remaining <= 0) break;
      const take = Math.min(Number(batch.balanceQuantity || 0), remaining);
      await dynamodb.update({
        TableName: stocks,
        Key: { stockId: batch.stockId },
        UpdateExpression: 'SET balanceQuantity = balanceQuantity - :q, lastUpdatedDate = :now',
        ConditionExpression: 'balanceQuantity >= :q',
        ExpressionAttributeValues: { ':q': take, ':now': now },
      }).promise();

      deducted.push({
        stockId: batch.stockId,
        tradeName: batch.tradeName || '',
        batchNumber: batch.batchNumber || '',
        expiryDate: batch.expiryDate || '',
        ratePerUnit: Number(batch.ratePerUnit || 0),
        quantityUsed: take,
      });
      remaining -= take;
    }
  }

  // Update aggregate balance on the supply item
  await dynamodb.update({
    TableName: supplies,
    Key: { supplyId },
    UpdateExpression: 'SET balanceQuantity = balanceQuantity - :q, lastUpdatedDateTime = :now',
    ConditionExpression: 'balanceQuantity >= :q',
    ExpressionAttributeValues: { ':q': qty, ':now': now },
  }).promise().catch(async () => {
    // Recompute aggregate from batches if condition failed due to historical drift
    const refreshed = await queryBySupplyId(stocks, supplyId, true);
    const exactBalance = refreshed.reduce((sum, b) => sum + Math.max(0, Number(b.balanceQuantity || 0)), 0);
    await dynamodb.update({
      TableName: supplies,
      Key: { supplyId },
      UpdateExpression: 'SET balanceQuantity = :bal, lastUpdatedDateTime = :now',
      ExpressionAttributeValues: { ':bal': exactBalance, ':now': now },
    }).promise();
  });

  return deducted;
};

/**
 * Counts explicit test runs (including repeats for reconfirmation) against the
 * currently open reagent bottle. Called only when the technician confirms the
 * consumption popup for a test/patient order; idempotency is enforced by the
 * consumption record stored on the lab result.
 */
const applyReagentTestRuns = async ({
  supply,
  openBottle,
  testsCount,
  testName,
  labTestsId,
  patientLabTestsId,
  actor = 'system',
  now = formatDate(new Date().toISOString()),
  notes = '',
}) => {
  const { supplies, usage } = getTables();
  const runs = Math.floor(Number(testsCount) || 0);
  if (runs <= 0) {
    const err = new Error('Reagent test runs must be greater than 0');
    err.statusCode = 400;
    throw err;
  }
  if (!openBottle || openBottle.status !== 'open') {
    const err = new Error('No open bottle found. Open a bottle in Lab Supplies first.');
    err.statusCode = 400;
    throw err;
  }

  const refs = Array.isArray(openBottle.testRefs) ? openBottle.testRefs : [];
  const newRefs = [];
  for (let i = 0; i < runs; i += 1) {
    newRefs.push({
      refKey: `${patientLabTestsId || generateId()}::${String(testName || labTestsId || '').toUpperCase()}::${Date.now()}::${i}`,
      patientLabTestsId: patientLabTestsId || null,
      labTestsId: labTestsId || null,
      testName: String(testName || '').trim().toUpperCase() || null,
      runNumber: i + 1,
      dateTime: now,
      recordedBy: actor,
      autoTracked: false,
      notes: String(notes || '').trim(),
    });
  }

  const updated = await dynamodb.update({
    TableName: usage,
    Key: { usageId: openBottle.usageId },
    UpdateExpression: 'SET testsCount = if_not_exists(testsCount, :zero) + :inc, testRefs = :refs, lastUpdatedDateTime = :now',
    ConditionExpression: '#status = :open',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: {
      ':zero': 0,
      ':inc': runs,
      ':refs': [...refs, ...newRefs],
      ':open': 'open',
      ':now': now,
    },
    ReturnValues: 'ALL_NEW',
  }).promise();

  await dynamodb.update({
    TableName: supplies,
    Key: { supplyId: supply.supplyId },
    UpdateExpression: 'SET totalTestsConducted = if_not_exists(totalTestsConducted, :zero) + :inc, lastUpdatedDateTime = :now',
    ExpressionAttributeValues: {
      ':zero': 0,
      ':inc': runs,
      ':now': now,
    },
  }).promise();

  return {
    supplyId: supply.supplyId,
    supplyName: supply.supplyName,
    usageId: openBottle.usageId,
    bottleNumber: openBottle.bottleNumber || null,
    batchNumber: openBottle.batchNumber || '',
    testsCount: Number(updated.Attributes?.testsCount || 0),
    testsAdded: runs,
  };
};

/**
 * Deducts manual lab supplies (syringes, sample bottles, pipettes, tubes, etc.)
 * and writes a usage record linked to the patient's test order.
 */
const recordManualSupplyUsage = async ({
  supplyId,
  quantity,
  stockId,
  labTestsId,
  testName,
  patientLabTestsId,
  actor = 'system',
  now = formatDate(new Date().toISOString()),
  notes = '',
}) => {
  const { usage } = getTables();
  const deducted = await deductStock({ supplyId, quantity, stockId });
  const qty = Math.floor(Number(quantity) || 0);
  const totalCost = deducted.reduce(
    (sum, d) => sum + Number(d.ratePerUnit || 0) * Number(d.quantityUsed || 0),
    0
  );

  const usageItem = {
    usageId: generateId(),
    supplyId,
    recordType: 'manual',
    status: 'used',
    quantity: qty,
    totalCost: Number(totalCost.toFixed(2)),
    batchesUsed: deducted,
    labTestsId: labTestsId || null,
    testName: testName || null,
    patientLabTestsId: patientLabTestsId || null,
    openedAt: now, // keeps GSI sort key populated for consistent ordering
    usedAt: now,
    usedBy: actor,
    notes: String(notes || '').trim(),
    lastUpdatedDateTime: now,
  };

  await putItem(usage, usageItem);
  return usageItem;
};

const computeSupplyAnalytics = (supply, usageRecords = []) => {
  const bottleRecords = usageRecords.filter((r) => r.recordType === 'bottle');
  const finishedBottles = bottleRecords.filter((r) => r.status === 'finished');
  const openBottle = bottleRecords.find((r) => r.status === 'open') || null;
  const manualRecords = usageRecords.filter((r) => r.recordType === 'manual');

  const finishedTestsSum = finishedBottles.reduce((sum, r) => sum + Number(r.testsCount || 0), 0);
  const finishedCostSum = finishedBottles.reduce((sum, r) => sum + Number(r.ratePerUnit || 0), 0);
  const totalTestsTracked = bottleRecords.reduce((sum, r) => sum + Number(r.testsCount || 0), 0);
  const totalManualUsed = manualRecords.reduce((sum, r) => sum + Number(r.quantity || 0), 0);

  const avgTestsPerBottle = finishedBottles.length > 0
    ? Number((finishedTestsSum / finishedBottles.length).toFixed(1))
    : 0;

  const estimatedCostPerTest = finishedTestsSum > 0 && finishedCostSum > 0
    ? Number((finishedCostSum / finishedTestsSum).toFixed(2))
    : openBottle && Number(openBottle.testsCount || 0) > 0 && Number(openBottle.ratePerUnit || 0) > 0
      ? Number((Number(openBottle.ratePerUnit) / Number(openBottle.testsCount)).toFixed(2))
      : 0;

  return {
    openBottle,
    totalBottlesOpened: bottleRecords.length,
    finishedBottlesCount: finishedBottles.length,
    totalTestsTracked,
    avgTestsPerBottle,
    estimatedCostPerTest,
    totalManualUsed,
    isLowStock: Number(supply.balanceQuantity || 0) <= Number(supply.minStockCount || 0),
  };
};

module.exports = {
  SUPPLY_CATEGORIES,
  TRACKING_MODES,
  USAGE_SCOPES,
  DEFAULT_UNITS,
  getTables,
  getActor,
  canManageStock,
  normalizeTests,
  scanAll,
  queryBySupplyId,
  findActiveOpenBottle,
  getActiveOpenBottle,
  findOpenBottleForSupply,
  deductStock,
  applyReagentTestRuns,
  recordManualSupplyUsage,
  computeSupplyAnalytics,
};
