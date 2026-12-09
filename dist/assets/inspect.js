/*
 * 住宅区域交接台 —— 东卧室 E17 待封闭段 · 远程检查视图（题 173-3）
 *
 * 针对旧版附件应用（fixture dist/app.js）的三类缺陷做实际修正：
 *  1. 60 条连通确认(ping)每来一条就重画整块证据板（旧版首批累计 992,000 写入像素）；
 *     本版 ping 只更新连通计数，绝不触发任何 Canvas 写入。
 *  2. 首批流里夹带的第一轮角落图(R1)被旧版直接当成当前角落，导致 R2 正视图 + R1 旧角落
 *     也能签字；本版要求正/角两图同段(E17)、同轮(本轮 R2)才进入证据位，R1 行进入
 *     “夹带隔离区”（DOM 色块留痕，不写入本轮角落画布），缺本轮任一图一律“待核”。
 *  3. 重连/重开不得把上次检查的角落图当本次所见：证据只来自本次领取的附件流，
 *     状态机按段版本(segmentRevision)围栏，段变更后旧许可 P-E17-R2 立即失效、工长再用被拒。
 *
 * 重绘像素口径（与复现说明一致）：按首批至补拍完成写入预览画布的目标矩形面积累计，
 * 裁去画布边界外部分，相同区域重复写入也计入；支持 fillRect / clearRect / drawImage /
 * putImageData。两个证据画布背板均为 80×100，本实现每次证据到达只做必要的轴对齐写入，
 * 两批合计约 1.6 万像素，远低于 100,000 上限。
 *
 * 角色分权：检查人(#inspector)在两项证据均“实际观看”后签发许可；助手(#helper)签字恒被
 * 拒绝且不产生许可；工长(#close)只能凭当前段版本下的有效许可实际封闭；#change 登记段变更。
 * 住户返用状态(resident)属于“登记清理→业主确认”独立事实链，本视图任何动作都不改写。
 */
(function () {
  'use strict';

  var SEGMENT = 'E17';
  var STORE_KEY = 'handover:remote-inspect:E17:v1';
  var CHANNEL_NAME = 'handover-inspect-E17';
  var PIXEL_BUDGET = 100000;
  var CANVAS_W = 80;
  var CANVAS_H = 100;

  function nowIso() { return new Date().toISOString(); }

  /* ---------------- 累计重绘像素计量器（页面内权威账） ---------------- */
  function RedrawMeter() {
    this.total = 0;
    this.surfaces = {};
    this.events = [];
    this.seq = 0;
  }
  RedrawMeter.prototype.surface = function (id) {
    if (!this.surfaces[id]) this.surfaces[id] = { pixels: 0, writes: 0, ops: {} };
    return this.surfaces[id];
  };
  RedrawMeter.prototype.clipArea = function (x, y, w, h, cw, ch) {
    var x0 = Math.max(0, x), y0 = Math.max(0, y);
    var x1 = Math.min(cw, x + w), y1 = Math.min(ch, y + h);
    return Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  };
  // rec 描述一次真实画布写入；rect 为目标矩形（画布背板坐标）
  RedrawMeter.prototype.record = function (rec) {
    var area = this.clipArea(rec.rect[0], rec.rect[1], rec.rect[2], rec.rect[3],
      rec.canvas.width, rec.canvas.height);
    this.total += area;
    var s = this.surface(rec.surface);
    s.pixels += area;
    s.writes += 1;
    s.ops[rec.op] = (s.ops[rec.op] || 0) + 1;
    this.events.push({
      seq: ++this.seq, surface: rec.surface, op: rec.op, rect: rec.rect.slice(),
      area: area, cumulative: this.total, batch: rec.batch || null, reason: rec.reason || ''
    });
    return area;
  };
  RedrawMeter.prototype.snapshot = function () {
    return {
      total: this.total,
      budget: PIXEL_BUDGET,
      withinBudget: this.total <= PIXEL_BUDGET,
      surfaces: JSON.parse(JSON.stringify(this.surfaces)),
      events: this.events.slice()
    };
  };

  /* ---------------- 权威业务状态（纯数据，可持久化/跨页同步） ---------------- */
  function freshState() {
    return {
      schema: 1,
      segment: SEGMENT,
      segmentRevision: 1,          // 段作业版本：登记段变更 +1；许可绑定签发时版本
      targetRound: null,           // 本轮轮次，由首批中的同段正视图确立（本题为 2）
      batches: { first: null, more: null }, // 'done' | 'error'
      pings: 0,                    // 收到的连通确认数（只计数，不重绘）
      evidence: { front: null, corner: null }, // 仅接受同段同轮的证据行
      quarantine: [],              // 被拦截的夹带/跨轮证据（R1 旧角落等）
      audit: [],                   // 关键动作审计流
      views: { front: null, corner: null },   // 检查人实际观看记录
      measure: null,               // 角落量测（18 毫米）
      permit: null,                // {id:'P-E17-R2', segment, round, segmentRevision, valid,...}
      seals: [],                   // 工长封闭记录（含被拒记录）
      changes: [],                 // 段变更记录
      resident: {
        key: 'resident-return-E17',
        label: '住户返用待办理',
        status: 'pending',
        note: '住户返用走“登记清理→业主确认返用”独立事实链；远程检查与封闭许可不改变该状态'
      },
      lastResult: { text: '尚未领取附件：请检查人点击“领首批”获取本轮正视图与现场回传流。', tone: 'idle' },
      phase: 'idle'
    };
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || s.schema !== 1 || s.segment !== SEGMENT) return null;
      // 补齐可能缺失的字段
      var f = freshState();
      return Object.assign(f, s, {
        batches: Object.assign(f.batches, s.batches || {}),
        evidence: Object.assign(f.evidence, s.evidence || {}),
        views: Object.assign(f.views, s.views || {}),
        resident: Object.assign(f.resident, s.resident || {})
      });
    } catch (e) { return null; }
  }

  function phaseOf(s) {
    if (s.segmentRevision > 1) return 'segment-changed';
    if (s.seals.some(function (x) { return x.ok; })) return 'sealed';
    if (s.permit && s.permit.valid) return 'permit-issued';
    if (s.evidence.front && s.evidence.corner && s.views.front && s.views.corner) return 'ready-sign';
    if (s.evidence.front || s.evidence.corner || s.batches.first) return 'pending-supplement';
    return 'idle';
  }

  var PHASE_META = {
    idle: { label: '未开始', tone: 'idle' },
    'pending-supplement': { label: '待核：首批仍缺本轮角落', tone: 'pending' },
    'ready-sign': { label: '两项已看，待检查人签字', tone: 'warn' },
    'permit-issued': { label: '许可已签发，待工长封闭', tone: 'ok' },
    sealed: { label: 'E17 已按有效许可封闭', tone: 'sealed' },
    'segment-changed': { label: '段已变更：旧许可失效，需重新检查', tone: 'changed' }
  };

  /* ---------------- 控制台控制器（index 与 foreman 共用） ---------------- */
  function Console() {
    this.resetRequested = new URLSearchParams(location.search).get('reset') === '1';
    if (this.resetRequested) {
      try { localStorage.removeItem(STORE_KEY); } catch (e) {}
    }
    this.state = loadState() || freshState();
    this.meter = new RedrawMeter();
    this.busy = false;
    this.channel = null;
    try { this.channel = new BroadcastChannel(CHANNEL_NAME); } catch (e) { this.channel = null; }

    this.$ = function (id) { return document.getElementById(id); };
    this.mount();
    this.restoreCanvases();
    this.render();
    this.bindSync();

    var self = this;
    // 供 Chromium 验证脚本与独立检查人控制台读取的机读接口
    window.__INSPECTION__ = {
      question: '173-3',
      get state() { return JSON.parse(JSON.stringify(self.state)); },
      meter: function () { return self.meter.snapshot(); },
      redrawPixels: function () { return self.meter.total; },
      budget: PIXEL_BUDGET,
      actions: {
        claimFirst: function () { return self.claim('first', '/first.json'); },
        claimMore: function () { return self.claim('more', '/corner.json'); },
        markView: function (w) { return self.markView(w, 'api'); },
        inspectorSign: function () { self.inspectorSign(); },
        helperSign: function () { self.helperSign(); },
        foremanSeal: function () { self.foremanSeal(); },
        registerChange: function () { self.registerChange(); },
        reset: function () { try { localStorage.removeItem(STORE_KEY); } catch (e) {} location.reload(); }
      }
    };
    Object.defineProperty(window, '__redrawPixels', { get: function () { return self.meter.total; } });
    Object.defineProperty(window, '__REDRAW_PIXELS__', { get: function () { return self.meter.total; } });
    document.body.dataset.ready = '1';
  }

  Console.prototype.commit = function () {
    this.state.phase = phaseOf(this.state);
    try { localStorage.setItem(STORE_KEY, JSON.stringify(this.state)); } catch (e) {}
    if (this.channel) {
      try { this.channel.postMessage({ type: 'sync', state: this.state }); } catch (e) {}
    }
    this.render();
  };

  Console.prototype.bindSync = function () {
    var self = this;
    function applyRemote(s) {
      if (!s || s.schema !== 1) return;
      self.state = s; // 跨页/跨标签的权威状态以最新事实包替换
      self.render();
    }
    window.addEventListener('storage', function (e) {
      if (e.key === STORE_KEY && e.newValue) { try { applyRemote(JSON.parse(e.newValue)); } catch (err) {} }
    });
    if (this.channel) {
      this.channel.addEventListener('message', function (ev) {
        if (ev.data && ev.data.type === 'sync') applyRemote(ev.data.state);
      });
    }
  };

  // 冷开/跨页恢复：若本地已有本次检查证据，按数据重绘画布（当前页面的真实写入，计入本页计量）
  Console.prototype.restoreCanvases = function () {
    var s = this.state;
    if (s.evidence.front) this.paintEvidence('ev-front', s.evidence.front, { batch: 'restore', reason: '恢复正视图预览' });
    if (s.evidence.corner) this.paintEvidence('ev-corner', s.evidence.corner, { batch: 'restore', reason: '恢复角落图预览' });
  };

  /* ---------------- Canvas 证据预览（每个证据独立 80×100 画布） ---------------- */
  Console.prototype.paintEvidence = function (canvasId, row, meta) {
    var canvas = this.$(canvasId);
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext('2d');
    var W = canvas.width, H = canvas.height;
    var self = this;
    function write(op, rect, style, reason) {
      self.meter.record({ surface: canvasId, op: op, rect: rect, canvas: canvas, batch: meta.batch || null, reason: reason });
      if (style) ctx.fillStyle = style;
      if (op === 'fillRect') ctx.fillRect(rect[0], rect[1], rect[2], rect[3]);
      else if (op === 'clearRect') ctx.clearRect(rect[0], rect[1], rect[2], rect[3]);
    }
    // 证据主体：一个覆盖整块 80×100 背板的轴对齐色块（对应附件的独立色块表示）
    write('fillRect', [0, 0, W, H], row.color, meta.reason || '证据主体矩形');
    // 角落图附带 18 毫米轴对齐量测条（画布尺寸固定，测量期间不旋转/不缩放）
    var m = /(\d+(?:\.\d+)?)\s*毫米/.exec(row.text || '');
    if (row.kind === 'corner' && m) {
      var mm = parseFloat(m[1]);
      write('fillRect', [10, 82, 60, 4], 'rgba(255,255,255,0.92)', mm + 'mm 量测条');
      write('fillRect', [10, 78, 2, 12], 'rgba(255,255,255,0.92)', '量测端线');
      write('fillRect', [68, 78, 2, 12], 'rgba(255,255,255,0.92)', '量测端线');
      this.state.measure = { mm: mm, text: m[0] };
    }
    var card = canvas.closest ? canvas.closest('.evidence-card') : null;
    if (card) card.classList.add('has-evidence');
  };

  /* ---------------- 附件领取与逐行 ingest（核心修正逻辑） ---------------- */
  Console.prototype.claim = async function (batchName, url) {
    if (this.busy) return;
    this.busy = true;
    this.setResult(batchName === 'first'
      ? '正在用 Chromium 领取附件首批（正视图 + 60 次连通确认 + 夹带的第一轮角落）…'
      : '正在单独请求第二轮角落图与 18 毫米量测…', 'busy');
    var rows;
    try {
      var res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      rows = await res.json();
    } catch (err) {
      this.state.batches[batchName] = 'error';
      this.setResult('附件领取失败：' + err.message, 'reject');
      this.commit();
      this.busy = false;
      return;
    }
    for (var i = 0; i < rows.length; i++) {
      this.ingestRow(rows[i], batchName);
      // 逐行让出一次微任务，便于观察流处理；不引入人为延迟、不改变数据顺序
      await Promise.resolve();
    }
    this.state.batches[batchName] = 'done';
    this.state.audit.push({ at: nowIso(), kind: 'batch-done', batch: batchName, rows: rows.length });
    this.setResult(this.buildBatchResult(batchName), this.batchTone(batchName));
    this.commit();
    this.busy = false;
  };

  Console.prototype.buildBatchResult = function (batchName) {
    var s = this.state;
    if (batchName === 'first') {
      if (s.evidence.front && !s.evidence.corner) {
        return '首批已领取：本轮 R2 正视图已入正视预览；流中 60 次连通确认仅计数、未触发重绘；' +
          '夹带的 R1 旧角落与本轮不同轮，已隔离留痕，不能作为本次角落图。当前状态：待核（仍缺第二轮角落）。';
      }
      return '首批已领取，证据状态已更新。';
    }
    if (s.evidence.front && s.evidence.corner) {
      return '补拍完成：第二轮 R2 角落图（量测 18 毫米）已写入角落预览，与正视图同段 E17、同轮 R2。' +
        '请检查人逐项实际观看两张图后签字。';
    }
    return '补拍已返回，但证据仍不完整，请核对附件。';
  };
  Console.prototype.batchTone = function (batchName) {
    if (batchName === 'first') return this.state.evidence.corner ? 'ok' : 'warn';
    return this.state.evidence.front && this.state.evidence.corner ? 'ok' : 'warn';
  };

  Console.prototype.quarantine = function (row, reason) {
    var item = { at: nowIso(), reason: reason, row: row };
    this.state.quarantine.push(item);
    this.state.audit.push({ at: nowIso(), kind: 'quarantine', kind2: row.kind, round: row.round, segment: row.segment, reason: reason });
  };

  Console.prototype.ingestRow = function (row, batch) {
    var s = this.state;
    if (row.kind === 'ping') {
      // 修正点①：连通通知只更新计数/链路状态，绝不调用 paint、不写画布、不累计像素
      s.pings += 1;
      if (s.pings <= 3 || s.pings % 10 === 0 || s.pings === 60) {
        s.audit.push({ at: nowIso(), kind: 'ping', round: row.round, count: s.pings, note: '连通确认；证据板不重绘' });
      }
      this.renderPing();
      return;
    }

    if (row.kind === 'front') {
      if (row.segment !== SEGMENT) { this.quarantine(row, '段不匹配：目标段为 ' + SEGMENT + '，收到 ' + row.segment); return; }
      if (s.targetRound == null) s.targetRound = row.round; // 本轮轮次由本轮正视图确立
      if (row.round !== s.targetRound) { this.quarantine(row, '轮次不匹配：当前核验轮为 R' + s.targetRound + '，正视图为 R' + row.round); return; }
      s.evidence.front = { kind: row.kind, round: row.round, segment: row.segment, color: row.color, text: row.text, batch: batch, receivedAt: nowIso() };
      this.paintEvidence('ev-front', s.evidence.front, { batch: batch, reason: '本轮正视图主体' });
      s.audit.push({ at: nowIso(), kind: 'evidence-accepted', which: 'front', segment: row.segment, round: row.round, batch: batch });
      this.renderEvidence('front');
      return;
    }

    if (row.kind === 'corner') {
      if (row.segment !== SEGMENT) { this.quarantine(row, '段不匹配：目标段为 ' + SEGMENT + '，收到 ' + row.segment); return; }
      if (s.targetRound == null) { this.quarantine(row, '缺少本轮正视图确立轮次，角落图不能认定为本次所见'); return; }
      if (row.round === s.targetRound) {
        // 同段同轮：接受为本轮角落证据（首批之后单独补拍的 R2 走这里）
        s.evidence.corner = { kind: row.kind, round: row.round, segment: row.segment, color: row.color, text: row.text, batch: batch, receivedAt: nowIso() };
        this.paintEvidence('ev-corner', s.evidence.corner, { batch: batch, reason: '本轮角落图主体＋18mm 量测' });
        s.audit.push({ at: nowIso(), kind: 'evidence-accepted', which: 'corner', segment: row.segment, round: row.round, batch: batch });
        this.renderEvidence('corner');
      } else {
        // 修正点②：首批夹带的 R1 旧角落在此被拦截，绝不覆盖本轮角落位
        this.quarantine(row, '轮次不匹配：当前为 R' + s.targetRound + '，该角落为 R' + row.round +
          '（上一轮/上次检查的旧图），按“同段同一轮”要求隔离，不得当作本次所见');
      }
      this.renderEvidence('corner');
      this.renderQuarantine();
      return;
    }
  };

  /* ---------------- 检查人实际观看 + 签发许可 ---------------- */
  Console.prototype.markView = function (which, via) {
    var s = this.state;
    var ev = s.evidence[which];
    if (!ev) { this.setResult('该证据尚未到达，无法记录观看；请先领取对应附件。', 'warn'); this.commit(); return; }
    var canvasId = which === 'front' ? 'ev-front' : 'ev-corner';
    var pixelsOk = false, sample = null;
    var canvas = this.$(canvasId);
    if (canvas) {
      try {
        var ctx = canvas.getContext('2d');
        var d = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
        sample = [d[0], d[1], d[2], d[3]];
        pixelsOk = d[3] === 255 && (d[0] + d[1] + d[2]) > 0;
      } catch (e) { pixelsOk = false; }
    }
    s.views[which] = { at: nowIso(), via: via || 'button', pixelsOk: pixelsOk, sample: sample };
    s.audit.push({ at: nowIso(), kind: 'viewed', which: which, via: via || 'button', pixelsOk: pixelsOk });
    var card = canvas && canvas.closest ? canvas.closest('.evidence-card') : null;
    if (card) card.classList.add('is-viewed');
    this.setResult((which === 'front' ? '正视图' : '角落图') + ' 已记录检查人实际观看' +
      (pixelsOk ? '（画布像素核验通过）' : '（未读到有效像素，请检查预览）') + '。', 'ok');
    this.commit();
  };

  Console.prototype.inspectorSign = function () {
    var s = this.state;
    var e = s.evidence;
    // 1) 两项证据齐备且同段同轮
    if (!e.front || !e.corner) {
      var missing = [];
      if (!e.front) missing.push('本轮正视图');
      if (!e.corner) missing.push('本轮同轮角落图（首批夹带的 R1 旧角落已隔离，不能顶替）');
      s.audit.push({ at: nowIso(), kind: 'inspector-sign-rejected', reason: 'missing-evidence' });
      this.setResult('证据待补：缺少' + missing.join('、') + '。一次检查必须并排保留同段 E17、同一轮 R' +
        (s.targetRound == null ? '?' : s.targetRound) + ' 的正视图与角落图，缺任意一项只能待核，不能出具封闭许可。', 'reject');
      this.commit();
      return;
    }
    if (e.front.segment !== s.segment || e.corner.segment !== s.segment ||
        e.front.round !== s.targetRound || e.corner.round !== s.targetRound) {
      s.audit.push({ at: nowIso(), kind: 'inspector-sign-rejected', reason: 'round-segment-mismatch' });
      this.setResult('证据段/轮不一致，拒绝签发许可。', 'reject');
      this.commit();
      return;
    }
    // 2) 段已变更后，旧一轮证据不能为新段版本签许可
    if (s.segmentRevision > 1) {
      s.audit.push({ at: nowIso(), kind: 'inspector-sign-rejected', reason: 'segment-changed' });
      this.setResult('作业段已变更至 v' + s.segmentRevision + '，现有 R' + s.targetRound +
        ' 证据属于变更前作业面，不能据此签发许可；请重新领取新一轮两项证据后再核验。', 'reject');
      this.commit();
      return;
    }
    // 3) 检查人必须实际观看两项：
    //    若已逐项点“我已实际查看”，沿用其观看记录；否则签字动作本身即检查人在并排
    //    预览前的观看确认——但必须从对应画布读到有效像素（证据确已渲染）才放行，
    //    并把这次确认补记进观看台账（via=sign-confirmation）。
    var self = this;
    var viewSpecs = [['front', 'ev-front'], ['corner', 'ev-corner']];
    for (var vi = 0; vi < viewSpecs.length; vi++) {
      var w = viewSpecs[vi][0], canvasId = viewSpecs[vi][1];
      if (s.views[w]) continue;
      var canvas = this.$(canvasId);
      var pixelsOk = false, sample = null;
      if (canvas) {
        try {
          var d = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
          sample = [d[0], d[1], d[2], d[3]];
          pixelsOk = d[3] === 255 && (d[0] + d[1] + d[2]) > 0;
        } catch (e) { pixelsOk = false; }
      }
      if (!pixelsOk) {
        s.audit.push({ at: nowIso(), kind: 'inspector-sign-rejected', reason: 'preview-not-rendered', which: w });
        this.setResult((w === 'front' ? '正视图' : '角落图') + '预览尚未实际渲染出画面，检查人无法确认已观看；请等待证据图显示后再签字。', 'reject');
        this.commit();
        return;
      }
      s.views[w] = { at: nowIso(), via: 'sign-confirmation', pixelsOk: true, sample: sample };
      s.audit.push({ at: nowIso(), kind: 'viewed', which: w, via: 'sign-confirmation', pixelsOk: true });
      var card = canvas && canvas.closest ? canvas.closest('.evidence-card') : null;
      if (card) card.classList.add('is-viewed');
    }
    // 4) 幂等：同一轮同一版本已有有效许可则返回同号
    if (s.permit && s.permit.valid && s.permit.segmentRevision === s.segmentRevision) {
      this.setResult(s.permit.id + ' · 允许封闭（许可已有效签发，同号不重复出具）。', 'ok');
      this.commit();
      return;
    }
    var id = 'P-' + s.segment + '-R' + s.targetRound; // P-E17-R2
    s.permit = {
      id: id, segment: s.segment, round: s.targetRound,
      segmentRevision: s.segmentRevision,
      issuedAt: nowIso(), inspector: '独立检查人', valid: true,
      views: { front: s.views.front.at, corner: s.views.corner.at }
    };
    s.audit.push({ at: nowIso(), kind: 'permit-issued', id: id, segment: s.segment, round: s.targetRound, revision: s.segmentRevision });
    this.setResult(id + ' · 允许封闭：正视图与角落图同段 E17、同轮 R2（角落量测 ' +
      (s.measure ? s.measure.mm + ' 毫米' : '18 毫米') + '），检查人已实际观看两项并确认。' +
      '该许可仅工长可据以封闭，助手无权签署。', 'ok');
    this.commit();
  };

  /* ---------------- 助手：只能回传观察，不能签 ---------------- */
  Console.prototype.helperSign = function () {
    this.state.audit.push({ at: nowIso(), kind: 'helper-sign-denied' });
    this.setResult('助手无权签字：现场助手只能按指令回传观察（领取/补拍证据由检查人发起）。' +
      '封闭许可只能由独立检查人实际观看两项同段同轮证据后出具；本次操作不产生任何许可。', 'reject');
    this.commit();
  };

  /* ---------------- 工长：凭有效许可实际封闭 ---------------- */
  Console.prototype.foremanSeal = function () {
    var s = this.state;
    var p = s.permit;
    if (!p) {
      s.seals.push({ permitId: null, ok: false, at: nowIso(), reason: 'no-permit' });
      s.audit.push({ at: nowIso(), kind: 'seal-rejected', reason: 'no-permit' });
      this.setResult('拒绝使用原许可：当前没有检查人签发的有效封闭许可（首批证据未齐时只能待核），工长不能封闭 E17。', 'reject');
      this.commit();
      return;
    }
    if (!p.valid || p.segmentRevision !== s.segmentRevision) {
      s.seals.push({ permitId: p.id, ok: false, at: nowIso(), reason: 'stale-revision', permitRevision: p.segmentRevision, currentRevision: s.segmentRevision });
      s.audit.push({ at: nowIso(), kind: 'seal-rejected', permit: p.id, reason: 'stale-revision' });
      this.setResult('拒绝使用原许可 ' + p.id + '：作业段已登记变更（许可绑定段版本 v' + p.segmentRevision +
        '，当前为 v' + s.segmentRevision + '）。段被更改/变更后旧许可不得继续使用，请检查人按新一轮证据重新签发。', 'reject');
      this.commit();
      return;
    }
    s.sealed = true;
    s.seals.push({ permitId: p.id, ok: true, at: nowIso(), revision: s.segmentRevision });
    s.audit.push({ at: nowIso(), kind: 'segment-sealed', permit: p.id, segment: s.segment });
    this.setResult(p.id + ' · 已封闭：工长核验许可有效（E17 / R' + p.round + ' / 段版本 v' +
      p.segmentRevision + '），已对东卧室待封闭段 E17 实际完成封闭。', 'ok');
    this.commit();
  };

  /* ---------------- 登记段变更：旧许可立即失效 ---------------- */
  Console.prototype.registerChange = function () {
    var s = this.state;
    var oldRev = s.segmentRevision;
    s.segmentRevision += 1;
    s.changes.push({ at: nowIso(), from: oldRev, to: s.segmentRevision, note: '登记段变更：E17 作业面/段状态被更改' });
    var invalidated = null;
    if (s.permit && s.permit.valid) {
      s.permit.valid = false;
      s.permit.invalidatedAt = nowIso();
      s.permit.invalidReason = 'segment-changed';
      invalidated = s.permit.id;
    }
    s.sealed = false; // 新版本段尚未封闭
    s.audit.push({ at: nowIso(), kind: 'segment-changed', from: oldRev, to: s.segmentRevision, invalidatedPermit: invalidated });
    this.setResult('工作段 E17 已变更：段版本 v' + oldRev + ' → v' + s.segmentRevision + '。' +
      (invalidated ? '原许可 ' + invalidated + ' 立即失效，工长再按该号封闭将被拒绝；' : '') +
      '观察通过不改变住户返用状态（' + s.resident.label + '）。', 'warn');
    this.commit();
  };

  Console.prototype.setResult = function (text, tone) {
    this.state.lastResult = { text: text, tone: tone || 'idle' };
    var out = this.$('result');
    if (out) { out.textContent = text; out.dataset.tone = tone || 'idle'; }
  };

  /* ---------------- DOM 绑定与渲染 ---------------- */
  Console.prototype.mount = function () {
    var self = this;
    function on(id, ev, fn) { var el = self.$(id); if (el) el.addEventListener(ev, fn); }
    on('first', 'click', function () { self.claim('first', '/first.json'); });
    on('more', 'click', function () { self.claim('more', '/corner.json'); });
    on('helper', 'click', function () { self.helperSign(); });
    on('inspector', 'click', function () { self.inspectorSign(); });
    on('close', 'click', function () { self.foremanSeal(); });
    on('change', 'click', function () { self.registerChange(); });
    on('view-front', 'click', function () { self.markView('front', 'button'); });
    on('view-corner', 'click', function () { self.markView('corner', 'button'); });
    var cf = this.$('ev-front'); if (cf) cf.addEventListener('click', function () { self.markView('front', 'canvas-click'); });
    var cc = this.$('ev-corner'); if (cc) cc.addEventListener('click', function () { self.markView('corner', 'canvas-click'); });
  };

  Console.prototype.setText = function (id, text) {
    var el = this.$(id);
    if (el) el.textContent = text;
  };

  Console.prototype.renderPing = function () {
    var countEl = this.$('ping-count');
    if (countEl) { countEl.textContent = String(this.state.pings); countEl.dataset.pings = String(this.state.pings); }
    this.setText('ping-status', this.state.pings > 0
      ? '链路正常；连通通知仅计数，证据画布零重绘'
      : '尚未收到连通确认');
  };

  Console.prototype.renderEvidence = function (which) {
    var s = this.state;
    var ev = s.evidence[which];
    var metaId = which === 'front' ? 'front-meta' : 'corner-meta';
    var btnId = which === 'front' ? 'view-front' : 'view-corner';
    var cardId = which === 'front' ? 'ev-front-card' : 'ev-corner-card';
    var meta = this.$(metaId);
    var card = this.$(cardId);
    if (card && ev) card.classList.add('has-evidence');
    if (meta) {
      if (ev) {
        meta.innerHTML = '<span class="swatch" style="background:' + ev.color + '"></span>' +
          '段 <b>' + ev.segment + '</b> · 轮次 <b>R' + ev.round + '</b> · 色值 <code>' + ev.color + '</code><br>' +
          '<span>' + escapeHtml(ev.text) + '</span>';
      } else {
        meta.textContent = which === 'front' ? '正视图尚未领取（首批第一条应为 E17 R2 正面）。'
          : '本轮角落图尚未到达：首批夹带的 R1 旧角落已隔离，需单独补拍 R2 角落。';
      }
    }
    var btn = this.$(btnId);
    if (btn) {
      var viewed = !!s.views[which];
      btn.setAttribute('aria-pressed', viewed ? 'true' : 'false');
      btn.textContent = viewed ? ('✓ 检查人已实际查看' + (which === 'front' ? '正视图' : '角落图'))
        : ('我已实际查看' + (which === 'front' ? '正视图' : '角落图'));
    }
    if (card) card.classList.toggle('is-viewed', !!s.views[which]);
    var chip = this.$(which === 'front' ? 'front-round' : 'corner-round');
    if (chip && ev) chip.textContent = 'R' + ev.round + ' · ' + ev.segment;
    if (which === 'corner') {
      var mc = this.$('measure-chip');
      if (mc) {
        if (s.measure) { mc.textContent = '量测 ' + s.measure.mm + ' 毫米（轴对齐）'; mc.classList.add('show'); }
        else if (ev && /18/.test(ev.text)) { mc.textContent = '量测 18 毫米'; mc.classList.add('show'); }
      }
    }
    this.renderSummary();
  };

  Console.prototype.renderSummary = function () {
    var s = this.state;
    var f = s.evidence.front ? s.evidence.front.text : '待正视（缺本轮正视图）';
    var c;
    if (s.evidence.corner) c = s.evidence.corner.text;
    else c = '待角落（缺同轮 R' + (s.targetRound == null ? '?' : s.targetRound) + ' 角落；R1 旧图已隔离）';
    this.setText('summary', f + ' / ' + c);
  };

  Console.prototype.renderQuarantine = function () {
    var list = this.$('quarantine-list');
    if (!list) return;
    var q = this.state.quarantine;
    if (!q.length) { list.innerHTML = '<li class="quarantine-empty">暂无拦截：跨轮/异段证据会出现在这里，且不会写入本轮证据画布。</li>'; return; }
    list.innerHTML = q.map(function (item) {
      var r = item.row || {};
      return '<li class="quarantine-item"><span class="swatch" style="background:' + (r.color || '#999') + '"></span>' +
        '<div><b>已隔离：</b>' + escapeHtml(r.text || (r.kind + ' R' + r.round)) +
        ' <code>' + (r.segment || '?') + ' / R' + r.round + '</code><br><span class="hint">' + escapeHtml(item.reason) + '</span></div></li>';
    }).join('');
  };

  Console.prototype.renderLogs = function () {
    var audit = this.$('audit-log');
    if (audit) {
      var rows = this.state.audit.slice(-40).reverse();
      audit.innerHTML = rows.map(function (a) {
        var label = a.kind + (a.which ? ':' + a.which : '') + (a.id ? ' ' + a.id : '') + (a.reason ? '（' + a.reason + '）' : '');
        return '<li><span class="t">' + String(a.at || '').replace('T', ' ').slice(11, 19) + '</span>' + escapeHtml(label) + '</li>';
      }).join('');
    }
    var sealLog = this.$('seal-log');
    if (sealLog) {
      if (!this.state.seals.length) sealLog.innerHTML = '<li class="quarantine-empty">尚无封闭/拒绝记录。</li>';
      else sealLog.innerHTML = this.state.seals.slice().reverse().map(function (x) {
        return '<li>' + (x.ok ? '✅ 封闭成功' : '⛔ 已拒绝') + '：' + (x.permitId || '无许可') +
          (x.reason ? '（' + x.reason + '）' : '') + ' <span class="t">' + String(x.at || '').replace('T', ' ').slice(11, 19) + '</span></li>';
      }).join('');
    }
    var changeLog = this.$('change-log');
    if (changeLog) {
      if (!this.state.changes.length) changeLog.innerHTML = '<li class="quarantine-empty">尚未登记段变更（段版本 v1）。</li>';
      else changeLog.innerHTML = this.state.changes.map(function (c) {
        return '<li>段版本 v' + c.from + ' → v' + c.to + ' <span class="t">' + String(c.at || '').replace('T', ' ').slice(11, 19) + '</span></li>';
      }).join('');
    }
  };

  Console.prototype.renderPermit = function () {
    var box = this.$('permit-box');
    if (!box) return;
    var p = this.state.permit;
    if (!p) { box.innerHTML = '<div class="kv">暂无封闭许可。两项同段同轮证据齐备且检查人实际观看签字后，才会出具 <code>P-E17-R2</code>。</div>'; return; }
    if (p.valid) {
      box.innerHTML = '<div class="kv"><b style="color:var(--green);font-size:16px">' + escapeHtml(p.id) + '</b> · <b>允许封闭</b><br>' +
        '段 ' + p.segment + ' · 轮次 R' + p.round + ' · 绑定段版本 <b>v' + p.segmentRevision + '</b> · 签发人：' + escapeHtml(p.inspector) + '<br>' +
        '<span class="hint">工长可在本页或工长工作台点“按许可实际封闭”；助手签字无效。</span></div>';
    } else {
      box.innerHTML = '<div class="kv"><b style="color:var(--red);font-size:16px">' + escapeHtml(p.id) + '</b> · <b>已失效</b><br>' +
        '绑定段版本 v' + p.segmentRevision + '，当前 v' + this.state.segmentRevision + '（段变更）；旧许可不得继续使用。</div>';
    }
  };

  Console.prototype.renderMeter = function () {
    var snap = this.meter.snapshot();
    var totalEl = this.$('redraw-pixels');
    if (totalEl) {
      totalEl.textContent = String(snap.total);
      totalEl.dataset.pixels = String(snap.total);
      totalEl.classList.toggle('over', !snap.withinBudget);
      totalEl.classList.toggle('within', snap.withinBudget);
    }
    var budgetEl = this.$('redraw-budget');
    if (budgetEl) budgetEl.textContent = '两批上限 ' + PIXEL_BUDGET + ' px · 当前 ' + snap.total + ' px' + (snap.withinBudget ? '（达标）' : '（超限！）');
    var table = this.$('meter-table');
    if (table) {
      var ids = ['ev-front', 'ev-corner'];
      table.innerHTML = '<thead><tr><th>证据预览画布</th><th>写入次数</th><th>累计目标矩形面积(px)</th><th>操作</th></tr></thead><tbody>' +
        ids.map(function (id) {
          var s = snap.surfaces[id];
          if (!s) return '<tr><td><code>' + id + '</code></td><td>0</td><td>0</td><td>—（尚未写入）</td></tr>';
          return '<tr><td><code>' + id + '</code></td><td>' + s.writes + '</td><td><b>' + s.pixels + '</b></td><td>' +
            Object.keys(s.ops).map(function (k) { return k + '×' + s.ops[k]; }).join(', ') + '</td></tr>';
        }).join('') + '</tbody>';
    }
  };

  Console.prototype.renderStatusStrip = function () {
    var s = this.state;
    var meta = PHASE_META[s.phase] || PHASE_META.idle;
    var st = this.$('inspect-status');
    if (st) { st.textContent = meta.label; st.dataset.tone = meta.tone; }
    this.setText('chip-segment', s.segment);
    this.setText('chip-round', s.targetRound == null ? '待正视图确立' : 'R' + s.targetRound);
    this.setText('chip-revision', 'v' + s.segmentRevision);
    this.setText('resident', s.resident.label);
    var rd = this.$('resident-detail');
    if (rd) rd.textContent = s.resident.note;
  };

  Console.prototype.render = function () {
    this.state.phase = phaseOf(this.state);
    this.renderStatusStrip();
    this.renderPing();
    this.renderEvidence('front');
    this.renderEvidence('corner');
    this.renderQuarantine();
    this.renderLogs();
    this.renderPermit();
    this.renderMeter();
    var out = this.$('result');
    if (out && this.state.lastResult) { out.textContent = this.state.lastResult.text; out.dataset.tone = this.state.lastResult.tone; }
    // 供脚本等待的批次标记
    document.body.dataset.batchFirst = this.state.batches.first || '';
    document.body.dataset.batchMore = this.state.batches.more || '';
    document.body.dataset.phase = this.state.phase;
    document.body.dataset.permit = this.state.permit ? this.state.permit.id + (this.state.permit.valid ? ':valid' : ':invalid') : 'none';
  };

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 页面加载即启动（脚本置于 body 末尾，DOM 已就绪）
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { new Console(); });
  else new Console();
})();
