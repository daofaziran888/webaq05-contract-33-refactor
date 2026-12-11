# 合同审阅编辑台

编辑合同条款，批注风险点与修改建议，保存后可按版本对照审阅结果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

使用 Node.js 22.22.2 或更高的 22.x 版本。

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 条款编辑 | `clause` | 条款编辑 | 条款标题、条款正文、文档编号 |
| 风险标注 | `risk` | 风险标注 | 条款编号、风险等级、风险说明 |
| 修改建议 | `revision` | 修改建议 | 条款编号、原条款摘录、修改后文本 |
| 版本对照 | `diff` | 版本对照 | 文档编号、旧版编号、新版编号 |
| 签约主体 | `party` | 签约主体 | 主体名称、统一信用代码、法定代表人 |
| 审批流转 | `approval` | 审批流转 | 文档编号、审批节点、审批意见 |
| 合同模板 | `template` | 合同模板 | 模板名称、适用类型、默认条款 |
| 谈判记录 | `negotiation` | 谈判记录 | 文档编号、对方立场、我方回复 |
| 签署登记 | `signing` | 签署登记 | 文档编号、签署方式、签署日期 |
| 归档管理 | `archive` | 归档管理 | 归档编号、保存期限、归档位置 |
| 补充协议 | `amend` | 补充协议 | 主合同编号、补充内容、生效条件 |
| 到期提醒 | `expiry` | 到期提醒 | 文档编号、到期日期、续约意向 |
| 争议记录 | `dispute` | 争议记录 | 文档编号、争议条款、当前状态 |
| 见证记录 | `witness` | 见证记录 | 见证编号、见证人、见证日期 |
| 合规审查 | `compliance` | 合规审查 | 文档编号、审查结论、审查日期 |
| 用印登记 | `seal` | 用印登记 | 印章类型、用印日期、用印事由 |
| 案件交接 | `handover` | 案件交接 | 文档编号、交接律师、接手律师 |
| 审阅汇总 | `summary` | 审阅汇总 | 总体评价、关键风险、汇总结论 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `contract-review-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 合同材料流转

从侧栏进入“合同材料流转”。可从条款编辑里整理已核准条款，也可载入示例、粘贴 JSON 或选择本地文件。材料由合同编号、版本、交付对象和带阅览范围的段落组成。审阅记录同时保存经办原件和交付预览；签发后从“签发和归档”下载独立交付件、登记收件回执及归档。交付件只保留明确标为“对方可阅”的段落。当前工作台使用同一浏览器保存经办台账，交付件通过下载交接。收件人可在“交付件查验”中打开下载件并生成回执文件。经办人将回执载入对应签发记录后，可核对回执是否对应同一份正文再归档。收件人也可以选中交付件的一段正文并回传修订。经办人将回传载入原签发件，可创建待审阅的后续版本。已签发件仍供回查。同一交付对象的多份签发件可登记为交接批次。收件人从交接包选择其中一份查阅，回执仍对应具体签发件。

## 生产发布交接

在 `frontend` 中从同一次生产构建拆出公开目录、私有调试资料和交接清单。交接目录可放在项目外。

```bash
cd frontend
INTERNAL_DEBUG=1 npm run build
node scripts/release-set.mjs pack R1 dist ../out/R1
node scripts/release-set.mjs verify ../out/R1
```

部署人员将 `../out/R1/public/` 交给静态站点，两处入口为 `index.html`（合同工作台）和 `desk.html`（现场简报编辑台）。`release.json` 与 `private/` 随内部交接保存，公开站点只包含 `public/` 内的产物，取不到任何 `.map` 或调试资料。`dist/` 是构建中间目录。

### 共用发布资料检查与两个办理入口

`scripts/release-set.mjs` 的所有入口共用同一个检查核心 `inspectRelease <交接目录>`，一次核对：清单与磁盘的文件数/字节数/SHA-256、两个入口、公开文件分类、私有映射配对与摘要、简报脚本（`desk.html` 引用的 `assets/desk-*.js`）的地图齐全性。检查结果同时给出两种资格事实，两个办理入口各自裁定、互不替代：

- **公开验收入口（发布员）**：`verify` 是严格闸门——除完整交接一致外，公开目录不得含调试映射、`sourceMappingURL` 引用，也不得混入任何内部调试资料（路径或文件名带 `debug/internal/private/调试/内部/排障` 等标记、调试类扩展名、内部调试内容、改名伪装的 Source Map 都会被拒绝，并逐条给出 `code/path/message`）。`pack` 只负责完整拆分与打包，不在打包阶段替验收做公开资格裁定，因此误混入调试文件的候选包仍会落盘，由验收打开时拒绝。
- **内部排障入口（值班员/接班员）**：`sources`、`trace`、`deploy`、`resolve` 等只要求交接档案完整性（`verifyIntegrity`）与故障凭据绑定；即使候选公开目录混入调试文件，其私有映射完好时技术上仍可定位，但旧故障始终绑定 `report` 登记的实际部署回执与获准原档，不会因为候选存在而改落到候选资料上。

常用命令：

```bash
# 公开验收：严格核验（失败退出码 1），或查看结构化检查报告 / 简报地图覆盖
node scripts/release-set.mjs verify  ../out/R1
node scripts/release-set.mjs check   ../out/R2-candidate     # 完整报告（issues、coverage、bulletinMap）
node scripts/release-set.mjs maps    ../out/R1              # 逐脚本地图是否齐全，重点核对简报地图

# 内部排障：先核对清单，再看源码清单与行列定位
node scripts/release-set.mjs sources ../out/R1 assets/desk-DDY6u7uB.js
node scripts/release-set.mjs trace   ../out/R1 assets/desk-DDY6u7uB.js 1 406

# 版本/档案核对
node scripts/release-set.mjs compare ../out/R1 ../out/R1-copy
node scripts/release-set.mjs locate  ../out <公开脚本相对路径> <SHA-256>
```

排障人员先核对交接清单，再用 `sources` 查看本次发布的源码清单。故障单已有生产脚本路径及从 1 开始的行列时，用 `trace` 核对私有源码位置（返回的 `original` 行列同样从 1 开始）。值班员可用 `compare` 对比两次已校验的发布交接，清单分别显示同路径公开文件和私有映射的增删与变化；用 `locate` 在交接目录的上级目录按生产文件路径及 SHA-256 找候选版本，同一脚本可出现于多个版本，命令返回所有匹配交接（含各自的公开资格），供值班员结合故障来源核对。

### 值班档案、验收记录与来源裁定

值班档案是一个独立目录（示例 `../duty`），下设 `deployments/`、`incidents/`、`resolved/`、`acceptances/`。

```bash
# 值班员完成公开站点部署后，登记一份指向该交接目录的发布回执
node scripts/release-set.mjs deploy ../duty D-OLD public-site ../out/R1
# 故障单登记实际部署回执、公开脚本及行列
node scripts/release-set.mjs report  ../duty I-BULLETIN D-OLD assets/desk-DDY6u7uB.js 1 406
# 读取私有调试资料并保存定位结果（结果追加 release/releaseName/digest 等来源字段）
node scripts/release-set.mjs resolve ../duty I-BULLETIN

# 发布员打开候选并建立/重新核验本次发布的验收记录（拒绝也会落盘，退出码 1）
node scripts/release-set.mjs accept  ../duty ACC-R2 ../out/R2-candidate
node scripts/release-set.mjs acceptance ../duty ACC-R2     # 读取验收记录
node scripts/release-set.mjs acceptances ../duty            # 列出全部验收记录
# 修复（单独替换调试资料、重新打包干净候选）后：重开同一记录，再对新目录重新核验
node scripts/release-set.mjs reopen  ../duty ACC-R2
node scripts/release-set.mjs recheck ../duty ACC-R2 ../out/R2-fixed

# 接班员对“同一实际旧部署的第二份私有档案”重新确认所用档案
node scripts/release-set.mjs confirm ../duty I-BULLETIN D-OLD-COPY   # 回执号可省略（确认原回执）
node scripts/release-set.mjs incident ../duty I-BULLETIN
node scripts/release-set.mjs board    ../duty                           # 值班看板 JSON
```

`accept`/`recheck` 只运行发布资料检查并把每次裁定追加到验收记录的 `history`（打开→拒绝→重开→重验），**不读取也不引用** `resolved/` 等内部办结状态：内部办结不能作为公开准入资格。`confirm` 只允许在公开产物摘要清单完全一致的回执之间确认（同一实际旧部署先后交付的两份私有档案）；试图把旧故障改指到内容不同的候选回执会被拒绝，且不会覆盖已确认档案。`resolve` 优先使用接班人确认的回执，并再次校验版本与摘要绑定，保证旧故障落在获准原档（或与其同内容的已核副本）上。

### 值班台（内部 Web 入口）

```bash
# 先把真实公开站点以静态服务器跑在另一个端口（例如 8123，根目录是 R1/public）
python3 -m http.server 8123 --bind 127.0.0.1 --directory ../out/R1/public
# 启动值班台（默认只监听 127.0.0.1:5180），并告诉它真实公开站点地址
node scripts/release-set.mjs serve ../duty --port 5180 --site-url http://127.0.0.1:8123
# 或：npm run release:duty -- ../duty --port 5180 --site-url http://127.0.0.1:8123
```

浏览器打开 `http://127.0.0.1:5180/duty.html`。值班台聚合验收记录、发布回执、故障单与定位结果：

- 每条简报故障显示来源裁定徽标：`采用获准原档`（绿色，含具体档案目录/回执/渠道）、`已确认档案·待办结`（黄色）或 `误用候选资料/凭据不符`（红色）；
- “从公开站点取简报正文”经服务端代理抓取真实站点的 `desk.html` 与简报脚本并取兜底正文（`北岭步道开放`），可与公开页面 `#published` 对照；
- “从简报故障打开位置”调用内部 `trace` 与私有 `sourcesContent`，展示 `bulletin.js/desk.js` 对应源码行并高亮；
- 档案核对按公开产物完整摘要分组：同一实际旧部署的两份私有档案同组展示，候选包单独成组并标注公开资格；
- 页面内可直接执行重开/重验验收、重新确认档案、办结定位，动作与 CLI 走同一套逻辑。

HTTP API：`GET /api/board`、`/api/config`、`/api/acceptance?id=`、`/api/incident?id=`、`/api/deployment?id=`、`/api/source?release=&artifact=&line=&column=`（仅限档案已登记的交接目录）、`/api/site/bulletin?base=<公开站点>`；`POST /api/accept`、`/api/confirm`、`/api/resolve`。值班台是内部入口，公开静态站点不提供任何私有映射或源码接口。

### 端到端情景自检

`node scripts/release-e2e.mjs`（或 `npm run release:e2e`，默认先以 `INTERNAL_DEBUG=1` 构建）在 `/tmp/release-e2e` 重建完整叙事并断言 31 项结果：R1 原上线版本与两份同内容私有档案、混入 `internal-debug.txt` 的 R2 候选被 `verify`/`accept` 拒绝、候选私有映射仍可内部 trace；路径 A（先用 R1 原档办结，内部办结后重验污染候选仍被拒绝，再替换调试资料、重开记录并对修正包重验通过）与路径 B（待核→确认后到的 R1-copy→续办，改指候选被拒，办结后污染候选重验仍拒绝）各自的验收历史、看板来源裁定、公开站点正文代理与源码位置。
