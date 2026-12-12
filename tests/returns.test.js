import assert from 'node:assert/strict';
import test from 'node:test';
import {amounts} from '../workshop/inventory.js';
import {checkFloor} from '../ledger/consistency.js';
import {returns as returnsView, stock, trace, traceCsv} from '../ledger/views.js';
import {checking, reserved, state} from './support.js';

// 走完 create → plan → start → conclude(failed)，得到一个失败试次
function failed(context, options = {}) {
  const orderId = reserved(context, options);
  context.next('start', {orderId, operator: '当班甲'});
  context.next('conclude', {orderId, outcome: 'failed', note: options.note ?? '喷嘴堵头'});
  return orderId;
}

function rejectFirst(context, orderId) {
  context.next('inspect', {
    orderId, inspector: '检验岗', criteria: {尺寸: false, 边缘: true}, note: '孔位偏差',
  });
}

test('失败试次按可退余量申报，待核数量不回补库存且同试次不能重复申报', t => {
  const app = state(t);
  const orderId = failed(app);
  const before = app.read().revision;
  const receipt = app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '剩余线材未开封',
  });
  assert.match(receipt.returnId, /^R-\d{4}$/u);
  const pendingFloor = app.read();
  assert.equal(pendingFloor.revision, before + 1);
  // 领用毛耗保持 4，待核 3 不进入可用量
  assert.deepEqual({...amounts(pendingFloor.lots['B-21'])},
    {received: 18, consumed: 4, returned: 0, reserved: 0, available: 14});
  const lotView = stock(pendingFloor).lots.find(lot => lot.id === 'B-21');
  assert.equal(lotView.pendingReturn, 3);
  assert.equal(lotView.netConsumed, 4);
  assert.throws(() => app.next('declare', {
    attemptId: orderId + '/1', quantity: 1, operator: '台班一', condition: '再报一笔',
  }), {code: 'return_pending'});
  // 待核期间复做备料可用量不含申报余料：把 B-22 可用压到 2 后，所需 4 无法备料
  const tight = reserved(app, {title: '二号外壳', pieces: 3}, {stationId: 'M-02', lotId: 'B-22'});
  app.next('start', {orderId: tight, operator: '占用岗'});
  app.next('conclude', {orderId: tight, outcome: 'failed', note: '占用 B-22 余量'});
  assert.throws(() => app.next('plan', {
    orderId, stationId: 'M-02', lotId: 'B-22',
  }), {code: 'stock_short'});
  assert.doesNotThrow(() => checkFloor(pendingFloor));
});

test('申报数量必须为正整数且严格小于尚未退回的耗用量', t => {
  const app = state(t);
  const orderId = failed(app);
  const base = {attemptId: orderId + '/1', operator: '台班一', condition: '余料完好'};
  for (const bad of [{quantity: 0}, {quantity: 4}, {quantity: 5}, {quantity: 1.5},
    {quantity: '2'}, {quantity: undefined}]) {
    assert.throws(() => app.next('declare', {...base, ...bad}), {code: 'invalid_input'});
  }
  assert.equal(app.read().revision, 4);
  assert.deepEqual(app.read().orders[orderId].attempts[0].returns, undefined);
  assert.throws(() => app.next('declare', {...base, quantity: 1, condition: '   '}),
    {code: 'invalid_input'});
});

test('只有失败或终检退回的已结束试次可申报，备料/运行/合格试次均拒绝', t => {
  const app = state(t);
  const orderId = reserved(app);
  const payload = {quantity: 1, operator: '台班一', condition: '余料完好'};
  assert.throws(() => app.next('declare', {attemptId: orderId + '/1', ...payload}),
    {code: 'return_not_allowed'});
  app.next('start', {orderId, operator: '台班一'});
  assert.throws(() => app.next('declare', {attemptId: orderId + '/1', ...payload}),
    {code: 'return_not_allowed'});
  app.next('conclude', {orderId, outcome: 'made'});
  app.next('inspect', {orderId, inspector: '检验岗', criteria: {尺寸: true, 边缘: true}});
  assert.throws(() => app.next('declare', {attemptId: orderId + '/1', ...payload}),
    {code: 'return_not_allowed'});
  assert.throws(() => app.next('declare', {attemptId: 'S-999/1', ...payload}), {code: 'not_found'});
  assert.throws(() => app.next('declare', {attemptId: orderId + '/9', ...payload}), {code: 'not_found'});
});

test('终检退回试次同样可以申报，且工单已复做后仍指向原试次办理', t => {
  const app = state(t);
  const orderId = checking(app);
  rejectFirst(app, orderId);
  const failedAt = app.read().revision;
  app.next('plan', {orderId, stationId: 'M-02', lotId: 'B-22'});
  app.next('start', {orderId, operator: '第二班'});
  app.next('conclude', {orderId, outcome: 'made'});
  app.next('inspect', {orderId, inspector: '检验岗', criteria: {尺寸: true, 边缘: true}});
  const receipt = app.next('declare', {
    attemptId: orderId + '/1', quantity: 2, operator: '台班一', condition: '板材整面可复用',
  });
  assert.equal(receipt.attemptId, orderId + '/1');
  const floor = app.read();
  assert.equal(floor.orders[orderId].attempts[0].returns[0].lotId, 'B-21');
  assert.equal(trace(floor, orderId).attempts[0].returnSummary.pending, 2);
  // 历史版次里不存在退料记录，净耗仍按毛耗显示
  const oldReport = trace(app.read(failedAt), orderId);
  assert.equal(oldReport.attempts[0].returnSummary.approved, 0);
  assert.equal(oldReport.attempts[0].returnSummary.netConsumed, 4);
  assert.equal(oldReport.netConsumption, 4);
});

test('仓管全量核准后仅核准数回补可用库存，毛耗凭据保留并满足守恒', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '线材盘完好',
  });
  const declareRevision = app.read().revision;
  app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'approve',
    keeper: '仓管甲', opinion: '验收入库，可复用',
  });
  const floor = app.read();
  const lot = floor.lots['B-21'];
  assert.equal(lot.consumed, 4); // 原领用毛耗不动
  assert.equal(lot.returned, 3);
  assert.deepEqual({...amounts(lot)}, {received: 18, consumed: 4, returned: 3, reserved: 0, available: 17});
  const record = floor.orders[orderId].attempts[0].returns[0];
  assert.equal(record.status, 'approved');
  assert.deepEqual(record.verification.accepted, 3);
  assert.doesNotThrow(() => checkFloor(floor));
  // 核验前的历史版次仍显示核准前余额与净耗
  const oldLot = stock(app.read(declareRevision)).lots.find(item => item.id === 'B-21');
  assert.equal(oldLot.available, 14);
  assert.equal(oldLot.netConsumed, 4);
  assert.equal(oldLot.pendingReturn, 3);
  const currentLot = stock(floor).lots.find(item => item.id === 'B-21');
  assert.equal(currentLot.netConsumed, 1);
});

test('仓管部分核准，其余判定不可复用损耗，库存只回补核准数', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '一卷半可用',
  });
  const receipt = app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'partial', accepted: 2,
    keeper: '仓管甲', opinion: '两单位入库，一单位划伤报废',
  });
  assert.equal(receipt.accepted, 2);
  const floor = app.read();
  assert.equal(floor.lots['B-21'].returned, 2);
  assert.deepEqual({...amounts(floor.lots['B-21'])},
    {received: 18, consumed: 4, returned: 2, reserved: 0, available: 16});
  const record = floor.orders[orderId].attempts[0].returns[0];
  assert.equal(record.status, 'approved');
  assert.equal(record.verification.decision, 'partial');
  assert.equal(record.verification.accepted, 2);
  const summary = trace(floor, orderId).attempts[0].returnSummary;
  assert.deepEqual([summary.declared, summary.approved, summary.pending, summary.netConsumed,
    summary.remaining], [3, 2, 0, 2, 2]);
  assert.doesNotThrow(() => checkFloor(floor));
  // 新申报仍须严格小于尚未退回的耗用量 2：报 2 拒绝，报 1 可提交
  assert.throws(() => app.next('declare', {
    attemptId: orderId + '/1', quantity: 2, operator: '台班一', condition: '余料',
  }), {code: 'invalid_input'});
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 1, operator: '台班一', condition: '剩余一单位',
  });
  assert.equal(trace(app.read(), orderId).attempts[0].returnSummary.pending, 1);
});

test('整单驳回不回补库存，解决待核后允许按余量重新申报', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 2, operator: '台班一', condition: '自判可复用',
  });
  app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'reject',
    keeper: '仓管甲', opinion: '受潮报废，不得入库',
  });
  const rejectedFloor = app.read();
  assert.equal(rejectedFloor.lots['B-21'].returned, 0);
  assert.deepEqual({...amounts(rejectedFloor.lots['B-21'])},
    {received: 18, consumed: 4, returned: 0, reserved: 0, available: 14});
  assert.equal(returnsView(rejectedFloor).items[0].status, 'rejected');
  // 驳回不占用可退额度，可重新申报（仍须严格小于尚未退回的耗用量 4）
  const second = app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '重新分拣后的余料',
  });
  assert.equal(second.returnId, 'R-0002');
  app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0002', decision: 'approve',
    keeper: '仓管乙', opinion: '复检合格',
  });
  const floor = app.read();
  assert.equal(floor.lots['B-21'].returned, 3);
  assert.equal(amounts(floor.lots['B-21']).available, 17);
  assert.doesNotThrow(() => checkFloor(floor));
});

test('核验输入边界：结论非法、部分核准缺数或越界、重复核验均拒绝', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '余料',
  });
  const verifyBase = {attemptId: orderId + '/1', returnId: 'R-0001', keeper: '仓管甲', opinion: '意见'};
  assert.throws(() => app.next('verify', {...verifyBase, decision: 'unknown'}), {code: 'invalid_input'});
  assert.throws(() => app.next('verify', {...verifyBase, decision: 'partial'}), {code: 'invalid_input'});
  assert.throws(() => app.next('verify', {...verifyBase, decision: 'partial', accepted: 3}),
    {code: 'invalid_input'});
  assert.throws(() => app.next('verify', {...verifyBase, decision: 'partial', accepted: 0}),
    {code: 'invalid_input'});
  assert.throws(() => app.next('verify', {...verifyBase, decision: 'approve', opinion: ' '}),
    {code: 'invalid_input'});
  assert.throws(() => app.next('verify', {
    ...verifyBase, returnId: 'R-9999', decision: 'approve',
  }), {code: 'not_found'});
  app.next('verify', {...verifyBase, decision: 'approve'});
  assert.throws(() => app.next('verify', {...verifyBase, decision: 'reject'}), {code: 'return_closed'});
});

test('同操作编号断线重提不重复回补库存，不同内容冲突优先报错', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '余料',
  });
  const envelope = {
    revision: app.read().revision, attemptId: orderId + '/1', returnId: 'R-0001',
    decision: 'partial', accepted: 2, keeper: '仓管甲', opinion: '部分入库',
  };
  const first = app.ledger.perform('verify', 'verify_net_01', envelope);
  assert.equal(first.replayed, false);
  const replay = app.ledger.perform('verify', 'verify_net_01', {...envelope});
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(app.read().lots['B-21'].returned, 2);
  assert.throws(() => app.ledger.perform('verify', 'verify_net_01', {...envelope, accepted: 1}),
    {code: 'operation_conflict'});
  assert.equal(app.read().lots['B-21'].returned, 2);
});

test('回补库存可立即用于本工单复做备料，复做后再申报与核验仍逐笔守恒', t => {
  const app = state(t);
  const orderId = failed(app); // B-21 毛耗 4，收 18
  // 把 B-21 可用压到 14；核准 3 后回到 17，足以再备 4
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '余料',
  });
  app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'approve',
    keeper: '仓管甲', opinion: '入库',
  });
  app.next('plan', {orderId, stationId: 'M-02', lotId: 'B-21'});
  const reservedFloor = app.read();
  assert.deepEqual({...amounts(reservedFloor.lots['B-21'])},
    {received: 18, consumed: 4, returned: 3, reserved: 4, available: 13});
  app.next('start', {orderId, operator: '第二班'});
  app.next('conclude', {orderId, outcome: 'failed', note: '再次堵头'});
  // 第二次试次毛耗再记 4，累计毛耗 8、退库 3
  assert.equal(app.read().lots['B-21'].consumed, 8);
  app.next('declare', {
    attemptId: orderId + '/2', quantity: 1, operator: '第二班', condition: '边角可回炉',
  });
  app.next('verify', {
    attemptId: orderId + '/2', returnId: 'R-0002', decision: 'approve',
    keeper: '仓管乙', opinion: '入库',
  });
  const floor = app.read();
  assert.deepEqual({...amounts(floor.lots['B-21'])},
    {received: 18, consumed: 8, returned: 4, reserved: 0, available: 14});
  assert.doesNotThrow(() => checkFloor(floor));
  const report = trace(floor, orderId);
  assert.equal(report.consumption, 8);
  assert.equal(report.approvedReturn, 4);
  assert.equal(report.netConsumption, 4);
});

test('退料台账视图按待核优先汇总，并记录核验人与意见', t => {
  const app = state(t);
  const first = failed(app, {title: '外壳甲'});
  const second = failed(app, {title: '外壳乙'});
  app.next('declare', {
    attemptId: first + '/1', quantity: 1, operator: '甲', condition: '料 A',
  });
  app.next('declare', {
    attemptId: second + '/1', quantity: 2, operator: '乙', condition: '料 B',
  });
  app.next('verify', {
    attemptId: first + '/1', returnId: 'R-0001', decision: 'reject',
    keeper: '仓管甲', opinion: '不可复用',
  });
  const view = returnsView(app.read());
  assert.equal(view.items.length, 2);
  assert.equal(view.items[0].status, 'pending'); // 待核排前
  assert.equal(view.items[0].id, 'R-0002');
  assert.equal(view.items[1].verification.opinion, '不可复用');
  assert.equal(view.items[1].verification.keeper, '仓管甲');
});

test('追溯 CSV 同时承载毛耗、待核、已核准与净耗，历史版次保持核准前数值', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '余料',
  });
  const pendingRevision = app.read().revision;
  const pendingCsv = traceCsv(trace(app.read(pendingRevision), orderId));
  assert.match(pendingCsv, /"待核退料","已核准退库","实际净耗"/u);
  assert.match(pendingCsv, new RegExp('"' + pendingRevision + '","S-001".*"3","0","4"$', 'mu'));
  app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'partial', accepted: 2,
    keeper: '仓管甲', opinion: '部分入库',
  });
  const latest = trace(app.read(), orderId);
  const latestCsv = traceCsv(latest);
  assert.match(latestCsv, new RegExp('"' + latest.revision + '","S-001".*"0","2","2"$', 'mu'));
  // 历史版 CSV 不随后续核验收尾改变
  assert.equal(traceCsv(trace(app.read(pendingRevision), orderId)), pendingCsv);
});

test('篡改退库回补或退料结构会被台账一致性检查拦截', t => {
  const app = state(t);
  const orderId = failed(app);
  app.next('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '台班一', condition: '余料',
  });
  app.next('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'partial', accepted: 2,
    keeper: '仓管甲', opinion: '部分入库',
  });
  const floor = app.read();
  assert.doesNotThrow(() => checkFloor(floor));
  floor.lots['B-21'].returned = 3;
  assert.throws(() => checkFloor(floor), /退库回补/u);
  floor.lots['B-21'].returned = 2;
  const record = floor.orders[orderId].attempts[0].returns[0];
  record.verification.accepted = 3;
  assert.throws(() => checkFloor(floor), /部分核准/u);
  record.verification.accepted = 2;
  record.quantity = 1;
  assert.throws(() => checkFloor(floor), /核准超过申报/u);
});
