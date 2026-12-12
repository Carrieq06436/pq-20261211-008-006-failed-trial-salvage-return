import {atRevision} from './api.js';
import {node, table, title} from './dom.js';

const materialLabels = {board: '板材', filament: '成型材'};

function reservationList(lot) {
  if (!lot.reservations.length) return '—';
  return node('ul', {class: 'compact'}, lot.reservations.map(reservation =>
    node('li', {}, `${reservation.attempt} · ${reservation.quantity}`)));
}

export async function render({revision, signal}) {
  const {lots} = await atRevision('/api/stock', revision, signal);
  return node('section', {class: 'card'},
    title('材料台账', `版次 ${revision} · 待核退料不回补可用量，已核准退库回补后可再备料。`),
    table('材料余额', ['材料批', '规格', '收料', '预留', '领用毛耗', '待核退料', '已核准退库',
      '实际净耗', '可用', '预留明细'],
      lots.map(lot => [
        lot.name, materialLabels[lot.material], lot.received,
        lot.reserved, lot.consumed, lot.pendingReturn, lot.returned,
        lot.netConsumed, lot.available, reservationList(lot),
      ])));
}
