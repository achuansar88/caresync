const { dynamodb } = require('../utils/db');
const { success, error } = require('../utils/responses');
const { formatDate } = require('../utils');
const {
  getTables,
  getActor,
  findOpenBottleForSupply,
  applyReagentTestRuns,
  recordManualSupplyUsage,
} = require('./supplyHelper');

const toInt = (value) => Math.floor(Number(value) || 0);
const normalizeName = (value) => String(value || '').trim().toUpperCase();

const httpError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

/**
 * Records lab supplies used for a patient's lab test order BEFORE results are
 * submitted:
 *   - `commonItems`: syringes, blood collection tubes, sample bottles, pipettes,
 *     etc. used ONCE for the patient/visit across all tests in the order.
 *     Stored on PatientLabTests.commonItemsConsumption so it is never recorded per test.
 *   - `entries[].reagentUsage`: test-specific reagent bottle test runs (including
 *     repeat runs for reconfirmation). Stored on the matching LabTestResults
 *     labResult entry's `consumption`.
 *
 * Idempotent: common items are recorded once per order, and reagents once per
 * (patientLabTestsId, test). Partial result updates never double-count supplies.
 */
module.exports.handler = async (event) => {
  try {
    const body = JSON.parse(event.body || '{}');
    const { patientLabTestsId, commonItems, noCommonItems, commonNotes, entries } = body;
    if (!patientLabTestsId) {
      return error({ message: 'patientLabTestsId is required' }, 400);
    }

    const requestedEntries = Array.isArray(entries) ? entries : [];
    if (!commonItems && !noCommonItems && requestedEntries.length === 0) {
      return error({ message: 'Common items confirmation or at least one test entry is required' }, 400);
    }

    const { supplies: suppliesTable } = getTables();
    const PATIENT_LABTESTS_TABLE = process.env.PATIENT_LABTESTS_TABLE || `${process.env.stage || 'dev'}PatientLabTests`;
    const LABTEST_RESULTS_TABLE = process.env.LABTEST_RESULTS_TABLE || `${process.env.stage || 'dev'}LabTestResults`;

    const [orderRes, resultsRes] = await Promise.all([
      dynamodb.get({ TableName: PATIENT_LABTESTS_TABLE, Key: { patientLabTestsId } }).promise(),
      dynamodb.query({
        TableName: LABTEST_RESULTS_TABLE,
        IndexName: 'patientLabTestsId-index',
        KeyConditionExpression: 'patientLabTestsId = :id',
        ExpressionAttributeValues: { ':id': patientLabTestsId },
      }).promise(),
    ]);

    const order = orderRes?.Item;
    if (!order) {
      return error({ message: 'Patient lab test order not found' }, 404);
    }
    const resultRecord = resultsRes?.Items?.[0];
    if (!resultRecord || !Array.isArray(resultRecord.labResult)) {
      return error({ message: 'Lab result record not found. Confirm the tests first.' }, 400);
    }

    const orderTests = Array.isArray(order.tests) ? order.tests : [];
    const actor = getActor(event);
    const now = formatDate(new Date().toISOString());
    const supplyCache = new Map();

    const loadSupply = async (supplyId) => {
      if (!supplyId || typeof supplyId !== 'string') {
        throw httpError('A valid supplyId is required');
      }
      if (supplyCache.has(supplyId)) return supplyCache.get(supplyId);
      const res = await dynamodb.get({
        TableName: suppliesTable,
        Key: { supplyId },
      }).promise();
      const supply = res?.Item;
      if (!supply || supply.isDelete) {
        throw httpError(`Lab supply not found: ${supplyId}`, 404);
      }
      supplyCache.set(supplyId, supply);
      return supply;
    };

    const validateCommonItem = async (item) => {
      const quantity = toInt(item.quantity);
      if (quantity <= 0 || quantity > 100) {
        throw httpError('Invalid quantity for a common lab item (1-100 allowed)');
      }
      const supply = await loadSupply(item.supplyId);
      if (supply.category === 'reagent' || supply.trackingMode !== 'manual') {
        throw httpError(`Item "${supply.supplyName}" cannot be recorded as a common lab item`);
      }
      if (Number(supply.balanceQuantity || 0) < quantity) {
        throw httpError(`Insufficient stock for "${supply.supplyName}" (${supply.balanceQuantity || 0} left)`);
      }
      return { supply, quantity, stockId: item.stockId || undefined };
    };

    const alreadyRecorded = [];
    let commonItemsRecorded = false;
    let commonPlan = [];
    let commonNotesValue = String(commonNotes || '').trim();

    // Phase 1: validate common items (once per order) and per-test reagents
    if (order.commonItemsConsumption) {
      commonItemsRecorded = true;
      alreadyRecorded.push('COMMON_ITEMS');
    } else {
      const requestedCommon = Array.isArray(commonItems) ? commonItems : [];
      if (requestedCommon.length === 0 && noCommonItems !== true) {
        throw httpError('Confirm "No other items used" or add the common lab items used for this patient');
      }
      for (const item of requestedCommon) {
        commonPlan.push(await validateCommonItem(item));
      }
    }

    const plan = [];
    const plannedTestKeys = new Set();

    for (const entry of requestedEntries) {
      const testName = normalizeName(entry.testName);
      const labTestsId = String(entry.labTestsId || '').trim();
      const orderTest = orderTests.find(
        (t) =>
          (labTestsId && t.labTestsId === labTestsId) ||
          (testName && normalizeName(t.testName) === testName)
      );
      if (!orderTest) {
        throw httpError(`Test not found in this patient's order: ${testName || labTestsId}`);
      }

      const resolvedTestName = normalizeName(orderTest.testName);
      const resolvedLabTestsId = String(orderTest.labTestsId || labTestsId || '').trim();
      const savedResult = resultRecord.labResult.find(
        (t) =>
          (resolvedLabTestsId && t.labTestsId === resolvedLabTestsId) ||
          normalizeName(t.testName) === resolvedTestName
      );
      if (!savedResult) {
        throw httpError(`Lab result not initialized for test: ${resolvedTestName}`, 400);
      }
      if (savedResult.consumption) {
        alreadyRecorded.push(resolvedTestName);
        continue;
      }
      const testKey = resolvedLabTestsId || resolvedTestName;
      if (plannedTestKeys.has(testKey)) {
        throw httpError(`Duplicate consumption entry for test: ${resolvedTestName}`);
      }
      plannedTestKeys.add(testKey);

      const reagentUsage = Array.isArray(entry.reagentUsage) ? entry.reagentUsage : [];
      const noReagent = entry.noReagent === true;
      const notes = String(entry.notes || '').trim();

      if (reagentUsage.length === 0 && !noReagent) {
        throw httpError(`Confirm the reagent bottle used (or "No reagent used") for ${resolvedTestName}`);
      }

      const reagentPlan = [];
      for (const use of reagentUsage) {
        const runs = toInt(use.testsCount ?? use.quantity ?? 1);
        if (runs <= 0 || runs > 50) {
          throw httpError(`Invalid reagent test runs for ${resolvedTestName} (1-50 allowed)`);
        }
        const supply = await loadSupply(use.supplyId);
        if (supply.category !== 'reagent' || supply.trackingMode !== 'bottle') {
          throw httpError(`Supply "${supply.supplyName}" is not an opened reagent bottle`);
        }
        if (supply.usageScope === 'test_specific') {
          const linked = Array.isArray(supply.labTests) ? supply.labTests : [];
          const matches = linked.some(
            (t) =>
              (resolvedLabTestsId && t.labTestsId === resolvedLabTestsId) ||
              normalizeName(t.testName) === resolvedTestName
          );
          if (!matches) {
            throw httpError(`Reagent "${supply.supplyName}" is not linked to ${resolvedTestName}`);
          }
        }
        const openBottle = await findOpenBottleForSupply(supply, use.usageId);
        if (!openBottle) {
          throw httpError(
            `No open bottle for reagent "${supply.supplyName}". Open a bottle in Lab Supplies first.`
          );
        }
        reagentPlan.push({ supply, openBottle, runs, notes: String(use.notes || notes).trim() });
      }

      plan.push({
        savedResult,
        testName: resolvedTestName,
        labTestsId: resolvedLabTestsId,
        reagentPlan,
        noReagent,
        notes,
      });
    }

    // Phase 2: deduct common items once for the whole order, then per-test reagents
    let commonItemsRecord = null;
    if (!order.commonItemsConsumption) {
      const itemsRecorded = [];
      for (const o of commonPlan) {
        const usage = await recordManualSupplyUsage({
          supplyId: o.supply.supplyId,
          quantity: o.quantity,
          stockId: o.stockId,
          labTestsId: null,
          testName: null,
          patientLabTestsId,
          actor,
          now,
          notes: commonNotesValue,
        });
        itemsRecorded.push({
          usageId: usage.usageId,
          supplyId: o.supply.supplyId,
          supplyName: o.supply.supplyName,
          category: o.supply.category,
          unit: o.supply.unit,
          quantity: o.quantity,
          batchesUsed: usage.batchesUsed || [],
        });
      }

      commonItemsRecord = {
        recordedAt: now,
        recordedBy: actor,
        items: itemsRecorded,
        noCommonItems: itemsRecorded.length === 0 && noCommonItems === true,
        notes: commonNotesValue,
      };

      await dynamodb.update({
        TableName: PATIENT_LABTESTS_TABLE,
        Key: { patientLabTestsId },
        UpdateExpression: 'SET commonItemsConsumption = :consumption, lastUpdatedDateTime = :now',
        ExpressionAttributeValues: {
          ':consumption': commonItemsRecord,
          ':now': now,
        },
      }).promise();
    }

    const recorded = [];
    for (const item of plan) {
      const reagentUsageRecorded = [];
      for (const r of item.reagentPlan) {
        const res = await applyReagentTestRuns({
          supply: r.supply,
          openBottle: r.openBottle,
          testsCount: r.runs,
          testName: item.testName,
          labTestsId: item.labTestsId,
          patientLabTestsId,
          actor,
          now,
          notes: r.notes,
        });
        reagentUsageRecorded.push(res);
      }

      item.savedResult.consumption = {
        recordedAt: now,
        recordedBy: actor,
        reagentUsage: reagentUsageRecorded,
        noReagent: reagentUsageRecorded.length === 0 && item.noReagent,
        notes: item.notes,
      };

      recorded.push({
        testName: item.testName,
        consumption: item.savedResult.consumption,
      });
    }

    if (recorded.length > 0) {
      await dynamodb.update({
        TableName: LABTEST_RESULTS_TABLE,
        Key: { labTestResultsId: resultRecord.labTestResultsId },
        UpdateExpression: 'SET labResult = :labResult, lastUpdatedDateTime = :now',
        ExpressionAttributeValues: {
          ':labResult': resultRecord.labResult,
          ':now': now,
        },
      }).promise();
    }

    return success({
      message: 'Consumption recorded',
      recorded,
      alreadyRecorded,
      commonItemsRecorded: !!commonItemsRecord,
      commonItems: commonItemsRecord,
    }, 200);
  } catch (err) {
    console.error('Error recording lab test consumption:', err);
    return error(err, err.statusCode || 500);
  }
};
