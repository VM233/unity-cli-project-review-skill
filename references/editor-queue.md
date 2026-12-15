# Unity 多对话协作

使用 Node 24、PowerShell 7、官方 Unity CLI 和 Pipeline。每个对话都可提交、查状态、等自己的结果。每张执行票由独立后台进程执行，关掉提交窗口不会使测试失去执行权。无需指定主对话。SQLite 只做短事务，进程启动、文件遍历、Unity 调用及等待都在事务外。

```powershell
$q = Join-Path $env:USERPROFILE '.codex/skills/unity-cli-project-review/scripts/editor-queue.mjs'
$p = (Get-Item -LiteralPath '.').FullName # 在 Unity 根目录运行
node $q --project $p status
node $q --project $p help
node $q --project $p manual
```

没有登记的项目按规范化根路径各用一份本机队列，数据库在用户本地的 `VMUnityAutomation/EditorQueue/<路径摘要>`。脚本从项目根的 `Tools` 选择。若项目提供 `Tools/EditorQueue.json`，其中 `coordinator` 为相对路径，指向本项目或同级协调项目，`scope` 指明当前角色。两边必须共同指向协调方 `Tools/Verification/EditorQueue.mjs` 导出的 `projects` 和 `editorQueue`。使用 [createEditorQueue](../scripts/queue/queue.mjs) 注册角色、领域入口、检查及存储位置。绑定有误须修正，禁止另起影子队列。双端联动选 `both`，本端编译和写入默认只取当前角色。单项目角色为 `project`。独立项目不共享锁。

## 手动刷新与源码写入

仅在已获授权的项目采用 VMUnityAutomation 0.7.18 或后续兼容版本。通过正式 Git revision 和 UPM 接入，在该项目 `ProjectSettings/VMUnityManualRefresh.enabled` 放置启用标记，独占编辑后显式编译、重载并执行 `manual` 读回每个 Editor 的 `manual=true`。首次接入、尚未启用、编辑器关闭时用 `begin --exclusive`。取消启用须在独占窗口移除标记并重载。通用包只在已选择加入的交互式 Editor 域内配对使用 [DisallowAutoRefresh](https://docs.unity.com/en-us/engine/6000.7/script-reference/unityeditor/assetdatabase/disallowautorefresh) 和 AllowAutoRefresh，保留用户全局偏好、显式 Refresh 与域重载。

```powershell
$w = node $q --project $p begin | ConvertFrom-Json
if ($LASTEXITCODE -or $w.state -ne 'held') { throw "尚不可写，查看 $($w.blockedBy)" }
# 记录票号，在本对话中完成已划分的独立修改
node $q --project $p finish $w.id
$t = node $q --project $p submit compile | ConvertFrom-Json
node $q --project $p wait $t.id
```

- 只在实际写入期间持票。普通 `begin` 要求手动刷新和稳定 Edit Mode。多对话可同时改互不冲突、仅经导入生效的 .cs、.shader、.hlsl、.cginc、.compute 文本。不要并改同一文件、改测试入口、调用 Editor API、操作导入器或在写票里触发编译。先核对目标、内容归属与磁盘读者。不会自动解决合并冲突。
- `blocked` 和退出码 3 表示没有写票，查阻塞者状态后重新申请。不能把缺失 id、排队中或 review 当作授权。即使中断也应核对并尽快结束自己的批次。`finish <id> compile` 对普通写票先归还再排编译，防止两个写者互等。写完可直接 `finish <id>` 后提交含编译的整轮测试。单独同步刷新用 `refresh` 或 `run compile`，底层为官方 `unity recompile`。
- 对场景、Prefab、资产及其元数据、包和程序集、插件、ProjectSettings、原始文件读者、编辑器操作或未确认手动刷新的项目，用 `begin --exclusive`，只在稳定 Edit Mode 或关闭时写，`finish <id> compile` 在原票中完成。已关闭的项目等按本机入口打开后再排编译。不得抢停他人 Play。

## 测试中并行准备源码

`manual=true` 只确认自动刷新抑制已生效。[Unity 的计数器不阻止显式 Refresh](https://docs.unity.com/en-us/engine/6000.7/script-reference/unityeditor/assetdatabase/disallowautorefresh)。实际退出 Play 时也观察到 RefreshV2 读入源码并触发编译。测试从编译到末次退出及恢复全程封住所占端的直接写入，包含多场之间的 Edit 空档。其他端与其他项目可独立进行。

同端忙时直接准备替换内容，通过标准输入提交 `patch`，无需占住 Editor 或另建工程。在 PowerShell 7 中按实际文件替换示例路径和文本。

```powershell
$edits = @(@{path='Assets/Scripts/Example.cs'; find='int retries = 2;'; replace='int retries = 3;'})
$job = ConvertTo-Json -InputObject $edits -Compress | node $q --project $p submit patch | ConvertFrom-Json
if ($LASTEXITCODE -or !$job.id) { throw '补丁未入队' }
# 可先做其他工作。需要结果时查自己的票
$result = node $q --project $p wait $job.id | ConvertFrom-Json
if ($LASTEXITCODE -or $result.state -ne 'succeeded') { throw $result.reason }
node $q --project $p run compile
```

- 单端按当前项目选择，登记的双端共改用 `submit patch both`，每项带真实角色 `side`，编译也选 `both`。同一文件按顺序替换，`find` 必须唯一。仅限 Assets 下已有的单链接 UTF-8 普通源码。禁止目录链接、元数据、二进制、创建与删除。一次最多 128 项、1 MiB 请求、4 MiB 单文件、16 MiB 原文。
- 正文通过管道交给后台进程。到号确认手动刷新和稳定 Edit，复核所有目标原文的 SHA-256。任一目标已变则整批 `stale`，按新原文重做。单文件原子替换并读回，多文件途中 I/O 故障会保留 `review` 供核实，不自动覆盖或回滚。队列外修改文件仍可能产生竞争。成功只表示已落盘，随后提交编译或含编译的整轮验证。迁移用下节专用流程。

## 两阶段迁移

独占和迁移默认遇忙即返回。希望排队时用 `begin both --migration --wait` 或 `begin --exclusive --wait`。到号的 `ready` 只保留 60 秒，原对话须在期内执行 `take <id>` 并确认已变为 `held` 后才能动笔。无人领取会自动取消，无需其他对话解锁。

分析和准备先在票外完成。需要先删除旧接口、用编译器定位调用者、再迁移时，先确认手动刷新，使用 `begin --migration`。涉及多端显式选 `begin both --migration`。只在拿到 held 后删除旧入口，立即执行 `checkpoint <id>`。它在原票中编译每个目标并保留结果，预期的编译错误会返回非零，状态仍为 held。检查 output，迁完消费者再 `finish <id> compile`。最后一次编译失败仍保留票，修复后再次 finish。成功才归还。

两次编译间保护的是同一 checkout 的未完成版本，不能让其他刷新、测试或独占修改采用它。此时仍接受其他对话的独立源码写入，不占用其他项目或无关的 Editor。编译前才暂停新增写入并等已开批次归还。不要持票做长时间调研。迁移中断时先查原票、修复并核实版本，不能直接放行中间版本。

### 双端迁移时临时归还空闲监听

仅当项目登记了 `inspectHost`，且用户已授权临时停止确认空闲的监听时，使用 `begin both --migration --idle-listener <角色> <已保存场景路径>`。例如从双端项目队列运行 `node $q begin both --migration --idle-listener server Assets/Scenes/server.unity`。它自动排队并要求领取。不要拆成先停监听、再申请迁移、最后再排恢复的三张票。

1. 等待和 `ready` 期间保留原监听。60 秒内用 `take <id>` 领取。队列复查两端进程、场景、手动刷新、对端 Edit 状态和本端空闲证明。项目检查须确认监听就绪、没有世界、没有会话。若原本都在 Edit 则不切换 Play。只有返回 `held` 才能写入。
2. 按上节在原票执行 `checkpoint` 和 `finish <id> compile`。最终编译失败时在原票修复重试。成功后队列只恢复本票停止的监听，确认原实例、原场景和空闲就绪后才交还。禁止另一张票提前恢复。
3. 若停止后、授予写入前发现对端进入 Play，先恢复原监听再拒绝迁移。人工操作和队列外程序仍可能在两次检查之间改变 Editor，尤其开始写入后不要手动进场。中断、实例变化或原生操作结果不明时保留 `review`，查 `listener.stage`、`nativePending` 和原始原生回执，禁止重发不明操作。私有轮询参数只保存在本地队列库的 `listener_receipts`，随票过期，禁止上传。

`status` 的 `blockingSource` 为 `ticket` 时看 `blockedBySeq` 和 `blockedByKind`。`idle-listener` 表示检测到了空闲监听，提示里的票号只表示最近在同一进程和场景确认过监听的启动或恢复票。`outside-queue-play` 表示检查时未发现其他票占用，但观察到了 Play，不能判定由用户还是队列外脚本发起。任何历史记录都不能代替实时检查。已登记的单独停监听动作执行时也会占用双端复查，单独启动监听仍只需监听端。

## 测试与恢复

- `submit script Tools/Check.mjs <参数>` 或 .ps1，`run` 同步等待。`verify <角色>` 只指定编译端，票占用脚本所需端与编译端的并集。测试从刷新、编译、重载、进场到退出恢复归同一票。先封住新写入，等已有批次交回，使用当时全项目的输入。`loaded` 记录已启用手动刷新的 Editor 导入及编译计数和程序集摘要，不能凭此直写。
- 在 `createEditorQueue` 的 `actions.script.caseScopes` 中，用相对于 Tools 的规范路径（以 `/` 分隔）登记脚本。函数接收不含文件名的只读参数数组，只有核实入口、原生调用与清理都只用一端后，才为精确匹配的参数返回该角色。其他参数返回 `undefined`，沿用脚本默认范围。未登记的双端项目脚本默认占两端。直接调用脚本、入队和嵌套验票共用相同判定。共享 JS 客户端在派发测试命令前拒绝访问票外的项目。
- 用 `plan [verify <角色>] script Tools/Check.mjs <参数>` 离线查看 `editors` 与 `compile`。它不创建票或查询 Editor。省略 `verify` 时由执行时的空闲状态决定实际编译端。

### 同一张票提前归还一端

已登记的 Node 脚本可让 `caseScopes` 的精确参数匹配返回 `{scope:'both',release:'server',watch:{client:'[ForcedWait]'}}`。角色与诊断标记由项目选择。`release` 仅表示允许申请，省略则全程按初始范围。单端案例直接声明自己的 `scope`。显式编译范围仍计入初始占用。用 `plan` 查看 `editors`、`releasable` 和 `watch`。

1. 只允许原票的直接脚本在最后一次使用该端后调用。收齐所有子进程、调用和原生任务，退出本票启动的 Play，恢复原场景及监听状态。原先就在监听的实例必须仍在监听，且确认无世界、无会话。禁止为归还而停止其他对话的监听。
2. 从项目队列适配器导入 `releaseEditor`，在进入单端尾段前调用 `await releaseEditor('server')`。切换期间不要派工。两端须已启用手动刷新且处于原实例、原场景、已保存、稳定状态。队列复核双端输入、程序集及导入和编译计数。拒绝时仍持有两端，按原范围清理，不能假定已释放。
3. 成功后仅保留返回值 `editors` 指明的端，`released` 指明已归还的端。后续查询、异常处理和 finally 均不得再访问已归还端。尾段继续校验首场之前的原始版本。另一端之后的改动不使已封存的结果失效。票状态保留 `releasedEditor` 和 `releasedAt`，本票不能重新取得已归还端。

### 脚本与故障证据

`scriptExitCode` 单独记录脚本退出码。登记 `watch` 后，队列从脚本启动前到相应端恢复或提前归还时只检查本端 `Logs/Editor.log` 新增内容。每端最多 64 MiB，分块读取，只保留标记、字节区间、命中数和判定。`evidence` 中 `clear` 表示该区间未见指定行首标记，`observed` 表示命中，`incomplete` 表示日志缺失、无新增、轮转、截断或读回不完整。后两种会让退出码为零的脚本也判为 `failed`。遇到版本变化或原生结果不明时保留 `stale` 或 `review` 的保护。日志观察不替代业务回执，不自行推断故障归属或豁免故意注入的错误。
- 脚本应等待所有子操作，失败返回非零。使用原生任务前通过绑定的 `nativeJob` 记录执行权，原生结果不明保留私有回执并返回 75。嵌套脚本继承原票并核验范围。不能套排、拆开一个 Play 会话或绕开队列直接刷新。手动操作、外部直接写文件、显式导入和文件直读无法被工具强制拦截。
- `status` 查活动票，`status --recent` 找回自己的票，`wait <id> [秒数]` 取回结果。等待超时返回 3，保留原票。`cancel <id>` 仅能撤回自己未执行的排队或检查任务。等待准入及持有编辑票的期限各为 30 分钟。派工后中断或编辑票超时进入 `review`，先核对原对话、进程、原生回执和 Editor 实况，确认已经停止并恢复后才 `resolve <id> --verified`。保留历史，不清库、不抢占。
- 只有原对话空闲、末轮已中断、最后一条命令就是该次 begin，且发票晚于中断、没有后续操作，才可用 `recover-write <id> <owner摘要> <中断时UTC秒> --verified` 撤销迟到的普通写票。逐项核对原会话与 status。已开始写入的票不适用。接续者重新申请自己的票。
- `stale` 的整轮测量不能采信。测试开始与恢复后对照导入和编译计数、入口与普通源码内容、选定路径和时间戳、ScriptAssemblies DLL 内容。仅正常的 Play 域重载可保持有效。共享 JS 客户端的 `vm_auto_editor_play_mode` 每次进场前也复核磁盘版本，变化时在派工前拒绝，退出和清理仍可执行。其他入口依靠整票隔离和收尾检查。`pendingSources` 在运行中尚未判定，收尾发现仅源码部分改变也会作废。DLL 摘要反映编译输出，进程身份及导入、编译计数反映 Editor 会话，无法还原每帧内存或整个工作树。

## 排序和开销

当一张票已经同时占有两个 Editor，且两端都要求编译时，普通编译、测试前编译、独占写入收尾和迁移都分别派发两条官方命令。先完成的一端立即记录结果，两个结果按登记顺序返回。只有所有必要编译通过并确认 Editor 稳定，才能启动测试或交还执行权。每端独立计时，普通编译错误仍收集另一端的诊断。超时、断连或工作进程中断时保留原票供核查，禁止重放。恢复会同时核对工作进程、测试脚本与两端编译进程。

项目目录嵌套、Library、Library/Bee 或 Temp 使用目录链接、可用逻辑处理器不足 2 或设置 `UNITY_QUEUE_SERIAL_COMPILE=1` 时全程串行。仅因可用内存低于 4 GiB 而串行时，每 2 秒复查，连续 3 次达到 5 GiB 后重新评估派工条件。预检后余量不足则继续等首端。首端先返回就立即处理，无须等齐样本。首端结果不明时不再派发等待端。

离线编译器在启动进程前用同一入口 `admit-offline <活动数> <待启动数> <每进程估算MiB>` 取得本次新增数 `grant`。适用于最多 4 个分片的作业。每个构建保留一个推进名额，Editor 编译期间不扩容，其他时候只用 5 GiB 以上的余量扩容。最近 5 至 6 秒获准启动的估算量会从同组可用内存中暂扣，之后按系统实时余量计算。此操作不创建 Editor 票、不回收别人的票、不停止现有进程。阈值只用于启动决策，不能保证覆盖 Unity、Tundra 或原生编译器的峰值。

同一 Editor 的可执行操作按先后顺序取得执行权。测试或编译遇到外部 Play、暂停、重载或写入未归还会让出位置并再次检查。双端任务在等一端时不占另一端，已开始的任务保有实际执行权到恢复结束。编辑默认遇忙返回，可选等待后领取。普通源码票不会阻塞只读状态查询。队列无法保证人为持续占用、磁盘或官方 CLI 不再推进时的完成时间。

每端单次编译给 CLI 10 分钟。重载时若本次编译明确零错误但原生失败标志仍在，须看到同一实例新增一次编译和域重载，再查 `script recompile_status`。只有 completed 且两项失败标志和错误列表全部清空才放行。CLI 本地校验明确未派发可直接失败，已派发、已有回执或结果未知仍先查原任务。

按提交时版本执行的独立导出和自动化写操作只绑定所选 Editor 的输入，宜在同范围的写票结束后提交。前段摘要含入口和选定配置，后段含普通源码。任何一段改变都会拒绝采用旧请求。编译和常规测试按到号时的项目输入执行，测试入口在排队期间仍须保持一致。

每组最多 16 张活动票与最近 64 条终态。单票参数 16 KiB，最多关联 32 个运行目录。结果和错误各留最多 65,536 和 32,768 字符，长编译结果保留每端判定、统计和诊断样本。每次扫描选中项目的 Assets、Packages、ProjectSettings，每次不超过 524,288 个目录项、128,000,000 个路径字符、深度 64，入口脚本限制 2 MiB。每次测试版本检查使用 1 MiB 缓冲区分块读取普通源码与 Library/ScriptAssemblies 下最多 8192 个 DLL，两类各限 1 GiB。版本检查不遍历其他 Library 数据、Logs 或 Git 历史。离线自测用 `node --test scripts/editor-queue.test.mjs`。

## 测试前置准备

项目可给 `createEditorQueue` 登记 `prepareTest: {check, prepare}`，只作用于测试。两个函数都可异步，接收 `{spec, projects, editors}`。其中 `editors` 是本次占用的角色名数组。`check` 只能只读核对构建输入、版本和正式输出，必须返回布尔值。不涉及本次测试的准备项直接返回 true。

仅在首次核对返回 false 时调用一次 `prepare`。它在正式测试取票前执行，额外收到 `env` 和 `run`。已有独立准备命令时，把 `env` 传给它启动的子进程。该环境移除票据、权限和测试版本，并标记禁止递归测试。准备命令可按正常流程分别申请导出和独占发布，在票外做离线生成。不要在已持票的脚本内再申请票、调用测试或停止 Play。

也可登记 `actions.publishLibrary = {file:'Build/Publish.ps1', scope:'client', prepare:true}` 后，在 `prepare` 中用 `await run('publishLibrary', [])`。独立发布票在所需端稳定 Edit 且先前测试、写入都归还后执行。发布脚本先复核版本，其他对话已发布同版就直接成功退出。只在票内替换正式输入。

准备返回后复查，通过才提交测试。正式测试到号并封闭写入后、编译后进场前均复查，失效则以 `stale` 退回。此时禁止补写或递归排队。`submit` 在需要准备时也会先等准备完成。`plan` 不做准备。

## 读懂编译等待

`status <id>` 的 `compilers` 和 `wait` 分端显示进展。`pid` 只跟踪尚未返回的 `recompile` 或只读 `recompile_status` 子进程。两者之间的 Editor 状态查询和等待期间为空。已返回的进程号只供追溯，见 `timing.cliPid` 和 `timing.statusPid`。单端编译成功后仍须等整票恢复，不能凭进程退出或 PID 为空接管 Editor。

- 看 `timing.step`、`stepElapsedMs` 和 `lastUnmet` 定位当前操作、持续毫秒数与上次未满足的条件。重载期间的 `STATUS_ALL_UNREACHABLE`、`EDITOR_NOT_RUNNING` 可暂时出现。保留原票，只重查状态。矛盾回执复核间隔 2 秒，稳定性复查间隔 5 秒，均从上次查询开始计算，前一次返回后才重查。两阶段分别以 3 分钟为重试窗口，正在执行的 CLI 另有超时。
- 双端编译后的稳定检查分端复查，对端还有未返回的查询时，本端到期可继续。每端最多一个在途检查。已结束的旧观察必须更新，使最终两端通过的检查区间有重叠。首次确认时间仍按各端记录。`spentMs.retry_timer` 记录稳定检查等待下次轮询的时间。旧回执中的 `retry_editor_check` 也可能包含等另一端返回的时间。
- `cliMs` 记录编译命令耗时。从该命令返回起，`exitToProbeMs` 量到第一次查询，`exitToStableMs` 量到首次观察到空闲，`exitToVerifiedMs` 量到该端编译后的稳定检查通过。其间可能包含另一端工作、引擎重载和 CLI 通信。首次空闲时域计数仍可能未变。只有矛盾回执才有 `confirmationMs`。`spentMs` 按步骤累计已结束区间。迁移的 `previousTiming` 保留同端上一轮编译。
- `timing.engine` 只读该项目 `Logs/Editor.log` 和 `Logs/EditorCli.log` 从派工前到该端稳定检查之间的增量，每文件最多 64 MiB。记录唯一可辨的 Tundra 构建、域重载和强制重载刷新耗时。重复项为 null，缺失、轮转或多份日志均有记录时不推算。刷新可能包含域重载，构建也可能已计入 CLI，不能把它们相加或倒推队列空耗。日志计时不改变编译判定，脚本的 `watch` 仍单独验收。
