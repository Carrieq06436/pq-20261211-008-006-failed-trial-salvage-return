import {entry, notice, requireRule, text, whole} from './rules.js';

// 失败或终检退回的已结束试次，才允许申报余料退回
export const returnableStatuses = ['failed', 'rejected'];

function findAttempt(state, attemptId) {
  requireRule(typeof attemptId === 'string', 'invalid_input', '请指定试次');
  const separator = attemptId.lastIndexOf('/');
  const orderId = attemptId.slice(0, separator);
  const order = entry(state.orders, orderId, '工单');
  const attempt = order.attempts.find(item => item.id === attemptId);
  requireRule(attempt, 'not_found', '找不到该试次', 404);
  return {order, attempt};
}

export function returnSummary(attempt) {
  const records = attempt.returns ?? [];
  const pending = records.filter(item => item.status === 'pending');
  const declared = records.reduce((sum, item) => sum + item.quantity, 0);
  const approved = records.reduce((sum, item) => sum + (item.verification?.accepted ?? 0), 0);
  const pendingQuantity = pending.reduce((sum, item) => sum + item.quantity, 0);
  return {
    declared,
    pendingQuantity,
    approved,
    netConsumed: attempt.material.quantity - approved,
    // 尚未退回的耗用量：驳回单未实际退库，不占额度；在途待核申报先扣减以防叠加超上限
    remaining: attempt.material.quantity - approved - pendingQuantity,
    records,
  };
}

// 操作员按失败/退回试次申报余料退回；不改动原领用毛耗，核验前也不回补可用量
export function declareReturn(state, input, at) {
  const {order, attempt} = findAttempt(state, input.attemptId);
  requireRule(returnableStatuses.includes(attempt.status),
    'return_not_allowed', '只有试制失败或终检退回的已结束试次可以申报余料退回', 409);
  requireRule(attempt.material.status === 'consumed',
    'return_not_allowed', '该试次材料未实际领用，不能申报退料', 409);
  const summary = returnSummary(attempt);
  requireRule(!summary.records.some(item => item.status === 'pending'),
    'return_pending', '该试次尚有待仓管核验的退料申报，不能重复申报', 409);
  requireRule(summary.remaining >= 2,
    'return_limit', '该试次已没有可申报的净耗余量', 409);
  const quantity = whole(input.quantity, '拟退回数量', 1, summary.remaining - 1);
  const operator = text(input.operator, '申报操作员', 40);
  const condition = text(input.condition, '余料状况说明', 200);
  if (!attempt.returns) attempt.returns = [];
  const id = 'R-' + String(state.nextReturn++).padStart(4, '0');
  attempt.returns.push({
    id,
    attemptId: attempt.id,
    lotId: attempt.material.lotId,
    quantity,
    condition,
    operator,
    status: 'pending',
    declaredAt: at,
  });
  notice(order, 'return_declared', at, {
    attemptId: attempt.id, returnId: id, quantity, operator, condition,
  });
  return {returnId: id, orderId: order.id, attemptId: attempt.id};
}

function findReturn(state, input) {
  const {order, attempt} = findAttempt(state, input.attemptId);
  const record = (attempt.returns ?? []).find(item => item.id === input.returnId);
  requireRule(record, 'not_found', '找不到该退料申报', 404);
  requireRule(record.status === 'pending', 'return_closed', '该退料申报已经核验', 409);
  return {order, attempt, record};
}

// 仓管核验：全部入库、部分入库（其余判不可复用损耗）或整单驳回；只有核准数回补可用库存
export function verifyReturn(state, input, at) {
  const {order, attempt, record} = findReturn(state, input);
  const keeper = text(input.keeper, '核验人', 40);
  const opinion = text(input.opinion, '核验意见', 200);
  const decision = input.decision;
  requireRule(['approve', 'partial', 'reject'].includes(decision),
    'invalid_input', '请选择核验结论');
  let accepted = 0;
  if (decision === 'reject') {
    record.status = 'rejected';
  } else {
    if (decision === 'approve') accepted = record.quantity;
    else accepted = whole(input.accepted, '核准入库数量', 1, record.quantity - 1);
    const lot = entry(state.lots, record.lotId, '材料批');
    lot.returned += accepted;
    record.status = 'approved';
  }
  record.verification = {at, keeper, opinion, decision, accepted};
  notice(order, 'return_verified', at, {
    attemptId: attempt.id, returnId: record.id, decision, accepted, keeper, opinion,
  });
  return {returnId: record.id, orderId: order.id, attemptId: attempt.id, accepted};
}
