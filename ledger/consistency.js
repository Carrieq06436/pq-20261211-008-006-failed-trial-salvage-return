import {methods} from '../workshop/catalog.js';
import {returnableStatuses} from '../workshop/returns.js';

const phaseStates = {
  draft: [null],
  reserved: ['reserved'],
  running: ['running'],
  failed: ['failed', 'rejected'],
  checking: ['checking'],
  accepted: ['accepted'],
  delivered: ['delivered'],
  canceled: [null, 'canceled', 'failed', 'rejected'],
};
const stockStates = {
  reserved: 'held',
  running: 'consumed',
  failed: 'consumed',
  checking: 'consumed',
  rejected: 'consumed',
  accepted: 'consumed',
  delivered: 'consumed',
  canceled: 'released',
};

function check(condition, detail) {
  if (!condition) throw new Error('工单台账一致性错误 ' + detail);
}

function checkReturns(attempt, lotId, returnedTotals, returnIds) {
  const records = attempt.returns;
  if (!records) return;
  let pendingCount = 0;
  for (const record of records) {
    check(!returnIds.has(record.id), record.id + ' 退料编号重复');
    returnIds.add(record.id);
    check(record.attemptId === attempt.id && record.lotId === lotId, record.id + ' 归属不一致');
    check(Number.isSafeInteger(record.quantity) && record.quantity > 0, record.id + ' 申报数量');
    check(typeof record.condition === 'string' && record.condition.length > 0, record.id + ' 余料说明');
    check(['pending', 'approved', 'rejected'].includes(record.status), record.id + ' 状态');
    if (record.status === 'pending') {
      pendingCount++;
      check(returnableStatuses.includes(attempt.status), record.id + ' 待核退料挂在非失败试次');
      check(!record.verification, record.id + ' 待核记录不应有核验结论');
    } else {
      const verification = record.verification;
      check(verification && verification.keeper && verification.opinion, record.id + ' 缺核验凭据');
      check(['approve', 'partial', 'reject'].includes(verification.decision), record.id + ' 核验结论');
      check(Number.isSafeInteger(verification.accepted) && verification.accepted >= 0, record.id + ' 核准数');
      check(verification.accepted <= record.quantity, record.id + ' 核准超过申报');
      if (record.status === 'rejected') check(verification.accepted === 0, record.id + ' 驳回不能入库');
      if (verification.decision === 'approve') check(verification.accepted === record.quantity, record.id + ' 全量核准');
      if (verification.decision === 'partial') {
        check(verification.accepted > 0 && verification.accepted < record.quantity, record.id + ' 部分核准');
      }
      returnedTotals.set(lotId, (returnedTotals.get(lotId) ?? 0) + verification.accepted);
    }
  }
  check(pendingCount <= 1, attempt.id + ' 待核退料申报超过一笔');
}

function attemptIndex(floor) {
  const active = new Map();
  const hold = new Map();
  const consumed = new Map();
  const returnedTotals = new Map();
  const returnIds = new Set();
  const receipts = new Set();
  for (const [id, order] of Object.entries(floor.orders)) {
    const method = methods[order.method];
    check(order.id === id && method && Number.isInteger(order.pieces), id);
    const last = order.attempts.at(-1);
    check(phaseStates[order.phase]?.includes(last?.status ?? null), id + ' 工单阶段');
    order.attempts.forEach((attempt, index) => {
      const key = id + '/' + (index + 1);
      const {material, inspection, handoff} = attempt;
      const lot = floor.lots[material.lotId];
      const terminal = ['failed', 'rejected'].includes(attempt.status);
      check(attempt.id === key && (attempt === last || terminal), key + ' 尝试顺序');
      check(floor.stations[attempt.stationId]?.methods.includes(method.id), key + ' 工位');
      check(lot?.material === method.material && material.quantity === method.unitsPerPiece * order.pieces,
        key + ' 材料');
      check(stockStates[attempt.status] === material.status, key + ' 材料状态');
      if (attempt.status === 'running') {
        check(!active.has(attempt.stationId), key + ' 工位多占');
        active.set(attempt.stationId, key);
      }
      if (material.status === 'held') {
        const list = hold.get(lot.id) ?? new Map();
        list.set(key, material.quantity);
        hold.set(lot.id, list);
      } else if (material.status === 'consumed') {
        consumed.set(lot.id, (consumed.get(lot.id) ?? 0) + material.quantity);
      }
      checkReturns(attempt, material.lotId, returnedTotals, returnIds);
      if (['accepted', 'delivered'].includes(attempt.status)) {
        check(inspection?.passed === true, key + ' 缺合格终检');
      }
      if (attempt.status === 'rejected') {
        check(inspection?.passed === false, key + ' 缺退回终检');
      }
      if (attempt.status === 'delivered') {
        check(handoff?.pieces === order.pieces && !receipts.has(handoff.receipt), key + ' 签收冲突');
        receipts.add(handoff.receipt);
      } else {
        check(!handoff, key + ' 提前交接');
      }
    });
  }
  return {hold, consumed, returnedTotals, active};
}

export function checkFloor(floor) {
  const {hold, consumed, returnedTotals, active} = attemptIndex(floor);
  for (const [id, station] of Object.entries(floor.stations)) {
    check(station.id === id && station.active === (active.get(id) ?? null), id + ' 占用不一致');
  }
  for (const [id, lot] of Object.entries(floor.lots)) {
    const holds = hold.get(id) ?? new Map();
    const balance = Object.entries(lot.reserved);
    check(lot.id === id && balance.length === holds.size, id + ' 预留条目');
    check(balance.every(([key, quantity]) => holds.get(key) === quantity), id + ' 预留数量');
    check(lot.consumed === (consumed.get(id) ?? 0), id + ' 实际耗用');
    check((lot.returned ?? 0) === (returnedTotals.get(id) ?? 0), id + ' 退库回补');
    const reservedTotal = balance.reduce((total, [, quantity]) => total + quantity, 0);
    // 严格守恒：收料总量 = 当前可用量 + 当前有效预留 + 累计领用毛耗 − 累计已核准退库
    check(lot.received === (lot.received - lot.consumed + (lot.returned ?? 0) - reservedTotal)
      + reservedTotal + lot.consumed - (lot.returned ?? 0), id + ' 收料守恒');
    check(Number.isSafeInteger(lot.received) &&
      lot.consumed - (lot.returned ?? 0) + reservedTotal <= lot.received, id + ' 实物不足');
  }
}
