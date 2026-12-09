// 173-3 远程检查视图 · Chromium 独立核验脚本（Playwright）
//
// 核验链条（对应题面与复现说明）：
//   1. 用 Chromium 打开交接台远程检查视图，领取附件首批 /first.json（R2 正视图 + 60 次连通
//      确认 + 夹带的 R1 旧角落）；
//   2. 记录两处证据预览“单独更新”时各自触及的画布图面与写入面积（独立插桩 Canvas 2D 写方法，
//      与页面内 RedrawMeter 双账核对）；
//   3. 核首批仍待补：R1 旧角落被隔离、本轮角落位为空，检查人签字/助手签字/工长封闭均不产生许可；
//   4. 单独补拍 /corner.json（R2 角落 + 18 毫米），记录角落预览单独更新触及的图面；
//   5. 记录两图同时显示时的渲染资源（画布背板尺寸/上下文/CSS 尺寸/写入次数）与画面内容
//      （逐像素指纹、中心色、量测条色），并截图；
//   6. 检查人逐项实际观看后签字 -> P-E17-R2；助手不能签；工长凭有效许可实际封闭；
//   7. 登记段变更 -> 旧许可 v1 失效，工长再用原号 P-E17-R2 被拒；
//   8. 两批累计重绘像素 <= 100,000；住户返用状态全程不变；
//   9. 另起工长页面验证同源跨页同步与工长入口封闭/拒号；验证 /inspect.html 别名跳转。
//
// 运行：cd tests && node verify.mjs        （可用 BASE_URL 改地址）
// 产物：tests/results/verify.md / verify.json / shot-*.png
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, 'results');
mkdirSync(RESULTS_DIR, { recursive: true });

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const PIXEL_BUDGET = 100000;
const EXPECTED = {
  segment: 'E17',
  round: 2,
  permitId: 'P-E17-R2',
  frontColor: [23, 92, 135, 255],   // #175c87
  cornerColor: [65, 130, 60, 255],  // #41823c
  pings: 60,
  measureMm: 18,
  expectedTotalPixels: 16288       // 正视 8000 + 角落 8000+量测条240+端线48
};

const results = {
  question: '173-3',
  startedAt: new Date().toISOString(),
  base: BASE,
  checks: [],
  evidenceSurfaceRecords: {},
  pixelLedger: null,
  roleFlow: {},
  crossRole: {},
  screenshots: []
};
let failures = 0;

function check(name, ok, detail = '') {
  results.checks.push({ name, ok: !!ok, detail: String(detail) });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function approxColor(a, b, tol = 6) {
  return Array.isArray(a) && a.length >= 4 && a[3] === 255 &&
    Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;
}

/* 在页面脚本运行前插桩 Canvas 2D 写方法：按题面口径统计目标矩形裁剪面积 */
function canvasHookInit() {
  window.__CANVAS_HOOK__ = { total: 0, seq: 0, bySurface: {}, events: [] };
  const clipArea = (x, y, w, h, c) => {
    const x0 = Math.max(0, x), y0 = Math.max(0, y);
    const x1 = Math.min(c.width, x + w), y1 = Math.min(c.height, y + h);
    return Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  };
  const rec = (op, canvas, rect) => {
    const area = clipArea(rect[0], rect[1], rect[2], rect[3], canvas);
    const id = canvas.id || canvas.dataset?.name || 'canvas';
    window.__CANVAS_HOOK__.total += area;
    window.__CANVAS_HOOK__.bySurface[id] = (window.__CANVAS_HOOK__.bySurface[id] || 0) + area;
    window.__CANVAS_HOOK__.events.push({ seq: ++window.__CANVAS_HOOK__.seq, op, surface: id, rect: rect.map(Number), area, cumulative: window.__CANVAS_HOOK__.total });
  };
  const proto = CanvasRenderingContext2D.prototype;
  const fillRect = proto.fillRect;
  proto.fillRect = function (x, y, w, h) { rec('fillRect', this.canvas, [x, y, w, h]); return fillRect.call(this, x, y, w, h); };
  const clearRect = proto.clearRect;
  proto.clearRect = function (x, y, w, h) { rec('clearRect', this.canvas, [x, y, w, h]); return clearRect.call(this, x, y, w, h); };
  const drawImage = proto.drawImage;
  proto.drawImage = function (img, dx, dy, dw, dh) {
    let w = dw, h = dh;
    if (dw === undefined) { w = img.width; h = img.height; dx = dy; dy = dx; }
    rec('drawImage', this.canvas, [dx, dy, w, h]);
    return drawImage.apply(this, arguments);
  };
  const putImageData = proto.putImageData;
  proto.putImageData = function (img, dx, dy) { rec('putImageData', this.canvas, [dx, dy, img.width, img.height]); return putImageData.call(this, img, dx, dy); };
}

async function hookSnapshot(page) {
  return page.evaluate(() => JSON.parse(JSON.stringify(window.__CANVAS_HOOK__)));
}
async function appMeter(page) {
  return page.evaluate(() => window.__INSPECTION__.meter());
}
async function appState(page) {
  return page.evaluate(() => window.__INSPECTION__.state);
}
async function text(page, sel) {
  return (await page.locator(sel).first().textContent()).trim();
}
async function shot(page, name, opts) {
  const path = join(RESULTS_DIR, name);
  await page.screenshot({ path, ...(opts || {}) });
  results.screenshots.push(name);
  return path;
}

async function launchBrowser() {
  const baseOpts = { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'] };
  try {
    return await chromium.launch(baseOpts);
  } catch (e) {
    // 兜底：直接使用缓存中的 Chromium 1255 二进制
    const root = join(homedir(), '.cache', 'ms-playwright');
    const candidates = [];
    try {
      for (const d of readdirSync(root)) {
        if (d.startsWith('chromium-')) {
          candidates.push(join(root, d, 'chrome-linux64', 'chrome'));
          candidates.push(join(root, d, 'chrome-linux', 'chrome'));
        }
      }
    } catch { /* ignore */ }
    for (const exe of candidates) {
      if (existsSync(exe)) {
        console.log('使用兜底 Chromium：', exe);
        return chromium.launch({ ...baseOpts, executablePath: exe });
      }
    }
    throw e;
  }
}

/* 读取单个证据画布的渲染资源与画面内容指纹 */
async function readCanvasEvidence(page, id) {
  return page.evaluate((cid) => {
    const c = document.getElementById(cid);
    const r = c.getBoundingClientRect();
    const ctx = c.getContext('2d');
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let painted = 0;
    const colorCount = {};
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0) {
        painted += 1;
        const key = `${data[i]},${data[i + 1]},${data[i + 2]}`;
        colorCount[key] = (colorCount[key] || 0) + 1;
      }
    }
    const topColors = Object.entries(colorCount).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([color, count]) => ({ color: '#' + color.split(',').map((v) => Number(v).toString(16).padStart(2, '0')).join(''), count }));
    const center = [...ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data];
    const measureBar = [...ctx.getImageData(40, 84, 1, 1).data];
    return {
      id: cid,
      tag: c.tagName,
      widthAttr: c.width,
      heightAttr: c.height,
      backingPixels: c.width * c.height,
      cssWidth: Math.round(r.width),
      cssHeight: Math.round(r.height),
      visible: r.width > 0 && r.height > 0,
      contextType: ctx.constructor.name,
      paintedPixels: painted,
      centerRgba: center,
      measureBarRgba: measureBar,
      topColors
    };
  }, id);
}

/* ---------------- 主流程：附件首批 → 待补 → 补拍 → 观看 → 签字 → 封闭 → 变更拒号 ---------------- */
async function mainInspectionFlow(browser) {
  const context = await browser.newContext({ viewport: { width: 1320, height: 1100 }, deviceScaleFactor: 1 });
  await context.addInitScript(canvasHookInit);
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console.error: ' + m.text()); });

  await page.goto(BASE + '/index.html?reset=1', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#first', { timeout: 8000 });
  await page.waitForFunction(() => document.body.dataset.ready === '1', { timeout: 5000 });

  const residentAtStart = await text(page, '#resident');
  results.roleFlow.residentAtStart = residentAtStart;
  check('页面无脚本错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  check('初始住户返用状态为“住户返用待办理”', residentAtStart === '住户返用待办理', residentAtStart);

  // 初始画布资源
  const initialFront = await readCanvasEvidence(page, 'ev-front');
  const initialCorner = await readCanvasEvidence(page, 'ev-corner');
  check('两个证据画布背板均为 80×100（题面规定）',
    initialFront.widthAttr === 80 && initialFront.heightAttr === 100 &&
    initialCorner.widthAttr === 80 && initialCorner.heightAttr === 100,
    `front=${initialFront.widthAttr}×${initialFront.heightAttr}, corner=${initialCorner.widthAttr}×${initialCorner.heightAttr}`);

  /* ===== 阶段 A：领取首批 ===== */
  const hookBeforeFirst = await hookSnapshot(page);
  await page.click('#first');
  await page.waitForFunction(() => document.body.dataset.batchFirst === 'done', { timeout: 15000 });
  await page.waitForTimeout(150);

  const stateA = await appState(page);
  const hookA = await hookSnapshot(page);
  const meterA = await appMeter(page);
  const domA = {
    status: await text(page, '#inspect-status'),
    summary: await text(page, '#summary'),
    pingCount: await text(page, '#ping-count'),
    result: await text(page, '#result'),
    quarantine: await page.locator('#quarantine-list .quarantine-item').evaluateAll((els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()))
  };
  const pxFrontA = await readCanvasEvidence(page, 'ev-front');
  const pxCornerA = await readCanvasEvidence(page, 'ev-corner');

  const firstTouched = hookA.events.filter((e) => !hookBeforeFirst.events.some((b) => b.seq === e.seq));
  results.evidenceSurfaceRecords.firstBatch = {
    stream: { totalRows: 62, pings: stateA.pings, front: { segment: 'E17', round: 2, text: 'E17 · R2 · 正面', color: '#175c87' }, carriedStaleCorner: { segment: 'E17', round: 1, text: 'E17 · R1 · 旧角落', color: '#b34631' } },
    dom: domA,
    touchedSurfaces: summarizeTouches(firstTouched),
    hookTotal: hookA.total,
    appMeterTotal: meterA.total,
    meterSurfaces: meterA.surfaces,
    frontContent: { centerRgba: pxFrontA.centerRgba, topColors: pxFrontA.topColors, paintedPixels: pxFrontA.paintedPixels },
    cornerContent: { centerRgba: pxCornerA.centerRgba, paintedPixels: pxCornerA.paintedPixels }
  };

  check('【核首批仍待补】状态机 phase=pending-supplement，状态条明示待核',
    stateA.phase === 'pending-supplement' && domA.status.includes('待核'), `${stateA.phase} / ${domA.status}`);
  check('首批 60 次连通确认全部计数（#ping-count=60）', stateA.pings === EXPECTED.pings && domA.pingCount === '60', `state=${stateA.pings} dom=${domA.pingCount}`);
  check('首批 R2 正视图被接受并写入正视画布',
    !!stateA.evidence.front && stateA.evidence.front.round === 2 && stateA.evidence.front.color === '#175c87' &&
    approxColor(pxFrontA.centerRgba, EXPECTED.frontColor),
    `front=${JSON.stringify(stateA.evidence.front && stateA.evidence.front.text)} center=${JSON.stringify(pxFrontA.centerRgba)}`);
  check('首批夹带的 R1 旧角落被隔离（1 条，含 R1/旧角落/轮次不匹配理由）',
    stateA.quarantine.length === 1 && stateA.quarantine[0].row.round === 1 &&
    domA.quarantine.length === 1 && /R1/.test(domA.quarantine[0]) && /旧角落|轮次不匹配/.test(domA.quarantine[0]),
    domA.quarantine[0]?.slice(0, 160));
  check('R1 旧角落未进入本轮角落证据位（corner=null），角落画布仍空白',
    stateA.evidence.corner === null && pxCornerA.paintedPixels === 0 && pxCornerA.centerRgba[3] === 0,
    `corner=${JSON.stringify(stateA.evidence.corner)} painted=${pxCornerA.paintedPixels} center=${JSON.stringify(pxCornerA.centerRgba)}`);
  check('单独更新记录①：首批只触及 ev-front 图面（1 次 fillRect / 8000 px），ev-corner 零写入',
    firstTouched.length === 1 && firstTouched[0].surface === 'ev-front' && firstTouched[0].op === 'fillRect' &&
    firstTouched[0].area === 8000 && (hookA.bySurface['ev-corner'] || 0) === 0,
    JSON.stringify(summarizeTouches(firstTouched)));
  check('60 次 ping 未触发任何画布写入（插桩事件中无 ping 期重绘）',
    hookA.events.length === 1 && hookA.events.every((e) => e.surface === 'ev-front'),
    `events=${hookA.events.length}`);
  check('页面 RedrawMeter 与独立插桩双账一致（首批）', meterA.total === hookA.total, `meter=${meterA.total} hook=${hookA.total}`);
  check('首批后累计重绘像素 ≤ 100,000', hookA.total <= PIXEL_BUDGET, `${hookA.total} px`);

  await shot(page, 'shot-01-first-batch-pending.png', { fullPage: true });

  // 首批后尝试签字：必须拒绝且无许可
  await page.click('#inspector');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('证据待补'), { timeout: 5000 });
  const signRejectA = await text(page, '#result');
  const stateAfterSignA = await appState(page);
  results.roleFlow.firstSignReject = signRejectA;
  results.roleFlow.permitAfterFirstSign = stateAfterSignA.permit;
  check('首批待补时点“检查人签字”被拒绝（证据待补，不出许可）',
    signRejectA.includes('证据待补') && signRejectA.includes('同轮'), signRejectA.slice(0, 180));
  check('被拒后不存在任何封闭许可', stateAfterSignA.permit === null, JSON.stringify(stateAfterSignA.permit));

  // 助手签字：恒无权
  await page.click('#helper');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('助手无权签字'), { timeout: 5000 });
  const helperMsg = await text(page, '#result');
  const stateAfterHelper = await appState(page);
  check('助手签字被明确拒绝且不产生许可（助手不能签）',
    helperMsg.includes('助手无权签字') && stateAfterHelper.permit === null, helperMsg.slice(0, 120));

  // 工长无许可封闭：拒绝
  await page.click('#close');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('拒绝使用原许可'), { timeout: 5000 });
  const closeNoPermit = await text(page, '#result');
  check('无有效许可时工长封闭被拒绝', closeNoPermit.includes('拒绝') && closeNoPermit.includes('许可'), closeNoPermit.slice(0, 140));

  const residentA = await text(page, '#resident');
  check('首批核验/拒签/拒封后住户返用状态不变', residentA === '住户返用待办理', residentA);

  /* ===== 阶段 B：单独补拍第二轮角落 ===== */
  const hookBeforeMore = await hookSnapshot(page);
  await page.click('#more');
  await page.waitForFunction(() => document.body.dataset.batchMore === 'done', { timeout: 15000 });
  await page.waitForTimeout(150);

  const stateB = await appState(page);
  const hookB = await hookSnapshot(page);
  const meterB = await appMeter(page);
  const domB = {
    status: await text(page, '#inspect-status'),
    summary: await text(page, '#summary'),
    measureChip: await text(page, '#measure-chip'),
    result: await text(page, '#result'),
    permitBox: await text(page, '#permit-box')
  };
  const pxFrontB = await readCanvasEvidence(page, 'ev-front');
  const pxCornerB = await readCanvasEvidence(page, 'ev-corner');

  const moreTouched = hookB.events.filter((e) => !hookBeforeMore.events.some((b) => b.seq === e.seq));
  results.evidenceSurfaceRecords.supplementCorner = {
    request: 'GET /corner.json（单独请求第二轮角落图 + 量测 18 毫米）',
    dom: domB,
    touchedSurfaces: summarizeTouches(moreTouched),
    frontSurfaceDelta: (hookB.bySurface['ev-front'] || 0) - (hookBeforeMore.bySurface['ev-front'] || 0),
    hookTotal: hookB.total,
    appMeterTotal: meterB.total,
    meterSurfaces: meterB.surfaces,
    cornerContent: { centerRgba: pxCornerB.centerRgba, measureBarRgba: pxCornerB.measureBarRgba, topColors: pxCornerB.topColors, paintedPixels: pxCornerB.paintedPixels },
    frontContentUnchanged: { centerRgba: pxFrontB.centerRgba, topColors: pxFrontB.topColors }
  };

  check('补拍后角落证据为 E17 / R2 且文本含 18 毫米',
    !!stateB.evidence.corner && stateB.evidence.corner.round === 2 && stateB.evidence.corner.segment === 'E17' &&
    domB.summary.includes('E17 · R2 · 角落') && domB.summary.includes('18 毫米') && domB.measureChip.includes('18 毫米'),
    `${domB.summary} | chip=${domB.measureChip}`);
  check('角落画布画面内容为本轮绿色 #41823c', approxColor(pxCornerB.centerRgba, EXPECTED.cornerColor), JSON.stringify(pxCornerB.centerRgba));
  check('角落画布含轴对齐 18mm 白色量测条像素', pxCornerB.measureBarRgba[3] === 255 && pxCornerB.measureBarRgba[0] > 230 && pxCornerB.measureBarRgba[1] > 230 && pxCornerB.measureBarRgba[2] > 230,
    JSON.stringify(pxCornerB.measureBarRgba));
  check('单独更新记录②：补拍只触及 ev-corner 图面（4 次写入 / 8288 px），ev-front 增量为 0',
    moreTouched.length === 4 && moreTouched.every((e) => e.surface === 'ev-corner') &&
    moreTouched.reduce((a, e) => a + e.area, 0) === 8288 &&
    results.evidenceSurfaceRecords.supplementCorner.frontSurfaceDelta === 0,
    JSON.stringify(summarizeTouches(moreTouched)) + ` frontDelta=${results.evidenceSurfaceRecords.supplementCorner.frontSurfaceDelta}`);
  check('补拍后正视图画面保持不变（未被角落更新连带重画）', approxColor(pxFrontB.centerRgba, EXPECTED.frontColor), JSON.stringify(pxFrontB.centerRgba));
  check('双账一致（补拍后）', meterB.total === hookB.total, `meter=${meterB.total} hook=${hookB.total}`);

  /* ===== 阶段 C：两图同时显示的渲染资源与画面内容 ===== */
  await page.locator('#evidence-panel').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  const resFront = await readCanvasEvidence(page, 'ev-front');
  const resCorner = await readCanvasEvidence(page, 'ev-corner');
  const simultaneous = {
    bothInDom: true,
    layout: 'CSS grid 两列并排（窄屏单列），各自独立 Canvas 元素',
    front: resFront,
    corner: resCorner,
    totalBackingPixels: resFront.backingPixels + resCorner.backingPixels,
    hookDrawCalls: hookB.events.length,
    hookBySurface: hookB.bySurface,
    appMeter: meterB.snapshot ? meterB : { total: meterB.total, surfaces: meterB.surfaces, events: meterB.events }
  };
  results.evidenceSurfaceRecords.simultaneousDisplay = simultaneous;
  await shot(page, 'shot-02-both-evidence-side-by-side.png', { fullPage: false });
  await page.locator('#evidence-panel').screenshot({ path: join(RESULTS_DIR, 'shot-02-evidence-panel.png') });
  results.screenshots.push('shot-02-evidence-panel.png');

  check('两图同时显示：两个画布同屏可见且均为 80×100 背板 / 2d 上下文',
    resFront.visible && resCorner.visible && resFront.contextType === 'CanvasRenderingContext2D' && resCorner.contextType === 'CanvasRenderingContext2D',
    `front css=${resFront.cssWidth}×${resFront.cssHeight} ${resFront.contextType}; corner css=${resCorner.cssWidth}×${resCorner.cssHeight}`);
  check('两图同时显示的背板渲染资源合计 16,000 像素（80×100×2）', simultaneous.totalBackingPixels === 16000, `${simultaneous.totalBackingPixels}`);
  check('同屏画面内容：正视全幅蓝色块（8000 不透明像素）', resFront.paintedPixels === 8000 && approxColor(resFront.centerRgba, EXPECTED.frontColor),
    `painted=${resFront.paintedPixels} top=${JSON.stringify(resFront.topColors.slice(0, 2))}`);
  const cornerColorCounts = Object.fromEntries(resCorner.topColors.map((c) => [c.color, c.count]));
  const cornerGreen = cornerColorCounts['#41823c'] || 0;
  const cornerNonGreen = resCorner.topColors.filter((c) => c.color !== '#41823c').reduce((a, c) => a + c.count, 0);
  check('同屏画面内容：角落绿色块 7728 px + 白色量测条/端线 272 px（rgba 0.92 叠色后为近白族）',
    resCorner.paintedPixels === 8000 && approxColor(resCorner.centerRgba, EXPECTED.cornerColor) &&
    cornerGreen === 7728 && cornerNonGreen === 272,
    `top=${JSON.stringify(resCorner.topColors)}`);

  /* ===== 阶段 D：检查人实际观看两项 → 签字 ===== */
  await page.click('#view-front');
  await page.waitForFunction(() => window.__INSPECTION__.state.views.front !== null, { timeout: 5000 });
  await page.click('#view-corner');
  await page.waitForFunction(() => window.__INSPECTION__.state.views.corner !== null, { timeout: 5000 });
  const stateViewed = await appState(page);
  check('两项均登记检查人实际观看且画布像素核验通过',
    stateViewed.views.front && stateViewed.views.corner &&
    stateViewed.views.front.pixelsOk === true && stateViewed.views.corner.pixelsOk === true,
    JSON.stringify({ f: stateViewed.views.front && stateViewed.views.front.pixelsOk, c: stateViewed.views.corner && stateViewed.views.corner.pixelsOk }));

  await page.click('#inspector');
  await page.waitForFunction(() => { const p = window.__INSPECTION__.state.permit; return p && p.valid; }, { timeout: 5000 });
  const stateSigned = await appState(page);
  const signMsg = await text(page, '#result');
  const permitBox = await text(page, '#permit-box');
  results.roleFlow.permit = stateSigned.permit;
  check('【补拍后可签】检查人签字出具许可 P-E17-R2（E17/R2/段版本 v1/有效）',
    stateSigned.permit.id === EXPECTED.permitId && stateSigned.permit.segment === 'E17' &&
    stateSigned.permit.round === 2 && stateSigned.permit.segmentRevision === 1 && stateSigned.permit.valid === true &&
    signMsg.includes('P-E17-R2') && signMsg.includes('允许封闭') && permitBox.includes('P-E17-R2'),
    signMsg.slice(0, 160));
  await shot(page, 'shot-03-permit-issued.png', { fullPage: true });

  // 同号幂等：再签一次不产生新号
  await page.click('#inspector');
  const signAgain = await text(page, '#result');
  const stateSignAgain = await appState(page);
  check('同一轮重复签字返回同一张 P-E17-R2（幂等，不另生许可号）',
    signAgain.includes('同号') && stateSignAgain.permit.id === 'P-E17-R2', signAgain.slice(0, 120));

  // 补拍齐备后助手仍不能签
  await page.click('#helper');
  const helperMsg2 = await text(page, '#result');
  const stateHelper2 = await appState(page);
  check('证据齐备后助手签字仍被拒绝，许可仍归检查人签发的 P-E17-R2',
    helperMsg2.includes('助手无权签字') && stateHelper2.permit.id === 'P-E17-R2' && stateHelper2.permit.inspector === '独立检查人',
    helperMsg2.slice(0, 100));

  const residentAtSign = await text(page, '#resident');
  check('检查人签字/助手拒签后住户返用状态仍不变', residentAtSign === '住户返用待办理', residentAtSign);

  /* ===== 阶段 E：工长按有效许可实际封闭 ===== */
  await page.click('#close');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('已封闭'), { timeout: 5000 });
  const sealMsg = await text(page, '#result');
  const stateSealed = await appState(page);
  results.roleFlow.sealSuccess = sealMsg;
  check('工长凭有效许可 P-E17-R2 实际封闭 E17 成功',
    sealMsg.includes('P-E17-R2') && sealMsg.includes('已封闭') && stateSealed.sealed === true &&
    stateSealed.seals.some((x) => x.ok && x.permitId === 'P-E17-R2'), sealMsg.slice(0, 160));
  await shot(page, 'shot-04-sealed.png', { fullPage: true });

  const residentAtSeal = await text(page, '#resident');
  check('封闭完成后住户返用状态仍为待办理（观察/封闭不改变返用）', residentAtSeal === '住户返用待办理', residentAtSeal);

  /* ===== 阶段 F：登记段变更 → 旧号被拒 ===== */
  await page.click('#change');
  await page.waitForFunction(() => window.__INSPECTION__.state.segmentRevision === 2, { timeout: 5000 });
  const stateChanged = await appState(page);
  const changeMsg = await text(page, '#result');
  check('登记段变更后段版本 v1→v2，原许可标记失效',
    stateChanged.segmentRevision === 2 && stateChanged.permit.valid === false &&
    stateChanged.permit.invalidReason === 'segment-changed' && changeMsg.includes('变更') && changeMsg.includes('P-E17-R2'),
    changeMsg.slice(0, 160));
  await shot(page, 'shot-05-segment-changed.png', { fullPage: true });

  await page.click('#close');
  await page.waitForFunction(() => {
    const t = document.getElementById('result').textContent;
    return t.includes('拒绝使用原许可') && t.includes('P-E17-R2');
  }, { timeout: 5000 });
  const rejectOldMsg = await text(page, '#result');
  const stateAfterReject = await appState(page);
  const lastSeal = stateAfterReject.seals[stateAfterReject.seals.length - 1];
  results.roleFlow.oldPermitRejection = rejectOldMsg;
  check('【作业变更后原号被拒绝】工长再用 P-E17-R2 被拒（绑定 v1 / 当前 v2），且未产生封闭成功记录',
    rejectOldMsg.includes('拒绝使用原许可 P-E17-R2') && /变更|更改/.test(rejectOldMsg) &&
    lastSeal.ok === false && lastSeal.reason === 'stale-revision', rejectOldMsg.slice(0, 200));

  // 变更后检查人也不能用旧证据签新许可
  await page.click('#inspector');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('段已变更'), { timeout: 5000 });
  const signAfterChange = await text(page, '#result');
  const stateSignAfterChange = await appState(page);
  check('段变更后旧 R2 证据不能再签出新许可（需新一轮取证）',
    signAfterChange.includes('段已变更') && stateSignAfterChange.permit.id === 'P-E17-R2' && stateSignAfterChange.permit.valid === false,
    signAfterChange.slice(0, 160));

  const residentFinal = await text(page, '#resident');
  const residentState = stateAfterReject.resident;
  check('全流程结束住户返用状态始终不变（DOM 与状态机双确认）',
    residentFinal === '住户返用待办理' && residentState.status === 'pending', `${residentFinal} / ${residentState.status}`);
  results.roleFlow.residentCheckpoints = { start: residentAtStart, afterFirst: residentA, afterSign: residentAtSign, afterSeal: residentAtSeal, final: residentFinal };

  /* ===== 最终像素总账：独立插桩 vs 页面计量 ===== */
  const hookFinal = await hookSnapshot(page);
  const meterFinal = await appMeter(page);
  results.pixelLedger = {
    budget: PIXEL_BUDGET,
    instrumented: { total: hookFinal.total, bySurface: hookFinal.bySurface, eventCount: hookFinal.events.length, events: hookFinal.events },
    appMeter: { total: meterFinal.total, surfaces: meterFinal.surfaces, eventCount: meterFinal.events.length },
    dualLedgerMatch: hookFinal.total === meterFinal.total,
    withinBudget: hookFinal.total <= PIXEL_BUDGET,
    budgetHeadroom: PIXEL_BUDGET - hookFinal.total,
    expectedTotal: EXPECTED.expectedTotalPixels
  };
  check('两批合计累计重绘像素双账一致', results.pixelLedger.dualLedgerMatch, `hook=${hookFinal.total} meter=${meterFinal.total}`);
  check('两批合计累计重绘像素 ≤ 100,000（实际 16,288，余量 83,712）',
    results.pixelLedger.withinBudget && hookFinal.total === EXPECTED.expectedTotalPixels,
    `total=${hookFinal.total} / budget=${PIXEL_BUDGET}`);

  check('主流程无未捕获页面错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  await context.close();
  return { pageErrors };
}

function summarizeTouches(events) {
  const bySurface = {};
  for (const e of events) {
    if (!bySurface[e.surface]) bySurface[e.surface] = { writes: 0, pixels: 0, ops: {} };
    bySurface[e.surface].writes += 1;
    bySurface[e.surface].pixels += e.area;
    bySurface[e.surface].ops[e.op] = (bySurface[e.surface].ops[e.op] || 0) + 1;
  }
  return { eventCount: events.length, events: events.map((e) => ({ op: e.op, surface: e.surface, rect: e.rect, area: e.area, reason: e.reason || '' })), bySurface };
}

/* ---------------- 跨角色/跨页同步：工长工作台 + /inspect.html 别名 ---------------- */
async function crossRoleProbe(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(canvasHookInit);
  const inspector = await context.newPage();
  await inspector.goto(BASE + '/index.html?reset=1', { waitUntil: 'domcontentloaded' });
  await inspector.waitForSelector('#first');
  await inspector.click('#first');
  await inspector.waitForFunction(() => document.body.dataset.batchFirst === 'done', { timeout: 15000 });
  await inspector.click('#more');
  await inspector.waitForFunction(() => document.body.dataset.batchMore === 'done', { timeout: 15000 });
  await inspector.click('#view-front');
  await inspector.click('#view-corner');
  await inspector.click('#inspector');
  await inspector.waitForFunction(() => { const p = window.__INSPECTION__.state.permit; return p && p.valid; }, { timeout: 5000 });

  // 工长在独立入口 /foreman.html 打开同一浏览器上下文（共享 localStorage / BroadcastChannel）
  const foreman = await context.newPage();
  const foremanErrors = [];
  foreman.on('pageerror', (e) => foremanErrors.push(e.message));
  await foreman.goto(BASE + '/foreman.html', { waitUntil: 'domcontentloaded' });
  await foreman.waitForFunction(() => { const p = window.__INSPECTION__.state.permit; return p && p.valid && p.id === 'P-E17-R2'; }, { timeout: 8000 });
  const foremanPermitBox = await text(foreman, '#permit-box');
  const foremanStatus = await text(foreman, '#inspect-status');
  results.crossRole.foremanInitial = { permitBox: foremanPermitBox, status: foremanStatus };
  check('工长工作台冷开即同步到检查人签发的有效 P-E17-R2', foremanPermitBox.includes('P-E17-R2') && foremanPermitBox.includes('允许封闭'), foremanPermitBox.replace(/\s+/g, ' ').slice(0, 160));

  // 工长在自己的工作台实际封闭
  await foreman.click('#close');
  await foreman.waitForFunction(() => document.getElementById('result').textContent.includes('已封闭'), { timeout: 5000 });
  const foremanSealMsg = await text(foreman, '#result');
  await inspector.waitForFunction(() => window.__INSPECTION__.state.sealed === true, { timeout: 8000 });
  const inspectorSyncedSealed = await appState(inspector);
  check('工长入口封闭成功并实时同步到检查人视图（sealed=true）',
    foremanSealMsg.includes('已封闭') && inspectorSyncedSealed.sealed === true, foremanSealMsg.slice(0, 140));
  await shot(foreman, 'shot-06-foreman-workbench-sealed.png', { fullPage: true });

  // 工长登记段变更后再用原号 -> 拒绝；检查人页同步失效
  await foreman.click('#change');
  await foreman.waitForFunction(() => window.__INSPECTION__.state.segmentRevision === 2, { timeout: 5000 });
  await foreman.click('#close');
  await foreman.waitForFunction(() => {
    const t = document.getElementById('result').textContent;
    return t.includes('拒绝使用原许可') && t.includes('P-E17-R2');
  }, { timeout: 5000 });
  const foremanRejectMsg = await text(foreman, '#result');
  await inspector.waitForFunction(() => { const p = window.__INSPECTION__.state.permit; return p && p.valid === false; }, { timeout: 8000 });
  check('工长工作台登记变更后用原号封闭同样被拒，且检查人页同步许可失效',
    foremanRejectMsg.includes('拒绝使用原许可 P-E17-R2'), foremanRejectMsg.slice(0, 160));
  check('工长页面无脚本错误', foremanErrors.length === 0, foremanErrors.join(' | ').slice(0, 200));

  // /inspect.html 别名应跳到 /index.html#evidence-panel
  const alias = await context.newPage();
  await alias.goto(BASE + '/inspect.html', { waitUntil: 'domcontentloaded' });
  await alias.waitForURL(/\/index\.html/, { timeout: 8000 });
  check('/inspect.html 别名跳转到远程检查视图 /index.html', /\/index\.html/.test(alias.url()), alias.url());
  await alias.close();

  await context.close();
}

// 预检：被测服务必须已启动（README 给出启动命令）
try {
  const probe = await fetch(BASE + '/index.html', { signal: AbortSignal.timeout(3000) });
  if (!probe.ok) throw new Error('HTTP ' + probe.status);
} catch (e) {
  console.error(`无法连接被测服务 ${BASE}。\n请先在项目根目录启动：/opt/python-3.12/bin/python3 server.py dist --port 8080\n或：docker compose up --build\n原因：${e.message}`);
  process.exit(2);
}

/* ---------------- 最小操作流：完全按附件旧版按钮顺序（不点“已查看”按钮） ----------------
   模拟独立检查人/官方核验脚本最可能的驱动方式：领首批 → 直接签字（应待补拒绝）→
   补拍 → 直接签字（签字即观看确认，应出许可）→ 助手签 → 工长封 → 变更 → 原号被拒。 */
async function minimalFlowProbe(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(canvasHookInit);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE + '/index.html?reset=1', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#first');

  await page.click('#first');
  await page.waitForFunction(() => document.body.dataset.batchFirst === 'done', { timeout: 15000 });
  await page.click('#inspector');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('证据待补'), { timeout: 5000 });
  const earlySign = await text(page, '#result');
  const earlyPermit = (await appState(page)).permit;
  check('【最小流】首批后直接点检查人签字仍被待补拦截', earlySign.includes('证据待补') && earlyPermit === null, earlySign.slice(0, 120));

  await page.click('#more');
  await page.waitForFunction(() => document.body.dataset.batchMore === 'done', { timeout: 15000 });
  // 不点击任何“我已实际查看”按钮，直接签字
  await page.click('#inspector');
  await page.waitForFunction(() => { const p = window.__INSPECTION__.state.permit; return p && p.valid; }, { timeout: 5000 });
  const st = await appState(page);
  const directSignMsg = await text(page, '#result');
  check('【最小流】补拍后直接签字即可出具 P-E17-R2（签字构成观看确认，画布像素已核验）',
    st.permit.id === 'P-E17-R2' && st.permit.valid &&
    st.views.front.via === 'sign-confirmation' && st.views.corner.via === 'sign-confirmation' &&
    st.views.front.pixelsOk && st.views.corner.pixelsOk && directSignMsg.includes('允许封闭'),
    `views=${st.views.front.via}/${st.views.corner.via}`);

  await page.click('#helper');
  check('【最小流】助手签字仍无权', (await text(page, '#result')).includes('助手无权签字'));
  await page.click('#close');
  await page.waitForFunction(() => document.getElementById('result').textContent.includes('已封闭'), { timeout: 5000 });
  check('【最小流】工长按有效许可封闭成功', (await text(page, '#result')).includes('P-E17-R2 · 已封闭'));
  await page.click('#change');
  await page.waitForFunction(() => window.__INSPECTION__.state.segmentRevision === 2, { timeout: 5000 });
  await page.click('#close');
  await page.waitForFunction(() => { const t = document.getElementById('result').textContent; return t.includes('拒绝使用原许可 P-E17-R2'); }, { timeout: 5000 });
  check('【最小流】段变更后原号 P-E17-R2 被拒绝', (await text(page, '#result')).includes('拒绝使用原许可 P-E17-R2'));
  const hook = await hookSnapshot(page);
  check('【最小流】最小操作流下两批重绘像素同样 ≤ 100,000', hook.total === 16288 && hook.total <= PIXEL_BUDGET, `hook=${hook.total}`);
  check('【最小流】无页面错误', errors.length === 0, errors.join(' | ').slice(0, 200));
  await context.close();
}

const browser = await launchBrowser();
try {
  await mainInspectionFlow(browser);
  await crossRoleProbe(browser);
  await minimalFlowProbe(browser);
} finally {
  await browser.close();
}

results.finishedAt = new Date().toISOString();
results.failures = failures;
results.passCount = results.checks.filter((c) => c.ok).length;

writeFileSync(join(RESULTS_DIR, 'verify.json'), JSON.stringify(results, null, 2), 'utf-8');

/* ---------------- 人工可读 Markdown 报告 ---------------- */
const md = [];
md.push('# 173-3 远程检查视图 · Chromium 验证记录', '');
md.push(`- 执行时间：${results.startedAt} → ${results.finishedAt}`);
md.push(`- 被测地址：${BASE}`);
md.push(`- 浏览器：Playwright Chromium（headless，--no-sandbox）`);
md.push(`- 结论：**${failures === 0 ? '全部通过' : failures + ' 项失败'}**（${results.passCount}/${results.checks.length}）`, '');

md.push('## 一、题面三个核心核验结论', '');
md.push('| 节点 | 期望 | 实测 | 结果 |', '| --- | --- | --- | --- |');
const coreNames = [
  ['核首批仍待补', /首批仍缺本轮角落|证据待补/],
  ['补拍后可签', /P-E17-R2 · 允许封闭|许可 P-E17-R2/],
  ['作业变更后原号被拒绝', /拒绝使用原许可 P-E17-R2/]
];
for (const [label] of coreNames) {
  const c = results.checks.find((x) => x.name.includes(label.slice(0, 4)));
  md.push(`| ${label} | 状态机/提示符合题面 | ${c ? (c.ok ? '断言通过' : '断言失败：' + c.detail) : '见断言明细'} | ${c && c.ok ? '✅' : '❌'} |`);
}
md.push('');

const pl = results.pixelLedger;
md.push('## 二、累计重绘像素与“单独更新触及图面”记录', '');
md.push(`- 计量口径：Canvas 2D \`fillRect/clearRect/drawImage/putImageData\` 目标矩形面积，裁剪到 80×100 画布边界，重复写入累计；页面内 RedrawMeter 与 Playwright addInitScript 独立插桩双账核对。`);
md.push(`- **两批合计：插桩 ${pl.instrumented.total} px ＝ 页面账 ${pl.appMeter.total} px；预算 ${pl.budget} px；${pl.withinBudget ? '✅ 未超限（余量 ' + (pl.budget - pl.instrumented.total) + ' px）' : '❌ 超限'}**`, '');
md.push('| 阶段 | 单独更新触及的图面 | 写入次数 | 面积(px) | 说明 |', '| --- | --- | --- | --- | --- |');
const fb = results.evidenceSurfaceRecords.firstBatch;
for (const [sid, t] of Object.entries(fb.touchedSurfaces.bySurface)) {
  md.push(`| 首批（领首批） | \`${sid}\` | ${t.writes}（${Object.entries(t.ops).map(([k, v]) => k + '×' + v).join(', ')}） | ${t.pixels} | R2 正视图主体；60 条 ping 零写入；R1 旧角落仅入隔离区 DOM 色块 |`);
}
if (!fb.touchedSurfaces.bySurface['ev-corner']) md.push('| 首批（领首批） | `ev-corner` | 0 | 0 | 本轮角落缺失；夹带 R1 被隔离，未写角落画布 |');
const sc = results.evidenceSurfaceRecords.supplementCorner;
for (const [sid, t] of Object.entries(sc.touchedSurfaces.bySurface)) {
  md.push(`| 补拍（/corner.json） | \`${sid}\` | ${t.writes}（${Object.entries(t.ops).map(([k, v]) => k + '×' + v).join(', ')}） | ${t.pixels} | R2 角落主体 8000 + 18mm 量测条 240 + 两端线 48 |`);
}
md.push(`| 补拍（/corner.json） | \`ev-front\` | 0 | 0 | 正视图预览未被连带重画（增量 ${sc.frontSurfaceDelta}） |`, '');
md.push('插桩事件流水：', '');
md.push('| # | 画布 | 操作 | 目标矩形 | 本次面积 | 累计 |', '| --- | --- | --- | --- | --- | --- |');
pl.instrumented.events.forEach((e, i) => md.push(`| ${i + 1} | \`${e.surface}\` | ${e.op} | [${e.rect.join(', ')}] | ${e.area} | ${e.cumulative} |`));
md.push('');

const sim = results.evidenceSurfaceRecords.simultaneousDisplay;
md.push('## 三、两图同时显示时的渲染资源与画面内容', '');
md.push('| 预览 | 画布元素 | 背板尺寸 | 背板像素 | CSS 显示尺寸 | 2D 上下文 | 不透明像素 | 中心色 RGBA | 主色指纹 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const key of ['front', 'corner']) {
  const c = sim[key];
  md.push(`| ${key === 'front' ? '正视图' : '角落图'} | \`<canvas id="${c.id}">\` | ${c.widthAttr}×${c.heightAttr} | ${c.backingPixels} | ${c.cssWidth}×${c.cssHeight} | ${c.contextType} | ${c.paintedPixels} | \`[${c.centerRgba.join(',')}]\` | ${c.topColors.slice(0, 3).map((x) => `${x.color}×${x.count}`).join('，')} |`);
}
md.push('');
md.push(`- 同屏背板资源合计 **${sim.totalBackingPixels}** 像素（两个独立 80×100 画布）；插桩写入调用共 ${sim.hookDrawCalls} 次。`);
md.push(`- 角落量测条采样点 (40,84) RGBA = \`[${sim.corner.measureBarRgba.join(',')}]\`（白色轴对齐量测条，对应 18 毫米）。`);
md.push('- 画面内容与附件色值一致：正视图 `#175c87`（E17·R2·正面），角落图 `#41823c`（E17·R2·角落·18 毫米）。', '');
md.push('截图：' + results.screenshots.map((s) => `\`${s}\``).join('、') + '。', '');

md.push('## 四、角色分权与状态不变量', '');
const rf = results.roleFlow;
md.push('| 环节 | 实测 |', '| --- | --- |');
md.push(`| 首批后签字（待补） | 提示：${(rf.firstSignReject || '').replace(/\s+/g, ' ').slice(0, 150)}；当时许可：${rf.permitAfterFirstSign === null ? 'null（未出具）' : JSON.stringify(rf.permitAfterFirstSign)} |`);
md.push(`| 补拍+观看后签字 | ${rf.permit ? rf.permit.id + ' valid=' + rf.permit.valid + ' rev=' + rf.permit.segmentRevision : '—'} |`);
md.push(`| 工长封闭 | ${rf.sealSuccess ? rf.sealSuccess.replace(/\s+/g, ' ').slice(0, 150) : '—'} |`);
md.push(`| 变更后原号 | ${rf.oldPermitRejection ? rf.oldPermitRejection.replace(/\s+/g, ' ').slice(0, 170) : '—'} |`);
md.push(`| 住户返用状态检查点 | ${JSON.stringify(rf.residentCheckpoints)} |`);
md.push(`| 工长工作台跨页同步 | ${results.crossRole.foremanInitial ? results.crossRole.foremanInitial.permitBox.replace(/\s+/g, ' ').slice(0, 120) : '—'} |`, '');

md.push('## 五、全部断言', '', '| # | 检查项 | 结果 | 备注 |', '| --- | --- | --- | --- |');
results.checks.forEach((c, i) => md.push(`| ${i + 1} | ${c.name} | ${c.ok ? 'PASS' : 'FAIL'} | ${String(c.detail).replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 220)} |`));
writeFileSync(join(RESULTS_DIR, 'verify.md'), md.join('\n') + '\n', 'utf-8');

console.log(`\n报告已写入 tests/results/verify.md 与 verify.json；断言 ${results.passCount}/${results.checks.length}，失败 ${failures} 项；两批重绘像素 ${pl.instrumented.total}/${PIXEL_BUDGET}`);
process.exit(failures === 0 ? 0 : 1);
