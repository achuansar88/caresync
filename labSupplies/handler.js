const { error } = require('../utils/responses');
const createSupply = require('./createSupply').handler;
const listSupplies = require('./listSupplies').handler;
const getSupply = require('./getSupply').handler;
const updateSupply = require('./updateSupply').handler;
const addSupplyStock = require('./addSupplyStock').handler;
const editSupplyStock = require('./editSupplyStock').handler;
const deleteSupplyStock = require('./deleteSupplyStock').handler;
const openSupplyUnit = require('./openSupplyUnit').handler;
const finishSupplyUnit = require('./finishSupplyUnit').handler;
const recordSupplyUsage = require('./recordSupplyUsage').handler;

const normalizePath = (event) => {
  const raw = event.rawPath || event.path || '';
  const stage = event.requestContext?.stage;
  if (stage && stage !== '$default' && raw.startsWith(`/${stage}/`)) {
    return raw.slice(stage.length + 1);
  }
  return raw;
};

module.exports.handler = async (event) => {
  const method = (event.requestContext?.http?.method || event.httpMethod || '').toUpperCase();
  const path = normalizePath(event).replace(/\/+$/, '') || '/';

  if (method === 'OPTIONS') {
    const origin = event.headers?.origin || event.headers?.Origin || '';
    const headers = {
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-proxy',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    };
    if (origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Credentials'] = 'true';
    } else {
      headers['Access-Control-Allow-Origin'] = '*';
    }
    return { statusCode: 204, headers, body: '' };
  }

  // /lab-supplies
  if (path === '/lab-supplies') {
    if (method === 'GET') return listSupplies(event);
    if (method === 'POST') return createSupply(event);
    return error({ message: `Method ${method} not allowed on ${path}` }, 405);
  }

  // /lab-supplies/{supplyId}/stocks/{stockId}
  const stockMatch = path.match(/^\/lab-supplies\/([^/]+)\/stocks\/([^/]+)$/);
  if (stockMatch) {
    const [, supplyId, stockId] = stockMatch;
    const routedEvent = {
      ...event,
      pathParameters: {
        ...(event.pathParameters || {}),
        supplyId: decodeURIComponent(supplyId),
        stockId: decodeURIComponent(stockId),
      },
    };
    if (method === 'PUT') return editSupplyStock(routedEvent);
    if (method === 'DELETE') return deleteSupplyStock(routedEvent);
    return error({ message: `Method ${method} not allowed on ${path}` }, 405);
  }

  // /lab-supplies/{supplyId}/{action}
  const actionMatch = path.match(/^\/lab-supplies\/([^/]+)\/(stocks|open|finish|usage)$/);
  if (actionMatch) {
    const [, supplyId, action] = actionMatch;
    const routedEvent = {
      ...event,
      pathParameters: { ...(event.pathParameters || {}), supplyId: decodeURIComponent(supplyId) },
    };
    if (method === 'POST') {
      if (action === 'stocks') return addSupplyStock(routedEvent);
      if (action === 'open') return openSupplyUnit(routedEvent);
      if (action === 'finish') return finishSupplyUnit(routedEvent);
      if (action === 'usage') return recordSupplyUsage(routedEvent);
    }
    return error({ message: `Method ${method} not allowed on ${path}` }, 405);
  }

  // /lab-supplies/{supplyId}
  const itemMatch = path.match(/^\/lab-supplies\/([^/]+)$/);
  if (itemMatch) {
    const [, supplyId] = itemMatch;
    const routedEvent = {
      ...event,
      pathParameters: { ...(event.pathParameters || {}), supplyId: decodeURIComponent(supplyId) },
    };
    if (method === 'GET') return getSupply(routedEvent);
    if (method === 'PUT') return updateSupply(routedEvent);
    return error({ message: `Method ${method} not allowed on ${path}` }, 405);
  }

  return error({ message: `Lab supplies route not found: ${method} ${path}` }, 404);
};
