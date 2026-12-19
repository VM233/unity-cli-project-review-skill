# CLI 调用与持久 Job

## 绑定与参数

先从本机安装、项目文档和官方 `--help` 确认 `unity` 可执行文件及当前语法，不猜端口或进程名。官方子命令前后的参数分层不同：

```text
unity --json status --project-path <absolute-project>
unity --json command --project-path <absolute-project> <registered-command> -- <command-options>
```

`--project-path` 属于声明它的子命令，不是 `unity` 的全局 option。命令参数只用当前 help/schema 的拼写，不能从 C# 字段名推断。所有变更命令按 contract 提交精确的 expected project path；dangerous contract 的确认参数也必须显式提供。

将每个官方 CLI 子进程的工作目录设为目标 Unity 项目根目录，同时传递该项目的绝对 `--project-path`。在 Windows 全机枚举报错时，实测从另一项目的目录启动可能漏报仍可达的 Editor。共享客户端分别绑定每个 shell、重连和单次命令的 `cwd`，双端并行时不切换父进程目录。项目脚本仍从协调项目启动，传给 CLI 的文件参数宜使用绝对路径。

可用 `UNITY_NO_CONSENT_PROMPT=1` 避免非交互流程卡住，但不能替用户选择 analytics opt-in/opt-out。项目名、basename、窗口标题和最近连接只供显示，不能代替绝对路径绑定。路径正确仍选错实例时修绑定 owner。

## 渐进发现

1. 官方 CLI 小范围 query/tag/limit 找入口；不列完整命令表。
2. `vm_catalog_list` 使用一个小页和具体 query；继续分页只为补齐本次候选。
3. 对要执行的一个精确名称调用 `vm_catalog_get`，读取 input/output schema、preconditions、effects、error codes、owner 和 completion evidence。
4. 通过当前正式 executor 调用；验证 envelope 与内部 domain 结果两层。合法基础设施入口以当前 CLI 为准，不用固定数量或旧命令白名单限制它。

以下只示意参数分层；执行前以当前 contract 核对：

```text
unity --json command --project-path <absolute-project> vm_catalog_list -- --query folder-organization --limit 4 --offset 0
unity --json command --project-path <absolute-project> vm_catalog_get -- --name <exact-name>
unity --json command --project-path <absolute-project> vm_automation_call -- --command <exact-name> --arguments_json <json> --expected_project_path <absolute-project>
```

用进程参数数组或正确的 shell 引号传 JSON，不能把 `JSON.stringify` 当成 shell escaping。重复调用复用一个官方 shell：

```text
unity --non-interactive --no-banner shell --protocol ndjson
```

按当前协议发送每行一个带相关 ID 的 argv 请求并逐行解析响应；例如：

```json
{"id":"1","argv":["status","--project-path","<absolute-project>"]}
```

不要为每个小调用重启 CLI，也不通过自建 server/adapter 获得另一套传输。

先用只读查询核对当前安装版本的 shell 实际产品。2026-11-12 的本机原始反例是 Pipeline 动态 command 在 shell 中返回 `success:true,data:null`，而相同项目、命令和参数的一次性官方 `unity --json command` 返回完整 catalog；请求中增加 `--json` 也未修复 shell 产品。客户端必须报告 `cli_protocol_invalid` 并保留原始 envelope，禁止把空结果当完成或重放不确定的写入。此版本可显式采用一次性官方 command 执行后续尚未提交的请求和原 Job 查询，仍只走官方 CLI/Pipeline；不得增加第二传输或声称 shell 已修复。待上游 shell 产品改变后重新核对，只读对照不能替代真实写入回执。

Windows 的原生子进程命令行仍有长度上限，即使外层使用 NDJSON shell。
较大参数对象写入当前项目私有 Temp 下的 UTF-8 JSON 文件，通过正式
`arguments_file` 传路径，不能继续把大 JSON 塞进 argv；它与 `arguments_json`
互斥。先核对 facade 当前 schema，Native owner 校验项目归属和文件大小。

## 持久任务

- 保留提交响应的完整 `polling.command` / `polling.arguments`，不要只返回内层 `result` 丢弃它。该原生调用映射是首选轮询入口；当前 `vm_job_status` 在主线程被构建/导入阻塞时仍能读取快照，不能换成需要主线程的 facade 查询然后把阻塞当成 Job 失败。
- 长操作取得 `jobId`、类型、poll route 和 capability 后，先把 capability 存在项目私有临时检查点中，不放进 Git 或公开报告。
- 某些任务首次 authorized poll 才从 queued 获准运行；取得 receipt 后立即按当前 contract 轮询原任务。
- reload、连接暂时中断、日志停止或 CLI 超时都不等于 Job 失败。恢复当前官方连接后继续原 ID/capability；不能创建替代任务或换传输。
- 原任务轮询以 `succeeded`、`failed`、`canceled`、`interrupted` 为终态，也识别 `cancelled`。共享客户端在队列的 `nativeJob` 内为既有脚本将 `canceled` 映射为 `cancelled`，保留 `nativeStatus` 原值。独立调用收到原值。两者都可用 `nativeJobFailed(status)` 识别非成功终态。取消应答不能代替原轮询。见[限时等待与取消](editor-queue.md#原生任务的限时等待与取消)。
- 以 terminal status 和任务自己的 completion evidence 为准。失败、取消、中断分别报告；不靠固定 sleep、进程存活或日志尾部推断完成。
- 取消和清理使用同一个 owner 公布的正式 route。临时资源在成功、失败、取消、reload 和退出时成对闭合，验证 finally 后读回无残留。

Editor 与 Runtime catalog 分离。RuntimeOnly 由运行时 Pipeline/service 提供，不能借运行时命令绕过 Editor 写入边界。Game View 查询、选择已有尺寸、临时尺寸会话与永久偏好维护也必须使用各自 contract；普通验证复用已有窗口，不建立永久验证预设。

Editor 状态读取正式 owner 的 play、pause、transition、compiling、updating、scene 和绝对 project path，不从窗口标题、最近日志或 UI 推断。

Game View 已有尺寸选择不得新增或保存预设；临时任意尺寸会话必须在调用方 finally 中结束，reload/退出由 owner 自动释放。结束后比较完整预设表与用户偏好文件，不能仅恢复选中尺寸就认定无残留。只有用户明确要求永久维护时才进入永久写入契约，并先读取最新保存的全局表及文件版本，保留其他 Editor 的更新。缺少查询、临时会话或清理能力时直接补齐对应 owner，不通过 YAML 改写绕过生命周期。

## 可复用 JavaScript 调用端

[unity-cli-client.mjs](../scripts/unity-cli-client.mjs) 使用 Node.js 18+ 标准库，
只启动官方 shell，不增加 Editor server、HTTP bridge 或新传输：

```javascript
import { createUnityCliClient, redactCapabilities } from './scripts/unity-cli-client.mjs';

const client = createUnityCliClient({ executablePath: officialUnityCliPath, projectPath: absoluteProject });
try {
  // exactContractName / commandArguments 已通过当前 catalog 核对。
  const receipt = await client.automation(exactContractName, commandArguments);
  // 大参数改用 client.automationFromFile(exactContractName, absoluteArgumentsFile)。
  // 调用方持有文件：收到原生响应后清理；超时/不确定结果时保留以供核对。
  await savePrivateReceipt(receipt);
  const snapshot = await client.poll(receipt.polling);
  // 按该 Job contract 判定 queued/running/terminal；公开记录先脱敏。
  await savePublicEvidence(redactCapabilities(snapshot));
} finally {
  client.close();
}
```

已用只读对照确认当前版本的 shell 缺失动态命令结果时，在创建客户端时显式指定
`commandMode: 'oneshot'`。后续 command、contract、automation 和 poll 使用官方
`--json command` 的原生结果。直接 request 仍走 shell。独立命令超时只结束该进程，
错误的 `details.commandMode` 为 `oneshot` 时无须重连。模式在提交前选择，
已有回执只轮询原任务，禁止为探测模式试发变更。

原生 `vm_job_status` 的单次命令退出码为 0 时，若直接返回的 `jobId`、`jobType` 都与查询一致，返回的令牌也无冲突，且无 CLI 错误信封，`success:false` 和 `failed`、`canceled`、`cancelled` 或 `interrupted` 表示作业本身失败。客户端把快照交回原轮询方，仍须检查终态、失败原因和资源回收。进程非零退出、身份不符、结果矛盾或 CLI 报错都不能证明该作业已经结束。

实例拥有自己的进程、请求和关闭状态。JS 宿主可能按文件路径缓存模块，不能假设
不同 query-string 代表新模块。连接退役后可显式 `client.reconnect()`，保留同一
client 对象，让已持有它的轮询回调继续使用新连接；也可显式创建新实例并同步
所有调用者。reconnect 拒绝替换仍活跃的连接，不丢弃在途请求。关闭、进程退出、
管道错误、协议异常和请求期限会明确拒绝待决调用，不自动重发请求，也不取消已
提交到 Unity 的持久 Job。重连本身不重发任何请求；用原始 receipt 调用 `poll`
恢复任务，不能再次提交原变更。默认响应期限为 15 秒，可按正式调用需求显式传
`timeoutMs`（至多 60 秒）；长操作应提交 Job 并用原生轮询，不用扩大期限掩盖错误
入口。宿主重置后，从私有 receipt 恢复。

发现入口使用 `client.command('vm_catalog_list', { query, limit, offset })` 与
`client.contract(name)`；后者核对 found 与原生错误，缺失 contract 时直接携带
原始原因抛错，不向文件写入者返回 undefined。`client.automation` 只调用 catalog
返回的 Automation command。客户端不会猜测或改道重发错误入口。原生错误码和
说明进入异常消息，完整私有 envelope 保留在 `error.details`；公开错误用
`JSON.stringify(error)`，会自动脱敏 Job capability。

`status` 若同时报告无法枚举进程，零实例并不能证明 Editor 已关闭。保留该诊断，
通过同一官方 CLI 对精确项目的只读调用核实连接；可达时用 `editor/state` 读取
实际状态，不因枚举失败创建或重启 Editor。官方 CLI 本身的枚举缺陷须单独记录。

响应以字节分帧后解码 UTF-8，保留跨 chunk 的中文字符；异常 ID、截断和超量响应
不能被静默丢弃。边界与成本见 [client-cost-ledger.md](client-cost-ledger.md)，
回归执行 `node --test scripts/unity-cli-client.test.mjs`。

## 故障与能力缺口

立即执行 [CLI 修复与能力补齐](cli-repair-and-extension.md)，自行完成归因、权威修复或正式能力新增、已授权发布接入和原请求回归，不再询问是否处理。只读源码和日志用于归因，正式 CLI 调用与真实读回才证明恢复。
