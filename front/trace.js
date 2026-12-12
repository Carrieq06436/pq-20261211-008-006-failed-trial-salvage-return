import {atRevision, orderPath} from './api.js';
import {button, facts, field, form, input, node, table, title} from './dom.js';

const outcomes = {
  reserved: '已备料', running: '试制中', checking: '待终检', failed: '试制失败',
  rejected: '终检退回', accepted: '待交接', delivered: '已交接', canceled: '已撤单',
};
const materialStates = {held: '已预留', consumed: '已耗用', released: '已归还'};
const stationStates = {started: '开始试制', released: '释放工位', paused: '暂停', reopened: '恢复'};
const returnStates = {
  pending: '待仓管核验', approved: '已核准入库', rejected: '整单驳回',
};
const verifyDecisions = {approve: '全部入库', partial: '部分入库', reject: '整单驳回'};

function returnRecords(attempt) {
  const records = attempt.returns ?? [];
  if (!records.length) return null;
  return node('div', {class: 'returns'},
    node('h4', {}, '余料退回记录'),
    node('ul', {class: 'compact'}, records.map(record =>
      node('li', {class: 'return-item'},
        node('p', {}, `${record.id} · 申报 ${record.quantity} · ${returnStates[record.status]}`),
        node('p', {class: 'muted'}, `${record.declaredAt.replace('T', ' ').slice(0, 16)} · ${record.operator} · ${record.condition}`),
        record.verification && node('p', {class: 'muted'},
          `核验：${verifyDecisions[record.verification.decision]} · 入库 ${record.verification.accepted} · ${record.verification.keeper} · ${record.verification.opinion}`)))));
}

function declarationForm(attempt, frozen, send) {
  const summary = attempt.returnSummary;
  if (frozen || !summary.eligible) return null;
  const max = summary.remaining - 1;
  return node('details', {class: 'create-card'},
    node('summary', {}, `申报余料退回（可退上限内 ${max} 单位）`),
    form('提交退料申报', values => send('declare', {
      attemptId: attempt.id,
      quantity: Number(values.quantity),
      operator: values.operator,
      condition: values.condition,
    }), [
      field('拟退回数量', input('quantity', {
        type: 'number', min: 1, max, required: true,
      })),
      field('申报操作员', input('operator', {maxlength: 40})),
      field('余料状况说明', input('condition', {maxlength: 200})),
    ]));
}

function attempts(items, frozen, send) {
  return items.map(attempt => node('li', {class: 'subcard'},
    node('h3', {}, attempt.id), facts([
      ['工位', attempt.stationId], ['结果', outcomes[attempt.status]],
      ['材料批', attempt.material.lotId], ['领用毛耗', attempt.material.quantity],
      ['材料状态', materialStates[attempt.material.status]], ['操作员', attempt.operator],
      ['待核退料', attempt.returnSummary.pending], ['已核准退库', attempt.returnSummary.approved],
      ['实际净耗', attempt.returnSummary.netConsumed],
      ['终检', attempt.inspection?.passed === true ? '合格' : attempt.inspection ? '不合格' : '—'],
      ['签收编号', attempt.handoff?.receipt],
    ]),
    returnRecords(attempt),
    declarationForm(attempt, frozen, send)));
}

function chronology(events) {
  return table('工单历史', ['时间', '事件', '试次', '说明'], events.map(event =>
    [event.at, event.label, event.attemptId ?? '—',
      event.note || event.reason || event.recipient || event.condition || '—']));
}

export async function render({revision, latest, signal, order, send, refreshTrace}) {
  const base = orderPath(order) + '/trace';
  const report = await atRevision(base, revision, signal);
  const frozen = revision !== latest;
  return node('section', {class: 'card'},
    title(report.order.title + ' · 追溯', '当前查看版次 ' + report.revision),
    facts([
      ['工单', order], ['试次', report.attempts.length],
      ['领用毛耗合计', report.consumption], ['待核退料', report.pendingReturn],
      ['已核准退库', report.approvedReturn], ['实际净耗合计', report.netConsumption],
    ]),
    node('div', {class: 'tools'},
      node('a', {class: 'download', href: base + '.csv?revision=' + report.revision}, '下载此版 CSV'),
      frozen && button('切换到最新版次', refreshTrace)),
    node('h3', {}, '试次记录'), node('ol', {class: 'records'}, attempts(report.attempts, frozen, send)),
    chronology(report.events),
    report.stationEvents.length > 0 && table('相关工位事件', ['工位', '时间', '事件', '说明'],
      report.stationEvents.map(event => [
        event.stationId, event.at, stationStates[event.kind], event.reason || event.attemptId || '—',
      ])));
}
