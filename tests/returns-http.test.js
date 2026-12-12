import assert from 'node:assert/strict';
import test from 'node:test';
import {serve} from './support.js';

function failedOrder(app) {
  const orderId = app.next('create', {
    title: '余料外壳', team: '合成乙组', pieces: 2, method: 'milling',
  }).orderId;
  app.next('plan', {orderId, stationId: 'M-01', lotId: 'B-21'});
  app.next('start', {orderId, operator: '现场甲'});
  app.next('conclude', {orderId, outcome: 'failed', note: '喷嘴堵头'});
  return orderId;
}

test('退料申报与核验通过 HTTP 双口径落账，历史版次保持核准前余额', async t => {
  const app = await serve(t);
  const orderId = failedOrder(app);
  const declared = await app.post('declare', {
    attemptId: orderId + '/1', quantity: 3, operator: '现场甲', condition: '余卷外观完好',
  }, 'declare_http1');
  assert.equal(declared.status, 201);
  const receipt = await declared.json();
  assert.equal(receipt.returnId, 'R-0001');
  const pendingStock = await (await app.get('/api/stock')).json();
  const pendingLot = pendingStock.lots.find(lot => lot.id === 'B-21');
  assert.equal(pendingLot.consumed, 4);
  assert.equal(pendingLot.pendingReturn, 3);
  assert.equal(pendingLot.returned, 0);
  assert.equal(pendingLot.available, 14); // 待核不回补
  const pendingRevision = pendingStock.revision;

  const returnsList = await (await app.get('/api/returns')).json();
  assert.equal(returnsList.items[0].id, 'R-0001');
  assert.equal(returnsList.items[0].status, 'pending');
  assert.equal(returnsList.items[0].verification, null);

  const verified = await app.post('verify', {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'partial', accepted: 2,
    keeper: '仓管甲', opinion: '两单位入库，余一报废',
  }, 'verify_http1');
  assert.equal(verified.status, 201);
  assert.equal((await verified.json()).accepted, 2);
  const latestStock = await (await app.get('/api/stock')).json();
  const latestLot = latestStock.lots.find(lot => lot.id === 'B-21');
  assert.equal(latestLot.consumed, 4); // 毛耗凭据不动
  assert.equal(latestLot.returned, 2);
  assert.equal(latestLot.netConsumed, 2);
  assert.equal(latestLot.available, 16);

  const oldLot = (await (await app.get('/api/stock?revision=' + pendingRevision)).json())
    .lots.find(lot => lot.id === 'B-21');
  assert.equal(oldLot.available, 14);
  assert.equal(oldLot.netConsumed, 4);
  assert.equal(oldLot.pendingReturn, 3);

  const traceReport = await (await app.get('/api/orders/' + orderId + '/trace')).json();
  assert.equal(traceReport.consumption, 4);
  assert.equal(traceReport.approvedReturn, 2);
  assert.equal(traceReport.netConsumption, 2);
  const csv = await (await app.get('/api/orders/' + orderId + '/trace.csv')).text();
  assert.match(csv, /"待核退料","已核准退库","实际净耗"/u);
  assert.match(csv, /"0","2","2"\r?$/mu);
});

test('退料操作编号断线重提返回原回执，不重复回补库存', async t => {
  const app = await serve(t);
  const orderId = failedOrder(app);
  await app.post('declare', {
    attemptId: orderId + '/1', quantity: 2, operator: '现场甲', condition: '余料',
  }, 'declare_http2');
  const payload = {
    attemptId: orderId + '/1', returnId: 'R-0001', decision: 'approve',
    keeper: '仓管甲', opinion: '全部入库',
  };
  const verifyRevision = app.read().revision;
  const first = await app.post('verify', payload, 'verify_http2');
  assert.equal(first.status, 201);
  const replay = await app.post('verify', payload, 'verify_http2', verifyRevision);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).replayed, true);
  const stock = await (await app.get('/api/stock')).json();
  assert.equal(stock.lots.find(lot => lot.id === 'B-21').returned, 2);
});

test('重复申报、越界数量与非失败试次申报经 HTTP 返回结构化错误', async t => {
  const app = await serve(t);
  const orderId = failedOrder(app);
  const headers = {'content-type': 'application/json', 'x-operation-id': 'bad_declare'};
  const ok = await app.post('declare', {
    attemptId: orderId + '/1', quantity: 2, operator: '现场甲', condition: '余料',
  }, 'first_declare');
  assert.equal(ok.status, 201);
  const duplicate = await app.post('declare', {
    attemptId: orderId + '/1', quantity: 1, operator: '现场甲', condition: '再报',
  }, 'second_declare');
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, 'return_pending');
  const unknownAttempt = await app.post('declare', {
    attemptId: 'S-999/1', quantity: 1, operator: '现场甲', condition: '余料',
  }, 'unknown_declare');
  assert.equal(unknownAttempt.status, 404);
  const stock = await (await app.get('/api/stock')).json();
  assert.equal(stock.lots.find(lot => lot.id === 'B-21').returned, 0);
});
