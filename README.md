# abiFlow

面向电商独立站运营者的人机协同桌面工作台：本地优先，Tauri 2 + React + Rust + SQLite。

状态：**v0.9（内部测试版，未公开）**。已具备可用的 SOP 编辑与执行闭环、运行时结果面板、MCP/REST 工具接入与中英双语；尚未做子流程期 2/3、签名与自动更新，GA4 仅假数据链路验过。

## 已具备功能

- **SOP 编辑与执行**：ReactFlow 编辑器（增删节点/连线、改 config/when、坐标持久化、未保存提示）；执行状态机、调度（cron / interval）、人工门与审计。
- **运行时结果面板（期 1）**：右侧常驻、自动跟随当前 run，看板 / 甘特 / 状态机三种视图点选；已完成 run 自动回退到有输出的步骤。
- **人工干预**：低置信度/原地打转熔断转人工；打回两轮进入人工仲裁；pause / resume / takeover / change_path 保留上下文；资金与不可逆动作永不自动执行。
- **工具接入**：MCP 客户端（JSON-RPC 2.0，stdio + http 双传输）、MCP 工具发现与导入、内置 filesystem / shell / browser；平台预设（Shopify / WooCommerce / GA4）；REST 桥 M2（公网 HTTPS-only）；CodeBuddy serve HTTP-SSE。
- **凭据**：按名从 secrets.env 读取并透传给工具，不注入进程环境；用户管理含角色、密码 hash、首个用户强制管理员、最后管理员不可降级。
- **数据**：SQLite 16 表（v8 schema）；持久化真事件源 `event_inbox`，保留 60s 防抖与 id 幂等。
- **多语言**：中英双语，日期本地化，`npm run check:i18n` 全部通过。
- **实测过的外部连接**：Shopify 测试门店只读（商品/订单/门店信息）；GA4 为假数据链路验证。

## 设计边界

- 本地优先：业务数据在应用数据目录的 SQLite 中；凭据按名读取，当前仍落盘在用户自己的 secrets.env（明文，v0.9 接受范围）。
- 资金动作永不自动执行，始终停在人工确认门；不做合规判定；不跨店比绝对值。
- 公网 REST 桥仅 HTTPS；向恶意对端发 HTTPS 的问题不在 v0.9 范围。
- 真事件源目前无真实 webhook / MCP push 生产者，需用户自行接入。

## 已知限制（v0.9）

- 未签名：macOS / Windows 首次打开需手动放行；Tauri updater 留 v1.0。
- 子流程（结果面板期 2/3：`NodeType::SubSop`、迁移 `009`、执行器重构、编辑器树形展示）与深度/递归限制留 v1.0。
- GA4 真 property / token 未验；`sop-llm-smoke` 因免费档 429 未跑通，属外部限流非代码问题。
- 偶发测试 `domain::llm::tests::openai_compatible_request_and_parse`（假 server 只读一次）单列不修，测试基线 `--skip` 该项。

## 开发

需要 Node 22+、Rust 1.77+ 与各平台 WebView 依赖。rustup 若用 `--no-modify-path` 安装，先：

```sh
export PATH="$HOME/.cargo/bin:$PATH"
npm install
npm run tauri dev
```

常用命令：

```sh
npm run check:i18n   # 中英字典键一致性
npm run build        # 前端类型检查 + 打包
cargo test           # 后端单测（在 src-tauri 目录）
npm run tauri build  # 本机平台安装包
```

后端单测基线：`172 passed / 0 failed / 2 ignored`（跳过已知偶发项时）。

## 许可

**AGPL-3.0-only** —— 见 [LICENSE](LICENSE)。
