const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const { sendResponse, formatDate } = require('../utils');

const dynamoDb = new AWS.DynamoDB.DocumentClient();
const SUPPLIES_TABLE = process.env.LAB_SUPPLIES_TABLE;
const SUPPLY_STOCK_TABLE = process.env.LAB_SUPPLY_STOCK_TABLE;
const SUPPLY_CONTAINERS_TABLE = process.env.LAB_SUPPLY_CONTAINERS_TABLE;
const SUPPLY_USAGE_TABLE = process.env.LAB_SUPPLY_USAGE_TABLE;

const getAuth = (event) => {
  const a = event?.requestContext?.authorizer?.lambda || event?.requestContext?.authorizer || {};
  return { username: a.username || 'system', role: (a.role || '').toLowerCase() };
};

const CATEGORIES = ['reagent', 'pipette', 'collection_bottle', 'blood_tube', 'slide', 'other'];
const TRACK_BY = ['quantity', 'container']; // container = bottle/reagent opened then used for many tests

const getSupply = async (supplyId) => {
  const res = await dynamoDb.get({ TableName: SUPPLIES_TABLE, Key: { supplyId } }).promise();
  return res.Item || null;
};

module.exports.createSupply = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { name, category = 'other', unit = 'pcs', trackBy = 'quantity', linkedTestIds = [], linkedTestNames = [], isCommon = false, minStockCount = 0, notes = '' } = body || {};
    if (!name || !String(name).trim()) return sendResponse(400, { message: 'name is required' });
    if (!CATEGORIES.includes(category)) return sendResponse(400, { message: `Invalid category. Allowed: ${CATEGORIES.join(', ')}` });
    if (!TRACK_BY.includes(trackBy)) return sendResponse(400, { message: 'trackBy must be quantity or container' });
    const now = formatDate(new Date().toISOString());
    const auth = getAuth(event);
    const item = {
      supplyId: uuidv4(),
      name: String(name).trim(),
      nameLower: String(name).trim().toLowerCase(),
      category,
      unit: String(unit || 'pcs'),
      trackBy, // quantity: manual decrement. container: open bottle -> count tests -> finish
      linkedTestIds: Array.isArray(linkedTestIds) ? linkedTestIds : [],
      linkedTestNames: Array.isArray(linkedTestNames) ? linkedTestNames : [],
      isCommon: Boolean(isCommon),
      minStockCount: Number(minStockCount) || 0,
      balanceQuantity: 0, // unopened/available stock units
      openContainerId: '',
      notes: String(notes || '').slice(0, 500),
      createdBy: auth.username,
      createdDateTime: now,
      lastUpdatedDateTime: now,
      isDeleted: false,
    };
    await dynamoDb.put({ TableName: SUPPLIES_TABLE, Item: item }).promise();
    return sendResponse(201, { message: 'Supply created', data: item });
  } catch (err) {
    console.error('createSupply error', err);
    return sendResponse(500, { message: err.message || 'Failed to create supply' });
  }
};

module.exports.listSupplies = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { search, category, lowStock } = qs;
    const res = await dynamoDb.scan({ TableName: SUPPLIES_TABLE }).promise();
    let items = (res.Items || []).filter(i => !i.isDeleted);
    if (category) items = items.filter(i => i.category === category);
    if (search) {
      const q = String(search).toLowerCase();
      items = items.filter(i => (i.nameLower||i.name||'').toLowerCase().includes(q) || (i.linkedTestNames||[]).some(n => String(n).toLowerCase().includes(q)));
    }
    if (lowStock === 'true') items = items.filter(i => Number(i.balanceQuantity||0) <= Number(i.minStockCount||0));
    items.sort((a,b)=> (a.name||'').localeCompare(b.name||''));
    return sendResponse(200, { data: items });
  } catch (err) {
    console.error('listSupplies error', err);
    return sendResponse(500, { message: err.message || 'Failed to list supplies' });
  }
};

module.exports.getSupply = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    if (!supplyId) return sendResponse(400, { message: 'supplyId is required' });
    const item = await getSupply(supplyId);
    if (!item || item.isDeleted) return sendResponse(404, { message: 'Supply not found' });
    return sendResponse(200, { data: item });
  } catch (err) {
    console.error('getSupply error', err);
    return sendResponse(500, { message: err.message || 'Failed to get supply' });
  }
};

module.exports.updateSupply = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const existing = await getSupply(supplyId);
    if (!existing) return sendResponse(404, { message: 'Supply not found' });
    const allowed = ['name','category','unit','trackBy','linkedTestIds','linkedTestNames','isCommon','minStockCount','notes','isDeleted'];
    const updates = {};
    for (const k of allowed) if (body[k] !== undefined) updates[k] = body[k];
    if (updates.name) { updates.name = String(updates.name).trim(); updates.nameLower = updates.name.toLowerCase(); }
    if (updates.category && !CATEGORIES.includes(updates.category)) return sendResponse(400, { message: 'Invalid category' });
    if (updates.trackBy && !TRACK_BY.includes(updates.trackBy)) return sendResponse(400, { message: 'Invalid trackBy' });
    if (updates.minStockCount !== undefined) updates.minStockCount = Number(updates.minStockCount)||0;
    if (updates.linkedTestIds && !Array.isArray(updates.linkedTestIds)) updates.linkedTestIds = [];
    if (updates.linkedTestNames && !Array.isArray(updates.linkedTestNames)) updates.linkedTestNames = [];
    updates.lastUpdatedDateTime = formatDate(new Date().toISOString());
    const names = Object.keys(updates); const expNames={}; const expValues={};
    const sets = names.map((k,i)=>{expNames[`#k${i}`]=k; expValues[`:v${i}`]=updates[k]; return `#k${i} = :v${i}`;});
    const res = await dynamoDb.update({ TableName: SUPPLIES_TABLE, Key: { supplyId }, UpdateExpression:'SET '+sets.join(', '), ExpressionAttributeNames:expNames, ExpressionAttributeValues:expValues, ReturnValues:'ALL_NEW' }).promise();
    return sendResponse(200, { message: 'Supply updated', data: res.Attributes });
  } catch (err) {
    console.error('updateSupply error', err);
    return sendResponse(500, { message: err.message || 'Failed to update supply' });
  }
};

const listAllQuery = async (params) => { let items=[]; let ExclusiveStartKey; do { const res = await dynamoDb.query({ ...params, ExclusiveStartKey }).promise(); items = items.concat(res.Items||[]); ExclusiveStartKey=res.LastEvaluatedKey; } while(ExclusiveStartKey); return items; };

module.exports.addStock = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { supplyId, quantity, vendorName = '', batchNo = '', expiryDate = '', purchaseDate = '', unitCost = 0, notes = '' } = body || {};
    if (!supplyId || !quantity || Number(quantity) <= 0) return sendResponse(400, { message: 'supplyId and positive quantity are required' });
    const supply = await getSupply(supplyId);
    if (!supply) return sendResponse(404, { message: 'Supply not found' });
    const now = formatDate(new Date().toISOString());
    const auth = getAuth(event);
    const stockId = uuidv4();
    const item = {
      stockId, supplyId, supplyName: supply.name, category: supply.category,
      quantity: Number(quantity), remainingQuantity: Number(quantity),
      vendorName: String(vendorName||''), batchNo: String(batchNo||''), expiryDate: expiryDate?String(expiryDate).slice(0,10):'', purchaseDate: purchaseDate?String(purchaseDate).slice(0,10):'',
      unitCost: Number(unitCost)||0, notes: String(notes||'').slice(0,500), createdBy: auth.username, createdDateTime: now,
    };
    await dynamoDb.put({ TableName: SUPPLY_STOCK_TABLE, Item: item }).promise();
    await dynamoDb.update({ TableName: SUPPLIES_TABLE, Key: { supplyId }, UpdateExpression: 'SET balanceQuantity = if_not_exists(balanceQuantity, :z) + :q, lastUpdatedDateTime = :n', ExpressionAttributeValues: { ':q': Number(quantity), ':z': 0, ':n': now } }).promise();
    return sendResponse(201, { message: 'Stock added', data: item });
  } catch (err) { console.error('addSupplyStock error', err); return sendResponse(500, { message: err.message || 'Failed to add stock' }); }
};

module.exports.listStock = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { supplyId } = qs;
    if (!supplyId) return sendResponse(400, { message: 'supplyId is required' });
    const items = await listAllQuery({ TableName: SUPPLY_STOCK_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId }, ScanIndexForward: false });
    return sendResponse(200, { data: items });
  } catch (err) { console.error('listSupplyStock error', err); return sendResponse(500, { message: err.message || 'Failed to list stock' }); }
};

const getOpenContainer = async (supplyId) => {
  const items = await listAllQuery({ TableName: SUPPLY_CONTAINERS_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId } });
  return items.find(c => c.status === 'open') || null;
};

module.exports.openContainer = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const { label = '', notes = '' } = body;
    const supply = await getSupply(supplyId);
    if (!supply) return sendResponse(404, { message: 'Supply not found' });
    if (supply.trackBy !== 'container') return sendResponse(400, { message: 'This supply is not container-tracked' });
    const existing = await getOpenContainer(supplyId);
    if (existing) return sendResponse(400, { message: 'An open container already exists. Finish it before opening another.' });
    if (Number(supply.balanceQuantity || 0) <= 0) return sendResponse(400, { message: 'No stock available to open. Add stock first.' });
    const now = formatDate(new Date().toISOString());
    const auth = getAuth(event);
    const containerId = uuidv4();
    const item = {
      containerId, supplyId, supplyName: supply.name, category: supply.category,
      label: String(label || `${supply.name} bottle`).slice(0,120),
      status: 'open', openedAt: now, openedBy: auth.username,
      finishedAt: '', finishedBy: '', testsCount: 0, usageCount: 0,
      notes: String(notes||'').slice(0,500), createdDateTime: now, lastUpdatedDateTime: now,
    };
    await dynamoDb.put({ TableName: SUPPLY_CONTAINERS_TABLE, Item: item }).promise();
    await dynamoDb.update({
      TableName: SUPPLIES_TABLE, Key: { supplyId },
      UpdateExpression: 'SET balanceQuantity = balanceQuantity - :one, openContainerId = :cid, lastUpdatedDateTime = :n',
      ConditionExpression: 'balanceQuantity >= :one',
      ExpressionAttributeValues: { ':one': 1, ':cid': containerId, ':n': now },
    }).promise();
    return sendResponse(201, { message: 'Container opened', data: item });
  } catch (err) {
    console.error('openContainer error', err);
    if (err.code === 'ConditionalCheckFailedException') return sendResponse(400, { message: 'No stock available to open' });
    return sendResponse(500, { message: err.message || 'Failed to open container' });
  }
};

module.exports.finishContainer = async (event) => {
  try {
    const containerId = event.pathParameters?.containerId;
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
    const res = await dynamoDb.get({ TableName: SUPPLY_CONTAINERS_TABLE, Key: { containerId } }).promise();
    const container = res.Item;
    if (!container) return sendResponse(404, { message: 'Container not found' });
    if (container.status === 'finished') return sendResponse(400, { message: 'Container already finished' });
    const now = formatDate(new Date().toISOString());
    const auth = getAuth(event);
    const updated = await dynamoDb.update({
      TableName: SUPPLY_CONTAINERS_TABLE, Key: { containerId },
      UpdateExpression: 'SET #s = :finished, finishedAt = :n, finishedBy = :by, lastUpdatedDateTime = :n, notes = :notes',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':finished': 'finished', ':n': now, ':by': auth.username, ':notes': String(body.notes ?? container.notes ?? '').slice(0,500) },
      ReturnValues: 'ALL_NEW',
    }).promise();
    await dynamoDb.update({ TableName: SUPPLIES_TABLE, Key: { supplyId: container.supplyId }, UpdateExpression: 'SET openContainerId = :empty, lastUpdatedDateTime = :n', ExpressionAttributeValues: { ':empty': '', ':n': now } }).promise();
    return sendResponse(200, { message: 'Container finished', data: updated.Attributes });
  } catch (err) { console.error('finishContainer error', err); return sendResponse(500, { message: err.message || 'Failed to finish container' }); }
};

module.exports.listContainers = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { supplyId } = qs;
    if (!supplyId) return sendResponse(400, { message: 'supplyId is required' });
    const items = await listAllQuery({ TableName: SUPPLY_CONTAINERS_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId }, ScanIndexForward: false });
    return sendResponse(200, { data: items });
  } catch (err) { console.error('listContainers error', err); return sendResponse(500, { message: err.message || 'Failed to list containers' }); }
};

module.exports.recordUsage = async (event) => {
  try {
    const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    const { supplyId, quantity = 1, testId = '', testName = '', patientId = '', patientName = '', notes = '' } = body || {};
    if (!supplyId) return sendResponse(400, { message: 'supplyId is required' });
    const supply = await getSupply(supplyId);
    if (!supply) return sendResponse(404, { message: 'Supply not found' });
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) return sendResponse(400, { message: 'quantity must be > 0' });
    const now = formatDate(new Date().toISOString());
    const auth = getAuth(event);
    const usageId = uuidv4();

    if (supply.trackBy === 'container') {
      const open = await getOpenContainer(supplyId);
      if (!open) return sendResponse(400, { message: 'No open container/bottle. Open one before recording usage.' });
      const usage = {
        usageId, supplyId, supplyName: supply.name, category: supply.category, trackBy: 'container',
        containerId: open.containerId, containerLabel: open.label || '',
        quantity: qty, testId: String(testId||''), testName: String(testName||''), patientId: String(patientId||''), patientName: String(patientName||''),
        notes: String(notes||'').slice(0,500), usedBy: auth.username, usedAt: now, createdDateTime: now,
      };
      await dynamoDb.put({ TableName: SUPPLY_USAGE_TABLE, Item: usage }).promise();
      await dynamoDb.update({
        TableName: SUPPLY_CONTAINERS_TABLE, Key: { containerId: open.containerId },
        UpdateExpression: 'SET testsCount = if_not_exists(testsCount,:z) + :q, usageCount = if_not_exists(usageCount,:z) + :one, lastUpdatedDateTime = :n',
        ExpressionAttributeValues: { ':q': qty, ':one': 1, ':z': 0, ':n': now },
      }).promise();
      return sendResponse(201, { message: 'Usage recorded against open container', data: usage });
    }

    // quantity-tracked (general/manual)
    if (Number(supply.balanceQuantity || 0) < qty) return sendResponse(400, { message: 'Insufficient stock balance' });
    const usage = {
      usageId, supplyId, supplyName: supply.name, category: supply.category, trackBy: 'quantity',
      containerId: '', containerLabel: '',
      quantity: qty, testId: String(testId||''), testName: String(testName||''), patientId: String(patientId||''), patientName: String(patientName||''),
      notes: String(notes||'').slice(0,500), usedBy: auth.username, usedAt: now, createdDateTime: now,
    };
    await dynamoDb.put({ TableName: SUPPLY_USAGE_TABLE, Item: usage }).promise();
    await dynamoDb.update({
      TableName: SUPPLIES_TABLE, Key: { supplyId },
      UpdateExpression: 'SET balanceQuantity = balanceQuantity - :q, lastUpdatedDateTime = :n',
      ConditionExpression: 'balanceQuantity >= :q',
      ExpressionAttributeValues: { ':q': qty, ':n': now },
    }).promise();
    return sendResponse(201, { message: 'Usage recorded and stock updated', data: usage });
  } catch (err) {
    console.error('recordUsage error', err);
    if (err.code === 'ConditionalCheckFailedException') return sendResponse(400, { message: 'Insufficient stock balance' });
    return sendResponse(500, { message: err.message || 'Failed to record usage' });
  }
};

module.exports.listUsage = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    const { supplyId, containerId } = qs;
    let items = [];
    if (containerId) {
      items = await listAllQuery({ TableName: SUPPLY_USAGE_TABLE, IndexName: 'containerId-index', KeyConditionExpression: 'containerId = :cid', ExpressionAttributeValues: { ':cid': containerId }, ScanIndexForward: false });
    } else if (supplyId) {
      items = await listAllQuery({ TableName: SUPPLY_USAGE_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId }, ScanIndexForward: false });
    } else {
      return sendResponse(400, { message: 'supplyId or containerId is required' });
    }
    return sendResponse(200, { data: items });
  } catch (err) { console.error('listUsage error', err); return sendResponse(500, { message: err.message || 'Failed to list usage' }); }
};

module.exports.getSummary = async (event) => {
  try {
    const supplyId = event.pathParameters?.supplyId;
    const supply = await getSupply(supplyId);
    if (!supply) return sendResponse(404, { message: 'Supply not found' });
    const [stock, containers, usage] = await Promise.all([
      listAllQuery({ TableName: SUPPLY_STOCK_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId } }),
      listAllQuery({ TableName: SUPPLY_CONTAINERS_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId } }),
      listAllQuery({ TableName: SUPPLY_USAGE_TABLE, IndexName: 'supplyId-index', KeyConditionExpression: 'supplyId = :sid', ExpressionAttributeValues: { ':sid': supplyId } }),
    ]);
    const totalReceived = stock.reduce((s,i)=>s+Number(i.quantity||0),0);
    const totalUsedQty = usage.reduce((s,i)=>s+Number(i.quantity||0),0);
    const openContainer = containers.find(c=>c.status==='open') || null;
    return sendResponse(200, { data: { supply, totalReceived, totalUsedQty, openContainer, containersCount: containers.length, stockEntries: stock.length, usageEntries: usage.length } });
  } catch (err) { console.error('getSupplySummary error', err); return sendResponse(500, { message: err.message || 'Failed to get summary' }); }
};
