import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {openLedger} from '../ledger/store.js';
import {workshopServer} from '../ledger/http.js';
import {loadManifest} from './build.js';
import {journey} from './journey.js';
import {cpuRate, handset, meter, network} from './measure.js';

async function compare(browser, variant, manifest) {
  let elapsedTicks = 0;
  const ledger = openLedger(':memory:', () => new Date(Date.UTC(2026, 11, 11, 2, 0, elapsedTicks++)));
  const server = workshopServer(ledger, resolve('dist', variant));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({...handset, baseURL: host});
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    const stats = await meter(context, page, manifest.chunks);
    const result = await journey(page, host, stage => stats.capture(stage));
    const measured = await stats.finish();
    return {variant, result, ...measured};
  } finally {
    await context.close();
    const stopped = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await stopped;
    ledger.close();
  }
}

function names(checkpoint) {
  return checkpoint.js.map(entry => entry.feature).sort();
}

function assertSplit(single, split) {
  const [fullStart, fullCommon, ...fullOther] = single.stages;
  const [splitStart, splitCommon, trace, returns, handoff, materials, last] = split.stages;
  assert.deepEqual(names(fullStart), ['entry.js']);
  assert.deepEqual(names(splitStart), ['entry.js']);
  assert.ok(splitStart.jsBodyBytes < fullStart.jsBodyBytes * 0.82,
    '拆包首屏解码脚本应至少减少 18%');
  assert.ok(splitStart.jsWireBytes <= 16800, '拆包冷启动首屏 JS 传输字节不得超过 16800');
  assert.ok(splitStart.jsWireBytes < fullStart.jsWireBytes, '首屏传输字节应减少');
  assert.equal(fullCommon.js.length, 0);
  assert.equal(splitCommon.js.length, 0);
  assert.ok(fullOther.every(checkpoint => checkpoint.js.length === 0));
  assert.ok(names(trace).includes('trace.js'), '追溯代码须到打开追溯时加载');
  assert.ok(names(returns).includes('returns.js'), '退料核验代码须到打开核验时加载');
  assert.ok(names(handoff).includes('handoffs.js'), '交接代码须到打开交接时加载');
  assert.ok(names(materials).includes('materials.js'), '材料代码须到打开材料时加载');
  assert.equal(last.js.length, 0, '相同页面再次打开无需加载代码');
  for (const checkpoint of split.stages) {
    assert.ok(checkpoint.unexpectedLayoutShift <= 0.02,
      checkpoint.stage + ' 累计意外布局偏移不得超过 0.02');
  }
}

const manifest = await loadManifest();
const executablePath = process.env.WORKSHOP_CHROMIUM ?? chromium.executablePath();
assert.ok(existsSync(executablePath), '预装 Chromium 不存在');
const browser = await chromium.launch({executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage']});
try {
  const results = [];
  for (const variant of ['single', 'split']) {
    results.push(await compare(browser, variant, manifest[variant]));
  }
  const [single, split] = results;
  assert.deepEqual(split.result, single.result, '整包和拆包办理及同版导出结果不同');
  assertSplit(single, split);
  const {report, prior, lots} = split.result;
  console.log(JSON.stringify({
    browser: browser.version(),
    viewport: handset.viewport,
    network,
    cpuRate,
    measured: results.map(({variant, stages, executed}) => ({variant, stages, executed})),
    business: {
      order: report.order.id, phase: report.order.phase, revision: report.revision,
      attempts: report.attempts.map(item => ({id: item.id, status: item.status, lot: item.material.lotId})),
      historic: {revision: prior.revision, phase: prior.order.phase},
      materials: lots.slice(0, 2),
    },
  }, null, 2));
} finally {
  await browser.close();
}
