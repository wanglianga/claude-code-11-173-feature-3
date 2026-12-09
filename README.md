# 住宅区域交接台 · E17 远程封闭检查视图（题 173-3）

独立检查人远程核验东卧室待封闭段 **E17**：现场助手只能按指令回传观察。本交付在既有“住宅区域交接台”工程中新增**可实际操作的远程检查视图**，修正附件旧版（`fixture.zip` 内 `dist/app.js`）的三类缺陷，并以 Chromium 完成“领取首批 → 待补 → 补拍 → 观看 → 签字 → 封闭 → 段变更拒号”全链核验。

纯前端发布版（`dist/`）+ Python 标准库静态服务器（`server.py`），**无后端写入、无数据库、不接真实门锁**。本项目为含用户操作页面的前端/全栈演练，按任务约束不要求 OpenAPI/Swagger。

## 一、旧版缺陷与本版修正

| 旧版行为（已用 Chromium 复现实测） | 后果 | 本版修正 |
| --- | --- | --- |
| 每收到一条 `ping` 连通通知就对整块 160×100 证据板执行两次 `fillRect` 重画 | 首批 60 条 ping 累计写入 **992,000 px**，补拍后合计 **1,008,000 px**，远超 100,000 预算 | ping 只更新“连通确认计数”，**零画布写入**；证据到达才写对应预览画布。两批合计实测 **16,288 px** |
| 首批流末尾夹带的 **R1 旧角落**被直接存入 `frames.corner`，与本轮 R2 正视图凑成“两项” | 首批后即可签出 `P-E17-R2 · 允许封闭`（用的是上一轮旧图） | 证据必须**同段 E17、同一轮（本轮 R2 由正视图确立）**才进入证据位；R1 角落进入“夹带隔离区”（DOM 色块留痕 + 拦截理由），不写本轮角落画布；缺本轮任一图一律 **待核**，签字被拒 |
| 重连/重开后可能把上次检查的角落图当本次所见；许可只靠内存布尔量，段变更后仍可误用 | 状态无版本围栏 | 权威状态机带 **段版本 `segmentRevision`**：许可 `P-E17-R2` 绑定签发时版本 v1；`登记段变更` 后版本 v2、许可立即失效，工长再用原号被拒；检查人也不能用变更前旧证据签新许可 |
| 助手按钮与检查人同权签字 | 助手可签许可 | 角色分权：`助手签字` 恒返回“助手无权签字”，不产生许可；许可只能由检查人在**逐项实际观看两张证据**（点击预览或“我已实际查看”，并做像素核验）后签发 |
| 检查/封闭流程可能牵动住户返用状态 | 观察通过即改变返用 | `住户返用待办理` 属“登记清理→业主确认返用”独立事实链；本视图任何操作（领取/签字/封闭/变更）都不改写该状态，验证中五个检查点文本完全一致 |

## 二、一次检查的操作与判定（与题面步骤一一对应）

1. 打开检查视图，点 **`领首批`**（`GET /first.json`，62 行：1 条 R2 正视图 + 60 条 R2 连通确认 + 1 条夹带的 R1 旧角落）。
   - 正视图 `#ev-front`（80×100 Canvas）写入 `#175c87` 色块；60 次 ping 仅计数；R1 角落进隔离区。
   - 状态条变为 **“待核：首批仍缺本轮角落”**；此时点 `检查人签字` 得到“证据待补……缺任意一项只能待核”，无许可；`助手签字` 被拒；`工长封闭` 无许可被拒。
2. 点 **`补拍角落`**（`GET /corner.json`，单独请求第二轮角落 + 18 毫米量测）。
   - 角落图 `#ev-corner`（独立 80×100 Canvas）写入 `#41823c` 色块与轴对齐白色量测条/端线（18 mm）；正视图画布不被连带重画。
3. 检查人**实际观看并排两图**：分别点 `我已实际查看正视图/角落图`（或直接点画布），页面记录观看时间并采样中心像素核验。
4. 点 **`检查人签字`** → 出具许可 **`P-E17-R2`**（E17 / R2 / 绑定段版本 v1 / 签发人：独立检查人）；同号重复签字幂等。
5. 工长点 **`工长封闭`** → 凭有效许可实际封闭 E17，记录“封闭成功：P-E17-R2”。
6. 点 **`登记段变更`** → 段版本 v1→v2，原许可标记失效；再点 `工长封闭` → **“拒绝使用原许可 P-E17-R2：作业段已登记变更（绑定 v1，当前 v2）……”**。

工长也可在独立入口 `/foreman.html` 操作；两页同源下通过 `localStorage` storage 事件 + `BroadcastChannel` 实时同步（验证脚本含跨页封闭/拒号用例）。`/inspect.html` 是检查视图的稳定别名，跳转至 `/index.html#evidence-panel`。

## 三、目录结构

```
.
├── dist/                       # 浏览器发布版（可直接静态托管，Docker 仅拷贝此目录与 server.py）
│   ├── index.html              # 远程检查视图（检查人主操作页，含全部角色按钮与记录面板）
│   ├── foreman.html            # 工长工作台（许可核验 / 实际封闭 / 段变更，跨页同步）
│   ├── inspect.html            # /inspect.html 别名 → /index.html#evidence-panel
│   ├── assets/inspect.css     # 控制台样式（两图并排网格、状态色、计量表）
│   ├── assets/inspect.js       # 状态机 + RedrawMeter 像素账 + 附件流 ingest + 角色动作 + 跨页同步
│   ├── first.json              # 附件首批（与 fixture/dist/first.json 逐字节一致：R2 正视+60 ping+R1 旧角落）
│   ├── corner.json             # 附件补拍（与 fixture/dist/corner.json 一致：R2 角落·18 毫米）
│   └── lab.json                # 静态服务器演练配置（本题 delay_ms/headers 为空）
├── server.py                   # 标准库静态服务器（no-store；支持 lab.json 延迟/头注入；默认托管 dist:8080）
├── tests/
│   ├── package.json           # playwright 1.65.1
│   ├── verify.mjs             # 173-3 Chromium 核验脚本（53 项断言：主记录流 + 工长跨页 + 最小附件流）
│   └── results/                # 验证产物：verify.md / verify.json / shot-*.png（运行后生成）
├── Dockerfile / docker-compose.yml / .dockerignore
└── README.md
```

机读接口（供自动化核验/独立检查人控制台使用）：页面暴露 `window.__INSPECTION__`
（`state` 权威状态快照、`meter()` 像素账、`redrawPixels()`、`actions.*`），并定义
`window.__redrawPixels` / `window.__REDRAW_PIXELS__`；页面 DOM 另有 `#redraw-pixels`、
`#meter-table`、`#inspect-status`、`#summary`、`#result`、`#resident` 等可观测节点，
`<body>` 上带 `data-phase / data-permit / data-batch-first / data-batch-more` 等待机标记。

## 四、本地启动

### 方式 A：Python 标准库（无需安装依赖，推荐用于验证）

```bash
# 容器内固定解释器（本机 PATH 的 python3 即 /opt/python-3.12/bin/python3，3.12.10）
/opt/python-3.12/bin/python3 server.py dist --port 8080
# 或在项目根目录直接：python3 server.py            # 默认 dist 目录、8080 端口
```

浏览器打开：

- 远程检查视图（检查人）：http://127.0.0.1:8080/index.html
- 工长工作台：http://127.0.0.1:8080/foreman.html
- 检查视图别名：http://127.0.0.1:8080/inspect.html

### 方式 B：Docker 一键启动（交付物含 Dockerfile + Compose）

```bash
docker compose up --build
# 访问 http://127.0.0.1:8080/index.html 与 /foreman.html
```

> 本隔离容器内**没有 Docker 守护进程/CLI**，Dockerfile 与 compose 已按交付要求提供但未在本机实际构建；功能验证全部使用方式 A + Chromium 完成（见下）。Dockerfile 基于 `python:3.12-slim`，仅 `COPY server.py` 与 `COPY dist`，启动命令与方式 A 相同，并带 `/` 健康检查。

## 五、测试账号与角色

本演练**没有登录体系与账号密码**：角色由入口与页面内角色分区决定，页面按角色分权渲染操作：

| 角色 | 入口/区域 | 可执行操作 | 不可为 |
| --- | --- | --- | --- |
| 独立检查人 | `/index.html` 主视图“检查人”区 | 领取首批、补拍角落、登记两项“已实际查看”、`检查人签字` 出具 `P-E17-R2` | — |
| 现场助手 | `/index.html`“现场助手”区 | 按指令回传观察（附件流即其回传内容） | `助手签字` 恒被拒绝，不能签发许可 |
| 工长 | `/index.html`“工长执行”区 或 `/foreman.html` | 凭有效许可 `工长封闭`、`登记段变更` | 旧段版本许可被拒 |
| 住户 | 状态面板 `#resident` | 返用走独立的清理→确认事实链（本任务只核验其状态不被检查流程改变） | 检查/封闭不触达 |

重置演练：打开 `/index.html?reset=1`（清除 `localStorage` 键 `handover:remote-inspect:E17:v1` 后重新开始）；验证脚本每次均以 `?reset=1` 冷开。

## 六、本地验证方式（Chromium / Playwright）

前置：Node 22.14 与 Playwright 1.65.1（本机全局已装，且 `~/.cache/ms-playwright/chromium-1255` 已就绪；`tests/` 下也可 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install` 安装本地依赖）。

```bash
# 终端 1：启动服务
/opt/python-3.12/bin/python3 server.py dist --port 8080
# 终端 2：运行核验（脚本会先预检服务，未启动则给出提示并退出码 2）
cd tests
/opt/node-22/bin/node verify.mjs        # 或 npm test；可用 BASE_URL=http://host:port 改地址
```

脚本通过 `addInitScript` 在页面脚本前包装 `CanvasRenderingContext2D` 的
`fillRect/clearRect/drawImage/putImageData`，独立统计目标矩形裁剪面积，与页面
`RedrawMeter` 双账核对；包含三组场景：①主记录流（首批→待补拒签→补拍→图面/资源/画面记录→逐项观看→签字→封闭→变更拒号→像素总账）；②工长工作台跨页同步与 `/inspect.html` 别名；③**最小附件流**（完全按旧版按钮顺序、不额外点“已查看”，验证补拍后直接签字即可出许可、首批后直接签仍被待补拦截）。输出：

- `tests/results/verify.md`：人工可读报告（核心三结论、图面触及记录、像素流水、同屏渲染资源与画面指纹、53 项断言表）；
- `tests/results/verify.json`：机读全量记录；
- `tests/results/shot-01-first-batch-pending.png`（首批待补全貌）、`shot-02-both-evidence-side-by-side.png` 与 `shot-02-evidence-panel.png`（两图同屏）、`shot-03-permit-issued.png`（许可）、`shot-04-sealed.png`（封闭）、`shot-05-segment-changed.png`（变更拒号）、`shot-06-foreman-workbench-sealed.png`（工长跨页）。

### 实测结论（2026-12-09 于本容器 Chromium 159 / Playwright 1.65.1 执行，**53/53 PASS，退出码 0**；经 `npm test` 与默认 `python3 server.py` 启动路径复跑一致）

**三个核心节点**：① 首批后 `phase=pending-supplement`、状态条“待核：首批仍缺本轮角落”，签字/助手签字/无许可封闭全部被拒，许可为 `null`；② 补拍并逐项观看后签字出具 `P-E17-R2`（E17/R2/v1/valid），工长封闭成功；③ 登记段变更 v1→v2 后，工长再用原号收到“拒绝使用原许可 P-E17-R2”（末条封闭记录 `ok:false, reason:stale-revision`），检查人用旧证据签新许可同样被拒。

**重绘像素（双账一致，两批合计 16,288 px ≤ 100,000，余量 83,712）**：

| 阶段 | 单独更新触及图面 | 写入 | 面积 |
| --- | --- | --- | --- |
| 领首批 | `ev-front`（80×100） | 1× `fillRect [0,0,80,100]`（R2 `#175c87` 主体） | 8,000 |
| 领首批 | `ev-corner` | 0（R1 旧角落仅入隔离区 DOM 色块） | 0 |
| 60 次 ping | 无任何画布写入 | — | 0 |
| 补拍角落 | `ev-corner` | 1× 主体 `[0,0,80,100]`（`#41823c`）+ 1× 量测条 `[10,82,60,4]` + 2× 端线 `[10,78,2,12]`/`[68,78,2,12]` | 8,288 |
| 补拍角落 | `ev-front` | 0（正视图未被连带重画，画面中心色仍 `[23,92,135,255]`） | 0 |

**两图同时显示的渲染资源与画面内容**：两个独立 `<canvas>` 均为 80×100 背板（合计 16,000 背板像素）、`CanvasRenderingContext2D`、CSS 显示 220×275（`image-rendering: pixelated` 放大），同屏可见；正视全幅 8000 个不透明像素、主色 `#175c87×8000`，中心 RGBA `[23,92,135,255]`；角落 8000 个不透明像素，主色 `#41823c×7728`，18 mm 量测条/端线与绿底按 `rgba(255,255,255,0.92)` 叠合后为 `#f0f5ef×256`、`#fefffe×16`（采样点 (40,84) = `[240,245,239,255]`）。

**不变量**：`#resident` 在开始/首批后/签字后/封闭后/终态五个检查点均为 `住户返用待办理`，状态机 `resident.status=pending`；主流程与工长页均无未捕获页面错误；`/inspect.html` 正确跳转 `/index.html#evidence-panel`；工长工作台冷开同步有效许可、其封闭与变更拒号实时同步回检查人页。

**旧版对照（同机运行附件 `lab.py dist` + Chromium 插桩实测，非交付物）**：旧 `dist/app.js` 首批后即错误签出 `P-E17-R2 · 允许封闭`（R2 正视 + R1 旧角落），首批累计 992,000 px（124 次 fillRect：正/角各 1 次 + 60 ping×2 + R1 角落 2 次），补拍后合计 1,008,000 px。

## 七、边界说明

- 业务状态保存在浏览器 `localStorage`（键 `handover:remote-inspect:E17:v1`），同源多页经 `BroadcastChannel` + `storage` 事件同步；这是虚构演练，不代表多设备后端一致性。
- `/first.json`、`/corner.json` 为题目附件原样副本（文件名/内容/色值/轮次/60 条 ping/18 毫米均未改动）；附件原包 `/task-input/fixture.zip` 与解包目录 `/workspace/fixture-extracted` 仅用于复现旧版，不属于交付物。
- 所有响应带 `Cache-Control: no-store`；证据画布背板尺寸固定 80×100，测量绘制全程轴对齐，CSS 缩放不改变像素计量。
- 本交付不执行任何 Git 提交/推送；Docker 守护进程在当前隔离容器不可用，容器化路径已配置但验证结论来自实际执行的 Python 服务 + Chromium 核验。
