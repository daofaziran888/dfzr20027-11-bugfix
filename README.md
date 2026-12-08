# 防汛装备检查记录助手

检查员在现场记录防汛装备存储状态、缺损情况与调用记录，支持离线数据恢复。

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
| 装备仓库 | `warehouse` | 仓库 | 仓库名称、所在地址、负责人 |
| 沙袋登记 | `sandbag` | 沙袋 | 仓库编号、规格、总数 |
| 水泵管理 | `pump` | 水泵 | 设备编号、型号、功率 |
| 救生衣管理 | `lifejacket` | 救生衣 | 仓库编号、规格型号、现有数量 |
| 发电机组 | `generator` | 发电机组 | 设备编号、功率、存放位置 |
| 照明设备 | `light` | 照明设备 | 设备编号、类型、存放位置 |
| 帐篷物资 | `tent` | 帐篷 | 仓库编号、帐篷类型、现有数量 |
| 检查点位 | `point` | 检查点 | 点位编号、点位名称、所属河段 |
| 巡检记录 | `patrol` | 巡检日志 | 点位编号、检查日期、检查员 |
| 缺损登记 | `damage` | 缺损记录 | 装备类型、缺损数量、缺损原因 |
| 装备调用 | `apply` | 调用申请 | 调用装备、调用数量、调用目的 |
| 归还登记 | `giveback` | 归还记录 | 调用编号、归还数量、损耗数量 |
| 气象预警 | `warn` | 预警信息 | 预警类型、预警等级、发布时间 |
| 演练记录 | `drill` | 演练记录 | 演练日期、演练地点、参与人员 |
| 应急通讯 | `contact` | 通讯录 | 姓名、单位、职务 |
| 车辆管理 | `vehicle` | 应急车辆 | 车牌号、车辆类型、载重 |
| 医疗装备 | `medicine` | 医疗装备 | 装备名称、规格、现有数量 |
| 值班安排 | `duty` | 值班表 | 值班日期、班次、值班人员 |
| 离线草稿 | `draft` | 草稿记录 | 点位编号、创建时间、数据内容 |
| 导出报告 | `export` | 巡检报告 | 报告名称、报告周期、生成日期 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `flood-control-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

## 双窗草稿冲突与离线恢复（/desk）

手机桌面图标（独立 PWA 窗口）与浏览器标签交替编辑同一份原观察（如西闸 P12）时，旧窗口离开前台
（`pagehide` / `visibilitychange`）曾用内存旧快照整键覆盖共享草稿，导致回显停在旧笔记、恢复入口
看不到补记、导出内容对不上。`public/desk/` 现按「稳定片段 + 并集合并 + 幂等确认」修复：

- 每次保存只 upsert 带 `id` / `revision` / `updatedAt` 的版本片段（原草稿、图标补记、网页雨后复查等），
  离开前台保存保留原时点 `createdAt` 与作者 `author`；存储提交前再与磁盘做并集合并，旧快照无法删除新片段。
- 同一原观察绑定同一点位，跨点位内容直接拒绝并记录 `cross-point` 审计事件。
- 恢复入口（`#recovery-panel`）列出冲突版本与覆盖审计：可「合并两版并共同提交复查」生成一份带完整出处的
  合并笔记；也可「先确认雨后复查（保留现场时间）」，再把补记交值班员作为关联材料续办。
- 确认按 `confirmKey`（同一轮合并为 `round:<点位>|<日期>`，单版本为 `<kind>:<片段id>`）幂等写入
  IndexedDB `field-notebook-v1/observations`，重复确认只保留一条本机日志；确认先落 IndexedDB 再提交
  恢复状态，不会出现「显示已同步却未保存」。
- 覆盖事件保留肇事窗口、时间与丢失版本，可在审计区「定位那次覆盖」并高亮对应片段；离线重开后，
  已确认记录与待续办补记分别可继续。
- 确认记录会镜像到 `flood-control-patrol:entries` 的 `patrol` / `draft`，使 Vue 端
  「巡检记录」「离线草稿」页面与 CSV 导出和 /desk 本机日志事实一致。
- 页面暴露 `window.FieldNotebook`（`seedP12()` 可载入西闸 P12 标准冲突现场，也可用
  `/desk/index.html?seed=p12&channel=icon` 直接进入）。

纯业务规则在 `frontend/public/desk/recovery-core.js`（无 DOM 依赖），控制器在
`frontend/public/desk/recovery.js`。规则测试：

```bash
cd frontend
npm test            # vitest run，含 tests/field-recovery.test.ts（33 项）
```

端到端验证脚本（Playwright + 本地 Chromium）位于验证环境，覆盖两条处置路径、双窗实时同步、
pagehide 双窗覆盖回归、JSON/CSV 导出与生产构建预览。
