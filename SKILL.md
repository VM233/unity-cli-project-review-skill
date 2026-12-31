---
name: unity-cli-project-review
description: "Operate Unity through official CLI/Pipeline, repair CLI faults, add missing CLI capabilities, manage durable jobs and package adoption, and review owned script/resource folders. Apply to Unity automation and CLI failures or capability gaps; excludes gameplay design and reorganizing third-party plugins. 官方 Unity CLI 故障修复、能力补齐与项目审查。"
---

# Unity CLI 与项目审查

通过官方 Unity CLI 操作正确的 Unity 项目，取得可读回的完成证据，并审查项目自有脚本与资源的分类。此 skill 提供操作流程；用户请求和仓库规则决定权限，当前工具 schema 决定参数及结果契约。

## CLI 故障立即修复，缺失能力直接补齐

- 维护正在共用的队列模块时按[等待期间更新工具](references/editor-queue.md#等待期间更新工具)逐文件预检静态依赖。新增导出后再接入调用者，移除最后一个调用后再删除导出。

- 已授权任务遇到 CLI 调用、连接、绑定、catalog/schema、错误映射、持久 Job 或调用端问题时，立即归因并修复；所需 CLI 功能缺失时，直接在权威 owner 补齐正式能力，再继续原任务。不要询问用户“要不要修 CLI”“要不要补命令”或“是否改用手工操作”，不要把问题登记、建议或临时绕行当作完成。
- 先核对当前 help、catalog、请求、revision 和原生错误，区分调用误用、暂时未就绪、真实缺陷与能力缺口。修正误用的调用方，保留暂时中断的原 Job；确认缺陷或缺口后修对应 producer/contract，不把正常业务拒绝当成 CLI Bug，也不盲目重发变更请求。
- 读取 [CLI 修复与能力补齐](references/cli-repair-and-extension.md)，闭合实现、注册、typed schema、错误与生命周期、受影响 consumer、聚焦回归和文档；按当前请求及适用规则已授权的范围完成发布、接入和正式请求重跑，不为这些技术处理再次提问。
- 只有无法自行取得的必要源码、凭据、上游写权限、不可替代环境或未授权的破坏性/产品选择才是阻点。先完成仍可执行的归因和修复，准确说明具体缺口；不能用工具报错或“功能不存在”本身作为交回用户的理由。

## 先确定入口与所有权

- 可导入文件写入、刷新、编译和测试先按[多对话队列与手动刷新](references/editor-queue.md)提交到对应项目，检查当前票和手动刷新状态。用 `plan verify` 或 `plan automation` 提前核对冲突。按[对话轮转](references/editor-queue.md#排序和开销)，票外准备并优先[共用编译](references/editor-queue.md#共用同一次编译)和[复用已确认的单项结果](references/editor-queue.md#复用单项检查)。独立资源和源码按[文件写入条件](references/editor-queue.md#手动刷新与源码写入)用 `begin <范围> --files <路径...>` 并行落盘。忙时已登记且互不依赖的文本输入可用 `submit patch <范围> --independent` 排队。若测试依赖尚未完成的补丁，用 [`verify <角色> --after-patch <补丁 id>` 绑定该补丁](references/editor-queue.md#让测试依赖指定补丁)，仅凭排队顺序无法保证补丁成功。长时间等待时用 [holds 只读查看持票进度和运行测试的匿名分项计数](references/editor-queue.md#持票进度与长时间等待)，也可用 `wait <本人票 id>` 接收前票进展，不按时长或缺少进度抢占。不会触发 Unity 导入或刷新的文档、证据附件和外部工具可[直接并行编辑](references/editor-queue.md#直接并行编辑)，无需排队、文件登记、分段申请或等待确认。共用测试入口先用 [`files impact <角色> <Tools/文件>` 查看排队票和运行票](references/editor-queue.md#共享工具的可选提示)，准备好改动后用 [`files guard-entry` 核对原文并避开同一入口的运行和恢复](references/editor-queue.md#保存正在共用的测试入口)，保存后立即归还。只改本人负责的内容，保留其他改动。Unity 输入按[跨票文件归属](references/editor-queue.md#跨票文件归属)在写入前查目标并登记，提交前核对实际差异，交付后归还。取票和迁移检查点返回时查 `fileNotice.risks`，新增调用点落盘前按路径复查 `files check`。已有登记者的文件先协调分段，`files pending` 为空不代表可直接写入。只需交付后接手时，按 `files check` 的 `releaseContacts` 在本地队列请求归还或在票外等候。收到 `release-request` 时核对实际交付，仍需持有就用 `files ack` 说明预计条件，发布后复查 `claimReview.releaseRequests`。有文件登记时，单票等待、迁移检查点和编译收尾分别用 `wait <id> --until-request`、`checkpoint <id> --until-request`、`finish <id> compile --until-request`。收到 `section-request` 只结束等待，按回执 `sectionWait` 续等，禁止重发编译。`--submit-verify` 联合提交后直接等新票。多票用 `reviews watch --mine`。检查点回到 `held`、票外长时间准备或两次测试之间仍保留登记时，在当前对话并行运行只读的 `files watch`。收到分段提示就核对 `files pending`，不等下一张写票。处理后按需续等，逐票取回结果。同文件还需独立迁移时，按[分段与交接](references/editor-queue.md#同文件分段与交接)核对基线行与提交范围。已接受的分段出现 `releasedSections` 时，先用 `files recheck` 核清余差，再按预览转为独立登记。直接写入 C# 后可用 `files written` 记录本批实际文件，互不依赖的文件可加 `--independent` 分别检查。对话转移或迁移超时时先查 `reviews`，按[对话迁移与超时复核](references/editor-queue.md#对话迁移与超时复核)核验交接和原票恢复。普通写票出现 `reviewBy=verified-successor` 时，按[接手已中断的普通写票](references/editor-queue.md#接手已中断的普通写票)核实并以失败归还。不得替换身份、清除活动票或另排重叠迁移。迁移或预排验证票用 [`wait <id> --until-errors` 提前读取本轮错误位置](references/editor-queue.md#读取各轮编译错误位置)，只在可导入目录外准备补丁，按 `errorPreview.resume` 或 `after.errorPreview.resume` 续等。双端迁移最终编译可用 [`--until-repair` 查看失败端修复条件](references/editor-queue.md#双端最终编译期间提前修复失败端)。`needs-root` 需要原持票人核实并声明本端私有目录，只有 `open` 许可允许通过 `repair` 提交本轮补丁。已备齐私有源码修复时可按 `recompileCommand` 选择 `--recompile`，待双端复核后原票自动复编一次，上一轮预排验证须重提。本票编译失败时用 [errors 按端和轮次取全可定位的编译错误](references/editor-queue.md#读取各轮编译错误位置)。重编前用 [notices 查看同端编译错误及写入记录](references/editor-queue.md#跨票编译错误)，核对后再安排修复和复验。共享工作区首次暂存前按[多仓发布与暂存冲突](references/editor-queue.md#多仓发布与暂存冲突)给 `publish scan` 和 `publish begin` 传 `--paths -` 及角色路径清单。已有无关暂存直接保留，旧调用报 `preexisting-index` 时带清单继续。核对暂存对象后用 `publish commit` 提交已审内容，禁止对混合索引整库提交。推送前用 `publish verify` 复核提交和配套消费者。归还发布权后先看 `sectionRequests` 和 [`claimReview.clean` 中仍由本人登记的干净路径](references/editor-queue.md#发布后核对剩余登记)，核实分段和后续工作后及时释放已交付的文件。跨批次用 `files retained` 复查，按任务核清 `claimReview.releaseGroups` 后可一次归还选中项。双端同一文件同一分段可用 `files lines both` 预览，再按两端的审批状态分别或成对处理。首次采用只修改已获授权的项目。
- 读取仓库 `AGENTS.md` 及本次命中的安全、代码、资源和 package 规则。确认真正含 `Assets`、`Packages`、`ProjectSettings` 的 Unity 根目录，不能用 monorepo 根或窗口标题代替。
- 以规范化绝对路径绑定每次调用。先用官方 `unity status --project-path <absolute-project>` 确认当前实例；没有可用 Editor 时按项目已有启动规则处理，不擅自打开额外窗口。
- 官方 Unity CLI 与 `com.unity.pipeline` 是唯一传输。通用 Automation、framework 领域工具和项目编排分别回到各自 owner；不能用直接 socket/HTTP、鼠标菜单、通用 execute-code 或临时项目脚本补缺失能力。
- 同一任务已经授权的实现和必要验证直接完成；发布、全局偏好、第三方仓库和其他项目仍按实际授权处理，本 skill 不额外授权。

## 选择本次流程

- **调用、发现或连接**：读 [CLI 调用与 Job](references/cli-and-jobs.md)。按需查少量候选，再读取一个精确 contract；重复调用复用官方 NDJSON shell。故障或能力缺失同时执行上面的直接修复要求。
- 需要 JavaScript 调用端时复用 [官方 CLI 客户端](scripts/unity-cli-client.mjs)，显式创建和关闭实例。连接退役后显式 reconnect 保留客户端身份及已有回调，或创建新实例并同步全部调用者；不得靠改变 import URL 参数重启。保留原生 polling 元数据，重连后只续查原任务，不重发不确定的变更；区分传输、领域与作业终态。
- Windows 大参数使用该客户端的 `automationFromFile` 与正式 `arguments_file`；调用方持有项目 Temp 中的 UTF-8 JSON，收到响应后清理，不确定结果时保留核对，不能把长 JSON 继续塞进子进程 argv。
- **新增/调整脚本、资源或目录**：读 [目录分类与审查](references/folder-organization.md)。默认盘点 Assets 根层，并递归审查 Scripts、Editor、Resources、GameResources、Game Resources 中存在的范围。外部插件、package 和供应商资源保持原布局。
- **代码、package 或工具变更后的验收**：读 [验证与采用](references/validation-and-adoption.md)。复用正式审查 owner，按风险执行编译、聚焦回归和消费端采用；不能把传输成功当作业务成功。

目录审查须在日常任务收尾执行，也应由已有项目内容验证入口组合通用 owner，不能复制另一个扫描器或只在有人主动提醒时检查。检查超限意味着要判断职责和内容是否混杂，不授权自动搬动文件，也不要求把同类目录机械拆成数字分箱。

## 缺陷与收尾

向用户反馈性能测试时，按[其他游戏与图形负载](references/editor-queue.md#其他游戏与图形负载)核对本票 `testEnvironment`，标注可能同时运行的其他游戏、实际负载和采样缺口。保留原判，避免把同一时段的活动直接说成卡顿原因。

保持既有用户改动，不编辑 PackageCache，不顺带升级未授权的消费项目。修复或补齐后必须恢复原任务，用正式 CLI 证明原失败请求或原缺失能力已经可用；改代码、单元测试或登记问题均不能单独证明闭环。

交付说明实际改变、已采用 revision、完成的检查及剩余问题。区分静态、编译、正式 CLI 调用与运行画面证据。目录报告需列出真正扫描的范围、配置来源、超限计数及分类依据；未完成、被截断或尚未检查的部分不能报为通过。
