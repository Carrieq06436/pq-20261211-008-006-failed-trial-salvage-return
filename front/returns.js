import {atRevision} from './api.js';
import {facts, field, form, input, node, select, table, title} from './dom.js';

const returnStates = {
  pending: '待仓管核验', approved: '已核准入库', rejected: '整单驳回',
};
const decisionLabels = {approve: '全部入库', partial: '部分入库', reject: '整单驳回'};

function verifyCard(item, send) {
  const submit = values => send('verify', {
    attemptId: item.attemptId,
    returnId: item.id,
    decision: values.decision,
    ...(values.decision === 'partial' ? {accepted: Number(values.accepted)} : {}),
    keeper: values.keeper,
    opinion: values.opinion,
  });
  const decision = select('decision', [
    {id: 'approve', name: '全部入库'},
    {id: 'partial', name: '部分入库（其余判不可复用损耗）'},
    {id: 'reject', name: '整单驳回'},
  ]);
  const accepted = input('accepted', {type: 'number', min: 1, max: item.quantity - 1, required: false});
  decision.addEventListener('change', () => {
    accepted.required = decision.value === 'partial';
  });
  return node('article', {class: 'subcard'},
    node('h3', {}, `${item.id} · ${item.lotName}`),
    facts([
      ['工单', `${item.orderId} ${item.orderTitle}`],
      ['试次', item.attemptId],
      ['申报数量', item.quantity],
      ['申报人', item.operator],
      ['余料状况', item.condition],
      ['申报时间', item.declaredAt.replace('T', ' ').slice(0, 16)],
    ]),
    form('提交核验结论', submit, [
      field('核验结论', decision),
      field('核准入库数量（仅部分入库填写）', accepted),
      field('核验人', input('keeper', {maxlength: 40})),
      field('核验意见', input('opinion', {maxlength: 200})),
    ]));
}

function closedCard(item) {
  const verification = item.verification;
  return node('article', {class: 'subcard'},
    node('h3', {}, `${item.id} · ${item.lotName} · ${returnStates[item.status]}`),
    facts([
      ['工单', item.orderId], ['试次', item.attemptId],
      ['申报数量', item.quantity],
      ['核验结论', decisionLabels[verification.decision]],
      ['核准入库', verification.accepted],
      ['核验人', verification.keeper],
      ['核验意见', verification.opinion],
    ]));
}

export async function render({revision, signal, send}) {
  const {items} = await atRevision('/api/returns', revision, signal);
  const pending = items.filter(item => item.status === 'pending');
  const closed = items.filter(item => item.status !== 'pending');
  return node('section', {class: 'card'},
    title('退料核验', `版次 ${revision} · 待核申报不回补库存，核准入库后才回补可用量。`),
    node('h3', {}, `待核验（${pending.length}）`),
    pending.length ? pending.map(item => verifyCard(item, send))
      : node('p', {class: 'empty'}, '暂无待仓管核验的退料申报'),
    node('h3', {}, `已办结（${closed.length}）`),
    closed.length ? table('已核验退料',
      ['退料单', '工单', '试次', '材料批', '申报', '结论', '入库', '核验人', '意见'],
      closed.map(item => [
        item.id, item.orderId, item.attemptId, item.lotId, item.quantity,
        decisionLabels[item.verification.decision], item.verification.accepted,
        item.verification.keeper, item.verification.opinion,
      ])) : node('p', {class: 'empty'}, '暂无已办结记录'));
}
