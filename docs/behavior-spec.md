# Remote 预期表现表

> **规范依据**：本文件遵循 `Chrona/docs/specs/README.md` 中的预期表现表规范。只描述外部可观测行为，后续测试标题引用 `[REMOTE-NNN]`。

- **模块 / 子系统**：`remote`
- **仓库位置**：`chrona-module-remote`
- **ID 前缀**：`REMOTE`
- **最近核对**：2026-12-05（commit: `3a59b4c`，含当前工作区未提交改动）

初版核对以静态证据为主。仓库现有 Bun 用例以 `*.test.ts` 命名，浏览器用例为 `*.browser-test.ts`，仓内没有 `*.bun.test.ts`，Provider Kit 另有共享传输层测试。`REMOTE-017` 的构建回归已在 Linux x64 glibc 环境运行，Linux arm64 尚未运行。

## 1. 职责范围与非目标

- **职责范围**：维护远端主机配置，登记远端 Pi 及已启用的 Codex Provider，桥接远端会话、事件、历史、本地已准入的工具、文件检查及控制操作。发行材料包括模块与独立 Bun daemon。
- **明确非目标（Out of Scope）**：Run 排队、预算及确认审批由 kernel 和消费应用负责。Remote 当前不提供 completion、native、图像输入及原生交互能力。远端执行目录与本地 Chrona 文件系统分属各自环境；共享协议与守护进程行为见 `chrona-provider-kit/docs/behavior-spec.md`。
- **合同依据**：`schema.ts`、`hosts-config.ts`、`application.ts`、`daemon-cli.ts`、`build.ts`、`runtime.ts`，Chrona `packages/contracts/src/steward/agent-provider.ts`、`local-runtime.ts` 及 Provider Kit `src/transport/remote-protocol.ts`。

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| REMOTE-001 | 主机字典键是 `slug`，内核将 `hosts` 转为配置行；操作回执和能力发现保存在 `provider` 私有数据树 | `hosts` 读取，`settings.validate` 预检后由配置发布添加、编辑 | 仅需键和 `endpoint`；名称默认用键，默认启用、手动更新。主机视图按 slug 排序，含规范化地址和 `tokenConfigured`；预检不把缺省字段写回配置 | 无效字段拒绝，最多 50 台有效主机；返回视图只含凭据配置状态 | `Unit` `hosts-config.test.ts` 和 `application.test.ts`（`[REMOTE-001]`，覆盖配置视图、重启、无效配置及 50 台容量） | `tested` |
| REMOTE-002 | 已配置主机 | 代际登记、保存、更名、移除及重新添加 | 使用稳定的 `remote-<slug>-pi` 标识登记 v1 Provider，公开会话、恢复、实时历史及检查能力；仅为报告可用图片能力的 Pi daemon 声明图片输入；重新添加恢复原标识 | 激活及配置变化按完整配置清理旧版 ID 和已删除主机的所有驱动，离线或停用仍保留；移除后健康不可用且不再声明检查接口；登记失败暴露冲突，暂时登记失败可刷新重试 | `Integration` `application.test.ts`（`[REMOTE-002]`，激活、移除、恢复原标识及登记重试） | `tested` |
| REMOTE-003 | 主机有未结算对话 | 修改该主机的 URL 或移除 | 返回 `conflict`，保留既有连接信息及未结算对话；结束后可进行修改或移除 | 未知停止的对话继续受此约束；禁用使新调用不可用 | `Integration` `application.test.ts`（`[REMOTE-003]`，真实应用与 loopback daemon，覆盖未知停止、主机变更冲突、禁用及终态释放约束） | `tested` |
| REMOTE-004 | 主机已启用且凭据存在 | `health`、`test-host` 或设置中的测试连接 | 返回结构化健康状态；测试连接显示成功、耗时及模型页数量或模型暂不可读，设置显示在线、离线、待测试、已停用或缺少凭据 | 未配置凭据、禁用或 daemon 不可达时 `available:false`；不公开凭据值 | `Integration` `application.test.ts`（`[REMOTE-004]`，通过本机 daemon HTTP 夹具验证健康、设置状态、缺凭据及失败） | `tested` |
| REMOTE-005 | kernel 已准入远端会话 | `start` | 返回同一 operationId，使用已准入主机、远端目录、会话及模型信息；本地委托引用保留在本地主机；普通会话在远端支持时按原格式转发图片给 Pi | 配置变更、旧 daemon 收到图片、受限会话带图片或超过协议限制时返回 `unavailable`；原 operationId 输入不同返回 `conflict` | `Integration` `application.test.ts`（`[REMOTE-005]`，实际应用与 loopback daemon 验证远端参数、保留本地委托、相同请求重试与变更冲突、配置/图片/协议拒绝与能力协商）；`chat.integration.test.ts` | `tested` |
| REMOTE-006 | 远端会话在运行并产生事件 | 读取 `status` / `transcript` | `outcome:null` 表示尚未结算；协商支持后实时投影工具参数预览（含 codemode 代码结构）、字符数及执行阶段，生成开始时通知一次以唤醒读取，旧端不发送新字段；实时文本可附 `partial:true`；已完成的历史可按页读取，保存模型输出 `messageId` 及脱敏的批次结果明细，异步子代理的完成通知沿用启动回执的投影标识 | 旧历史无需新字段。重复事件不重复加入持久历史，断连期间保持等待，恢复后继续读取原操作的事件 | `Integration` `application.test.ts`（`[REMOTE-006]`，真实应用重连后读取状态与事件、实时 partial、持久历史分页及重复帧拒绝）；`chat.integration.test.ts` | `tested` |
| REMOTE-007 | 原 Run 有已准入的本地工具或 hook | 收到远端工具请求或启动 hook | 本地执行已准入的工具，保留调用身份并回传结果；支持远端启动 hook 时传递本地贡献 | 未准入请求得到拒绝；未知工具结果返回无法确认，已保存结果可重新投递；已结算或正在停止时不再开始远端工具工作 | `Integration` `application.test.ts`（`[REMOTE-007]`，真实应用与 loopback daemon 验证原回调和委托身份、未准入拒绝、未知工具结果、已保存结果以同一调用身份重投及停止/终态阻止新派发）；`daemon.test.ts`、`chat.integration.test.ts` | `tested` |
| REMOTE-008 | 原会话仍活跃 | `inject` | 返回 `accepted:true`，继续既有会话 | 如果传输控制不能确认，返回 `unknown`，不把控制请求当已成功执行 | `Integration` `application.test.ts`（`[REMOTE-008]`，经原操作注入，成功回执及传输失败的 `unknown`）；`chat.integration.test.ts` | `tested` |
| REMOTE-009 | 用户请求取消 | `abort` | 返回 `requested:true`；派发前取消可直接结算失败，派发后继续观察原远端会话直到得到结算 | 断连时控制结果未知，继续停止对账；收到回执不能证明停止；已结算操作再次取消返回请求已接收；仍持有空闲 Pi 时先确认进程退出 | `Integration` `application.test.ts`（`[REMOTE-009]`，派发前取消及重启后无派发，派发后未知停止、回执与终态的区分及重复取消）；`daemon.test.ts`、`chat.integration.test.ts` | `tested` |
| REMOTE-010 | daemon 产生 `settled` 事件 | 查询状态、`release` 或模块重启后继续 | 本地可读 `finished`、`failed`、`timed_out` 或 `unavailable` 的已保存结果，已结算后可释放远端事件资源；空闲 Pi 保留至复用、空闲到期或确认停止 | `release` 返回 `released:true`；未结算时不清理在途工具，远端释放失败记入日志，原终态保留 | `Integration` `application.test.ts`（`[REMOTE-010]`，四种终态持久化、重启后读取及释放、未结算不请求远端释放、失败诊断及原终态保留、在途工具经提前释放请求后仍完成交付）；`daemon.test.ts` | `tested` |
| REMOTE-011 | 派发回执丢失或模块重启时操作未结算 | 重试同一操作、读取状态 | 使用原 operationId 进行状态及事件对账；已派发的操作保持原远端身份 | 未确认终态保持 `outcome:null`，不可据连接失败推断停止；不更换身份猜测重放，未派发且无法恢复的操作可结算 `unavailable` | `Integration` `application.test.ts`（`[REMOTE-011]`，丢失派发回执后保留原 operationId、相同输入恢复、状态未确认时保持 null、事件续读及历史恢复）；`daemon.test.ts`、`chat.integration.test.ts` | `tested` |
| REMOTE-012 | 有启用主机及匹配 revision | `inspect` v1 `models`、`environment`、`directories`、`file` | 返回所选远端主机的模型分页、环境、目录及有界文件内容；本地视图带远端主机身份 | 旧 revision、无效 scope 或移除主机返回 `conflict`，未知查询 `invalid`；连接失败显式返回错误 | `Integration` `application.test.ts`（`[REMOTE-012]`，四种检查、模型分页、调用范围与 HTTP 失败） | `tested` |
| REMOTE-013 | 用户查看已准入的远端文件或目录 | `inspect` v1 `preview` | 返回所选主机绑定的临时预览引用，消费方可读取状态、目录或文件流 | 文件 revision 改变、主机离线或有效期届满时明确失败；不切换到另一主机读取 | `Integration` `application.test.ts`（`[REMOTE-013]`，两个 loopback 主机验证原主机的状态、目录和 Range 文件流、引用单次消费、版本冲突、超时和离线时无回退） | `tested` |
| REMOTE-014 | daemon 发行材料与必要宿主资源就绪 | 启动 daemon | 启动指定监听地址，输出 `listening` 事件与 URL；保留 `--pi` 指定的入口路径，链接更新后新启动的 Pi 进程及模型探测使用新目标；连接通过凭据授权，可选 TLS | 缺少必要配置、Pi 可执行文件、进程监督资源或 TLS 配置不完整时启动失败；无法实际监督进程时拒绝执行 | `Integration` `daemon.test.ts`（`[REMOTE-014]`，本次构建发行 daemon，验证监听公告、HTTP/TLS、凭据、缺配置/Pi/监督资源/配对证书及监督失效时不执行） | `tested` |
| REMOTE-015 | 主机登记、操作连接、回调或远端释放出现失败 | 读取公开工具结果及运行日志 | 明确错误分类或未确认状态；相应记录包含组件、事件和失败原因 | 对账可随连接恢复继续；隐藏敏感值，不将失败描述推断为成功 | `Integration` `application.test.ts`（`[REMOTE-015]`，真实应用与 loopback 验证登记失败时继续处理其他主机、刷新恢复、回调与 HTTP 失败的结构化日志、凭据隐藏、原操作重连及释放失败保留终态） | `tested` |
| REMOTE-016 | daemon 通过 `--codex` 配置 Codex CLI | Remote 同步主机并选择 `remote-<slug>-codex` | 分别登记 Pi 和 Codex；以独立的 Codex 线程提供模型分页、实时文本、续接、注入与中断，已有 Pi 操作沿原路由读取 | Codex daemon 宣告图片能力时传输内联图片；线程绑定 Chrona 会话，原生执行使用工作区可写沙箱且禁用交互授权，受限委派与 Chrona 工具不接入 | `Integration` `codex.test.ts`（`[REMOTE-016]`） | `tested` |
| REMOTE-017 | 在 Linux x64/arm64 或 macOS 上准备原生 guardian | 独立发布 daemon，应用标准构建按声明摘要收录该文件 | `daemon.js` 内嵌本机可用的 guardian，构建通过运行 Bun 验证本平台的停止范围。可用绝对路径 `CHRONA_PROCESS_HELPER` 指定制品，也可由原生 C 工具链构建 | 指定 helper 无法使用，或本机构建及默认预构建制品都无法提供可用的 guardian 时，构建报错且不写出新的 `daemon.js` | `Integration` `build.test.ts`（`[REMOTE-017]`，缺失、显式 helper、Linux 架构不匹配及 macOS 缺少组停止证明） | `tested` |
| REMOTE-018 | 启用主机的 Pi daemon 宣告 `commandsVersion: 1` | 登记 Provider，按活动 operationId 调用 `inspect` 的 `commands` v1 | 仅为该 Pi Provider 登记 run scope，转发固定操作对应的命令目录 | 旧 daemon、Codex 和移除的主机不声明此能力；查询拒绝错误 Provider、未派发、停止中或已结束的操作 | `Integration` `application.test.ts`、`daemon.test.ts`（`[CHAT-080]`） | `tested` |
| REMOTE-020 | Pi daemon 宣告模板预览 | 当前 operation 按名检查 template v1 | 读取已登记模板正文，不启动模型 | 结束后失效，旧 daemon 不宣告 | Integration restricted-runner.test.ts CHAT-088 | tested |
| REMOTE-021 | 托管节点收到指定版本 | 准备更新、取消或等待空闲 | 只从固定官方源下载并比对 SHA-256，排空 Pi、Codex 和在途请求 | 拒绝非授权、参数扩展和摘要错误，未结操作不强停 | `Integration` `maintenance.test.ts` | `tested` |
| REMOTE-022 | 用户配置主机 | 选择策略或确认行操作 | 持久保存目标与回执，测试连接更新版本信息，成功登记后确认试运行 | 旧节点提示迁移，过时操作拒绝，失败或回滚后停止自动重复尝试同一版本 | `Integration` `maintenance.test.ts` | `tested` |
| REMOTE-023 | 独立启动器管理节点 | 准备服务迁移、切换、验证、恢复 | 复用原启动参数，失败恢复上次确认版本 | 不覆盖旧安装，试运行未确认不接收任务，启动器重启后放弃未确认版本 | `Integration` `maintenance.test.ts` | `tested` |
| REMOTE-024 | 用户启动普通对话、受限委派或测试连接 | 读取模型或续接 | 普通对话按节点环境执行，受限入口严格绑定版本，入口和配置更新后淘汰旧目录与空闲进程，项目默认模型遵循目录策略和 Pi 信任设置 | 旧节点提供基础诊断，未授权的环境能力不传入 | Integration · daemon.test.ts、application.test.ts、restricted-runner.test.ts | tested |
| REMOTE-019 | 远端 Pi daemon 已协商 workspace v1 | 检查项目，或由 Chat 请求 detached 工作树 | 仅在支持该能力的远程 Pi 登记并接收请求，沿用 daemon 目录策略，创建直接返回 `{path,base}` | 旧 daemon、Codex、禁用或移除的主机不支持。同一请求键不能切换节点重放 | `Integration` `application.test.ts`、`daemon.test.ts`（`[CHAT-086]` / `[CHAT-087]`） | `tested` |

## 3. 模块级不变量与状态转换

- 主机身份、端点及操作绑定在未结算期间保持（REMOTE-002、REMOTE-003、REMOTE-011）。macOS 在 daemon 存活时使用已确认的本次进程组停止结算。Pi 续接从磁盘恢复。重启后无法确认的操作继续保留原身份和占用，持久停止收据及恢复对账仍限 Linux。
- 未派发 → 已派发 / 终态；已派发 → 等待运行、停止或对账 → 终态。未确认停止继续等待，终态释放主机未结算约束并保留结果（REMOTE-005、REMOTE-009 至 REMOTE-011）。公共 `status` 中 Remote 当前返回 `failure:false`，未知由尚无 `outcome` 或控制的 `unknown` 表达，没有独立的连接中断终态。
- 主机的凭据作用域、目录策略及原 Run 工具授权保持各自边界（REMOTE-001、REMOTE-007、REMOTE-012、REMOTE-013）。
- **关联全局不变量**：[系统不变量](../../Chrona/docs/specs/invariants.md)中的 `INV-001`、`INV-003`、`INV-010`、`INV-012`。

## 4. UI 与交互预期

Remote 不登记独立页面，声明式 Settings 和远端对话由 Web、Chat 消费。以下消费端验收为 `planned`，现有 `integration/chat.browser-test.ts` 包含部分主机设置及 Chat 浏览器测试，本次未运行，也未确认完整五态三视口。

### 4.1 必需状态覆盖

| 状态 | 预期可见表现 | 主要操作 / 下一步 | 验证用例 |
| :--- | :--- | :--- | :--- |
| **空态 (Empty)** | 无主机时显示空集合及“添加远端主机” | 添加主机或返回其他可用 Provider | `Browser` / `Manual` 待补 |
| **加载态 (Loading)** | 主机列表及连接检测有加载反馈 | 等待结果，阻止重复提交 | `Browser` / `Manual` 待补 |
| **错误态 (Error)** | 可辨认离线、缺少凭据、配置冲突或连接失败 | 修正配置、测试连接、返回 | `Browser` / `Manual` 待补 |
| **等待态 (Waiting)** | 保存或测试处理中；会话运行、等待本地决定及断连待对账可区分 | 等待、处理待决定事项或取消 | `Browser` / `Manual` 待补 |
| **完成态 (Done)** | 已保存主机及健康状态可见；会话显示最终消息和可继续入口 | 重新测试、发起或接续对话 | `Browser` / `Manual` 待补 |

### 4.2 布局与文案检查

- [ ] 设置和连接结果文案沿用现有产品约定，失败原因可辨认，无敏感值。
- [ ] `1440×900`、`1024×768`、`390×844` 下添加、测试、保存及主要对话操作可见、控件对齐，手机无横向滚动。本次未验证。

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | REMOTE-001 至 REMOTE-015 | 初版建立，记录当前能力、状态边界及自动化验证缺口 |
