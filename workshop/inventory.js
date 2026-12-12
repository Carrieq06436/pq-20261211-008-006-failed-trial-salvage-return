import {entry, requireRule} from './rules.js';
import {returnSummary} from './returns.js';

export function amounts(lot) {
  const reserved = Object.values(lot.reserved).reduce((sum, value) => sum + value, 0);
  const returned = lot.returned ?? 0;
  return {
    received: lot.received,
    consumed: lot.consumed,
    returned,
    reserved,
    available: lot.received - lot.consumed + returned - reserved,
  };
}

// 待仓管核验的退料申报数量：核验前绝不计入可用量，只用于对账展示
export function pendingReturns(state, lotId) {
  let pending = 0;
  for (const order of Object.values(state.orders)) {
    for (const attempt of order.attempts) {
      if (attempt.material.lotId !== lotId || !attempt.returns) continue;
      pending += returnSummary(attempt).pendingQuantity;
    }
  }
  return pending;
}

export function assessLot(lot, method, pieces) {
  const quantity = method.unitsPerPiece * pieces;
  const {available} = amounts(lot);
  if (lot.material !== method.material) {
    return {ok: false, code: 'material_mismatch', reason: '该用料与试制工艺不匹配', quantity, available};
  }
  if (available < quantity) {
    return {ok: false, code: 'stock_short', reason: '该批材料可用量不足', quantity, available};
  }
  return {ok: true, quantity, available};
}

export function reserve(state, attempt, method, lotId, pieces) {
  const lot = entry(state.lots, lotId, '材料批');
  const decision = assessLot(lot, method, pieces);
  requireRule(decision.ok, decision.code, decision.reason, 409, {available: decision.available});
  requireRule(!Object.hasOwn(lot.reserved, attempt), 'duplicate_hold', '本次尝试已有材料预留', 409);
  lot.reserved[attempt] = decision.quantity;
  return {lotId, quantity: decision.quantity, status: 'held'};
}

export function settle(state, attempt, material, disposition) {
  const lot = entry(state.lots, material.lotId, '材料批');
  requireRule(material.status === 'held' && lot.reserved[attempt] === material.quantity,
    'hold_mismatch', '材料预留与当前试制记录不一致', 409);
  delete lot.reserved[attempt];
  if (disposition === 'consumed') lot.consumed += material.quantity;
  material.status = disposition;
}

export function choices(state, method, pieces) {
  return Object.values(state.lots)
    .filter(lot => lot.material === method.material)
    .map(lot => ({id: lot.id, name: lot.name, ...assessLot(lot, method, pieces)}));
}

export function inventory(state) {
  return Object.values(state.lots).map(lot => {
    const pending = pendingReturns(state, lot.id);
    return {
      id: lot.id,
      name: lot.name,
      material: lot.material,
      ...amounts(lot),
      pendingReturn: pending,
      netConsumed: lot.consumed - (lot.returned ?? 0),
      reservations: Object.entries(lot.reserved).map(([attempt, quantity]) => ({attempt, quantity})),
    };
  });
}
