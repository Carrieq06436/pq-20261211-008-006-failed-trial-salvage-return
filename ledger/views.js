import {methods, phases} from '../workshop/catalog.js';
import {choices, inventory} from '../workshop/inventory.js';
import {assess, candidates} from '../workshop/stations.js';
import {dispatches} from '../workshop/custody.js';
import {returnableStatuses, returnSummary} from '../workshop/returns.js';
import {entry} from '../workshop/rules.js';

const actions = {
  draft: ['plan', 'cancel'],
  reserved: ['start', 'cancel'],
  running: ['conclude'],
  failed: ['plan', 'cancel'],
  checking: ['inspect'],
  accepted: ['handoff'],
  delivered: [],
  canceled: [],
};

function summary(order) {
  return {
    id: order.id,
    title: order.title,
    team: order.team,
    pieces: order.pieces,
    phase: order.phase,
    status: phases[order.phase],
    stationId: order.attempts.at(-1)?.stationId ?? null,
    attempts: order.attempts.length,
  };
}

export function board(state) {
  const orders = Object.values(state.orders).reverse();
  const counts = Object.fromEntries(Object.keys(phases).map(phase => [phase, 0]));
  for (const order of orders) counts[order.phase]++;
  return {
    revision: state.revision,
    methods: Object.values(methods).map(({id, title}) => ({id, title})),
    counts,
    orders: orders.map(summary),
    stations: Object.values(state.stations).map(({id, title, active, enabled}) => ({id, title, active, enabled})),
  };
}

export function detail(state, orderId) {
  const order = entry(state.orders, orderId, '工单');
  const method = methods[order.method];
  const attempt = order.attempts.at(-1) ?? null;
  const canPlan = actions[order.phase].includes('plan');
  const start = order.phase === 'reserved'
    ? assess(state.stations[attempt.stationId], method, order.pieces, true)
    : null;
  return {
    revision: state.revision,
    ...summary(order),
    method: method.title,
    actions: actions[order.phase],
    start,
    checks: method.checks,
    attempt: attempt ? attemptView(attempt) : null,
    stationOptions: canPlan ? candidates(state, method, order.pieces) : [],
    lotOptions: canPlan ? choices(state, method, order.pieces) : [],
  };
}

const eventLabels = {
  submitted: '提交',
  reserved: '材料预留',
  started: '开工扣料',
  made: '试制结束',
  failed: '试制失败',
  accepted: '终检通过',
  rejected: '终检退回',
  delivered: '确认交接',
  canceled: '撤单',
  return_declared: '余料退回申报',
  return_verified: '退料核验',
};

function attemptView(attempt) {
  const returns = returnSummary(attempt);
  return {
    ...attempt,
    returns: returns.records,
    returnSummary: {
      declared: returns.declared,
      pending: returns.pendingQuantity,
      approved: returns.approved,
      netConsumed: returns.netConsumed,
      remaining: returns.remaining,
      eligible: returnableStatuses.includes(attempt.status) &&
        attempt.material.status === 'consumed' &&
        returns.records.every(item => item.status !== 'pending') &&
        returns.remaining >= 2,
    },
  };
}

export function trace(state, orderId) {
  const order = entry(state.orders, orderId, '工单');
  const related = new Set(order.attempts.map(attempt => attempt.id));
  const stationEvents = Object.values(state.stations).flatMap(station =>
    station.history.filter(event => related.has(event.attemptId) || related.has(event.active))
      .map(event => ({stationId: station.id, ...event})));
  const attempts = order.attempts.map(attemptView);
  const sum = key => attempts.reduce((total, attempt) => total + attempt.returnSummary[key], 0);
  return {
    revision: state.revision,
    order: summary(order),
    attempts,
    events: order.history.map(event => ({...event, label: eventLabels[event.kind]})),
    stationEvents: stationEvents.sort((a, b) => a.at.localeCompare(b.at)),
    consumption: order.attempts.reduce((sumValue, attempt) =>
      sumValue + (attempt.material.status === 'consumed' ? attempt.material.quantity : 0), 0),
    pendingReturn: sum('pending'),
    approvedReturn: sum('approved'),
    netConsumption: sum('netConsumed'),
  };
}

export function stock(state) {
  return {revision: state.revision, lots: inventory(state)};
}

export function returns(state) {
  const items = [];
  for (const order of Object.values(state.orders)) {
    for (const attempt of order.attempts) {
      for (const record of attempt.returns ?? []) {
        items.push({
          id: record.id,
          orderId: order.id,
          orderTitle: order.title,
          attemptId: attempt.id,
          attemptStatus: attempt.status,
          lotId: record.lotId,
          lotName: state.lots[record.lotId]?.name ?? record.lotId,
          quantity: record.quantity,
          condition: record.condition,
          operator: record.operator,
          declaredAt: record.declaredAt,
          status: record.status,
          verification: record.verification ?? null,
        });
      }
    }
  }
  items.sort((a, b) => (a.status === 'pending' ? -1 : 1) || a.declaredAt.localeCompare(b.declaredAt));
  return {revision: state.revision, items};
}

export function transfers(state) {
  return {revision: state.revision, items: dispatches(state)};
}

function csvCell(value) {
  let cell = String(value ?? '');
  if (/^[=+\-@\t\r\n]/u.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

export function traceCsv(report) {
  const header = ['版次', '工单', '样机', '尝试', '工位', '材料批', '数量', '材料状态', '结果', '检验员',
    '签收编号', '待核退料', '已核准退库', '实际净耗'];
  const rows = report.attempts.map(attempt => [
    report.revision, report.order.id, report.order.title, attempt.id, attempt.stationId,
    attempt.material.lotId, attempt.material.quantity, attempt.material.status,
    attempt.status, attempt.inspection?.inspector, attempt.handoff?.receipt,
    attempt.returnSummary.pending, attempt.returnSummary.approved, attempt.returnSummary.netConsumed,
  ]);
  return [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
