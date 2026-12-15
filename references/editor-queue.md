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

- 只在实际写入期间持票。普通 `begin` 要求已开启手动刷新。多对话可同时改互不冲突、仅经导入生效的 .cs、.shader、.hlsl、.cginc、.compute 文本。不要并改同一文件、改测试入口、调用 Editor API、操作导入器或在写票里触发编译。先核对目标、内容归属与磁盘读者。不会自动解决合并冲突。
- `blocked` 和退出码 3 表示没有写票，查阻塞者状态后重新申请。不能把缺失 id、排队中或 review 当作授权。即使中断也应核对并尽快结束自己的批次。`finish <id> compile` 对普通写票先归还再排编译，防止两个写者互等。写完可直接 `finish <id>` 后提交含编译的整轮测试。单独同步刷新用 `refresh` 或 `run compile`，底层为官方 `unity recompile`。
- 对场景、Prefab、资产及其元数据、包和程序集、插件、ProjectSettings、原始文件读者、编辑器操作或未确认手动刷新的项目，用 `begin --exclusive`，只在稳定 Edit Mode 或关闭时写，`finish <id> compile` 在原票中完成。已关闭的项目等按本机入口打开后再排编译。不得抢停他人 Play。

## 两阶段迁移

独占和迁移默认遇忙即返回。希望排队时用 `begin both --migration --wait` 或 `begin --exclusive --wait`。到号的 `ready` 只保留 60 秒，原对话须在期内执行 `take <id>` 并确认已变为 `held` 后才能动笔。无人领取会自动取消，无需其他对话解锁。

分析和准备先在票外完成。需要先删除旧接口、用编译器定位调用者、再迁移时，先确认手动刷新，使用 `begin --migration`。涉及多端显式选 `begin both --migration`。只在拿到 held 后删除旧入口，立即执行 `checkpoint <id>`。它在原票中编译每个目标并保留结果，预期的编译错误会返回非零，状态仍为 held。检查 output，迁完消费者再 `finish <id> compile`。最后一次编译失败仍保留票，修复后再次 finish。成功才归还。

两次编译间保护的是同一 checkout 的未完成版本，不能让其他刷新、测试或独占修改采用它。此时仍接受其他对话的独立源码写入，不占用其他项目或无关的 Editor。编译前才暂停新增写入并等已开批次归还。不要持票做长时间调研。迁移中断时先查原票、修复并核实版本，不能直接放行中间版本。

## 测试与恢复

- `submit script Tools/Check.mjs <参数>` 或 .ps1，`run` 同步等待。使用 `submit verify project script Tools/Check.ps1` 指定编译范围，双端换成已登记的实际角色。测试从刷新、编译、重载、进场到退出恢复归同一票。先封住新写入，等已有批次交回，使用当时全项目的输入。只在已确认手动刷新且公布加载版本后并行改独立源码。测试读取的是这一版，后写入的源码须在下一次刷新后验证。
- 脚本应等待所有子操作，失败返回非零。使用原生任务前通过绑定的 `nativeJob` 记录执行权，原生结果不明保留私有回执并返回 75。嵌套脚本继承原票并核验范围。不能套排、拆开一个 Play 会话或绕开队列直接刷新。手动操作、外部直接写文件、显式导入和文件直读无法被工具强制拦截。
- `status` 查活动票，`status --recent` 找回自己的票，`wait <id> [秒数]` 取回结果。等待超时返回 3，保留原票。`cancel <id>` 仅能撤回自己未执行的排队或检查任务。等待准入及持有编辑票的期限各为 30 分钟。派工后中断或编辑票超时进入 `review`，先核对原对话、进程、原生回执和 Editor 实况，确认已经停止并恢复后才 `resolve <id> --verified`。保留历史，不清库、不抢占。
- 只有原对话空闲、末轮已中断、最后一条命令就是该次 begin，且发票晚于中断、没有后续操作，才可用 `recover-write <id> <owner摘要> <中断时UTC秒> --verified` 撤销迟到的普通写票。逐项核对原会话与 status。已开始写入的票不适用。接续者重新申请自己的票。
- `stale` 表示输入或实际导入、编译发生变化，不能采信。仅源码在磁盘上有延后变化时保留已加载版本的结果，标记 `pendingSources`。版本检查依据入口内容和选定路径、长度、写入时刻，不能证明完整工作树快照。仅 Play 域重载不代表有新输入。

## 排序和开销

当一张票已经同时占有两个 Editor，且两端都要求编译时，普通编译、测试前编译、独占写入收尾和迁移都分别派发两条官方命令。先完成的一端立即记录结果，两个结果按登记顺序返回。只有所有必要编译通过并确认 Editor 稳定，才能启动测试或交还执行权。每端独立计时，普通编译错误仍收集另一端的诊断。超时、断连或工作进程中断时保留原票供核查，禁止重放。恢复会同时核对工作进程、测试脚本与两端编译进程。

`status <id>` 的 `compilers` 和 `wait` 进度分别展示每端阶段、最近的 CLI 进程号和原因。完成时间指本端命令的结果，整票还要等待重载和恢复。项目目录嵌套、Library、Library/Bee 或 Temp 使用目录链接、可用逻辑处理器不足 2 或派工前可用内存低于 4 GiB 时串行执行。内存阈值仅是启动时的保守估计，不能保证覆盖 Unity 或 Tundra 的峰值。CPU、内存或磁盘争用时，可只对提交进程设置 `UNITY_QUEUE_SERIAL_COMPILE=1` 进行同负载串行对照。串行时后一端显示等待原因，若前一端执行结果不明，后一端不再派发。

同一 Editor 的可执行操作按先后顺序取得执行权。测试或编译遇到外部 Play、暂停、重载或写入未归还会让出位置并再次检查。双端任务在等一端时不占另一端，已开始的任务保有实际执行权到恢复结束。编辑默认遇忙返回，可选等待后领取。普通源码票不会阻塞只读状态查询。队列无法保证人为持续占用、磁盘或官方 CLI 不再推进时的完成时间。

每端单次编译给 CLI 10 分钟。重载时若本次编译明确零错误但原生失败标志仍在，须看到同一实例新增一次编译和域重载，再查一次 `script recompile_status`。只有 completed 且两项失败标志和错误列表全部清空才放行。CLI 本地校验明确未派发可直接失败，已派发、已有回执或结果未知仍先查原任务。

按提交时版本执行的独立导出和自动化写操作只绑定所选 Editor 的输入，宜在同范围的写票结束后提交。前段摘要含入口和选定配置，后段含普通源码。任何一段改变都会拒绝采用旧请求。编译和常规测试按到号时的项目输入执行，测试入口在排队期间仍须保持一致。

每组最多 16 张活动票与最近 64 条终态。单票参数 16 KiB，最多关联 32 个运行目录。结果和错误各留最多 65,536 和 32,768 字符，长编译结果保留每端判定、统计和诊断样本。至多四次扫描选中项目的 Assets、Packages、ProjectSettings，每次不超过 524,288 个目录项、128,000,000 个路径字符、深度 64，入口脚本限制 2 MiB。不扫描 Library、Logs 和 Git 历史。忙碌时每 5 秒重查 Editor，恢复限时 3 分钟。离线自测用 `node --test scripts/editor-queue.test.mjs`。
