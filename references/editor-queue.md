# Unity 多对话协作

使用 Node 24、PowerShell 7、官方 Unity CLI 和 Pipeline。每个对话都可提交、查状态、等自己的结果。每张执行票由独立后台进程执行，关掉提交窗口不会使测试失去执行权。无需指定主对话。SQLite 只做短事务，进程启动、文件遍历、Unity 调用及等待都在事务外。

```powershell
$q = Join-Path $env:USERPROFILE '.codex/skills/unity-cli-project-review/scripts/editor-queue.mjs'
$p = (Get-Item -LiteralPath '.').FullName # 在 Unity 根目录运行
node $q --project $p status
node $q --project $p notices
node $q --project $p help
node $q --project $p manual
```

没有登记的项目按规范化根路径各用一份本机队列，数据库在用户本地的 `VMUnityAutomation/EditorQueue/<路径摘要>`。脚本从项目根的 `Tools` 选择。若项目提供 `Tools/EditorQueue.json`，其中 `coordinator` 为相对路径，指向本项目或同级协调项目，`scope` 指明当前角色。两边必须共同指向协调方 `Tools/Verification/EditorQueue.mjs` 导出的 `projects` 和 `editorQueue`。使用 [createEditorQueue](../scripts/queue/queue.mjs) 注册角色、领域入口、检查及存储位置。绑定有误须修正，禁止另起影子队列。双端联动选 `both`，本端编译和写入默认只取当前角色。单项目角色为 `project`。独立项目不共享锁。

**先做只读预检。** `plan verify <编译角色> <测试>` 或 `plan automation <命令> <JSON>` 会列出已知冲突和已登记的空间需求。用 `list` 看当前的 `blockedBySeq`，票号只标记提交次序。同一端的可执行请求按[对话轮转](#排序和开销)。同一版的[普通编译](#共用同一次编译)和[登记过的只读检查](#复用单项检查)可以合并。

## 直接并行编辑

**不会触发 Unity 导入或刷新的文件直接改。** 文档、性能总表、证据附件和外部工具等可以在其他对话编辑、编译、测试时并行更新。无需运行队列命令、取写票、登记文件、申请分段或等其他对话确认。改前读最新内容，按条目、字段或精确上下文修改。同一处已经变化就重新读取并合并，保留其他对话的内容。不要用先前读到的整份文件覆盖新版本。

- 按实际位置和用途判断。项目根下的 `Docs/`、`Tools/` 和根目录说明文件默认直接编辑。`Assets/`、`Packages/`、`ProjectSettings/` 仍按 Unity 输入处理，包括其中的文档。链接到导入目录、作为本地包被 Unity 导入的文件按实际目标处理。外部工具生成的可导入文件仍在相应票内发布。
- 不需要预检。沿用旧命令时，`files lines`、`files propose`、`files claim --lines` 对直接编辑的路径返回 `route=direct`，没有待接受的请求。普通 `files claim` 和 `files share` 将这些路径列入 `direct` 并跳过登记。混合清单仍逐项处理 Unity 输入。旧登记不会阻止编辑，旧分段不再触发提醒，记录保留到参与人主动关闭或到期。
- 可选的 `files check` 仍显示已有差异和联络信息。直接编辑的路径只提示，不需要清票。当前脚本、基准数据和构建输入变化时仍核对本轮采用的版本。提交时才按[多仓发布与暂存冲突](#多仓发布与暂存冲突)协调共享索引，复查差异，仅暂存本人负责的部分。已有文档同一文件分散多处修改时，按[文档分段核对](#文档分段核对)检查暂存范围。

### 共享工具的可选提示

保存共用脚本前可用 `files impact <角色> <Tools/文件...>` 查看依赖当前入口的排队票和运行票。只读本机队列和相应文件，不运行 Git、不调用 Editor、不登记改动。需要同时看 Git 差异时用 `files check`。想让其他人提前看到自己准备修改的位置，可以临时标出工作区行号。例如单项目脚本使用下面的命令，双端项目把 `project` 换成文件所在的单端角色。

```powershell
$tool = 'Tools/Verification/Check.mjs'
node $q --project $p files impact project $tool
node $q --project $p files check project $tool
node $q --project $p files plan project $tool '12-15,48' --tag diagnostics
node $q --project $p files plan project $tool --clear
```

- `plans` 只作提醒。每人每文件一条，重新填写会替换本人的计划，`--clear` 只撤回本人计划，1 小时自动过期。支持现有 UTF-8 普通文件，最多 2 MiB，按升序填写至多 32 段，插入时标出相邻行。不会取得写权、建立文件登记或要求批准。无需等待别人的计划过期。
- 双方计划与当前文件的字节都一致时，`overlapWithMine` 列出相交的闭区间。空数组只表示计划范围分开，不能推断已有差异的作者。文件换版或无法确认时，`worktree` 为 `changed` 或 `unknown`，不再用旧坐标判断重叠。重新读对应段落和 Git 差异，再按最新内容合并。
- `toolActivity[].entries` 列出直接依赖该入口的未结束票。`files impact`、`files check` 和 `files plan` 也在标准错误流列出票号和状态。`worktree=same` 表示当前内容匹配该票认可的入口，`changed` 表示有差异，`unknown` 表示缺少可核对的摘要或无法可靠读取。即使内容相同，保存新版仍可能使正在执行的整轮测试失效。
- `inUse=true` 表示该入口正在使用。`admission-in-progress` 包括正在检查和已封闭写入的等待票。`check-before-start` 表示还在等候，换版会触发复核或令测试失效。`awaiting-entry-review` 表示正在等入口复核，精确恢复后新版工作进程会重新排队。`exact-retry` 仍绑定原版。`may-invalidate-run` 或 `script-in-use` 表示直接保存有影响当前任务的风险。按下方步骤保存共用入口。
- 以上提示按需查询，不会拦截保存或锁定文件。结果不含脚本参数、入口摘要或其他对话的回执。间接调用、队列外进程、缺少入口记录的旧票可能不在列表中。`usageIncomplete` 提醒旧库缺少所需记录。测试入队时若入口已有改动计划，会提示查询。

### 保存正在共用的测试入口

同一个入口可以按不同参数跑多项测试。只改一个分支也会改变整份脚本的摘要。**对共用的测试入口，先在内存中准备修改，保存前用 `files guard-entry`。** 无需 Editor 写票或他人批准。性能总表、证据附件和普通外部工具仍可直接编辑。

1. 读取原文时记下完整文件的 SHA256。用 `files impact` 查看同一入口的使用者和其他编辑计划。还在排队的测试可能需要持票人复核新版，精确重试可能失效。能等这些用例完成时先让它们跑完。
2. 准备好改动再申请保存。省略等待秒数就立即返回，可指定 0 至 3600 秒。等待只查看本队列的记录，不持有数据库事务或 Editor，不改变前票。返回码 3 或 `granted` 不为真时不要写入。遇到 `entry-changed` 重新读文件合并，遇到 `entry-in-use` 查看 `blocking`，遇到 `entry-reserved` 等前次保存结束。
3. 仅在 `expires` 前按原文核对并立即写入，随后运行回执中的 `release`。一个窗口最长 60 秒，不续期，不能替别人归还。过期需重新申请。不要在窗口内准备方案、等编译或等 Git 发布。

```powershell
$role = 'project'  # 双端项目填入口实际所在端
$file = Join-Path $p $tool
$hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
# 按这个版本读原文，准备好独立修改后再继续
$save = node $q --project $p files guard-entry $role $tool $hash 120 | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$save.granted) { throw "未取得保存时间 $($save.reason)" }
try {
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash -or
        [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $save.expires) { throw '重新核对原文和保存时间' }
    # 只在这里按已核对的上下文保存自己的修改
} finally {
    $release = $save.release
    node $q --project $p @release
}
```

- 这个窗口只影响同一队列内直接登记的同一路径。既有的准入检查、执行、恢复和未解决的复核都优先。仅在等待且没有封闭写入的票可以让行。对同一入口，取得窗口和开始检查由数据库串行裁定。旧工作进程也要经过数据库准入。其他入口可继续申请空闲端，原票保留顺位和原有版本检查。`list` 和 `status` 显示 `entryGuard.expires`，`files impact` 还显示这次保存是否属于本人。
- 支持 `Tools/` 下已有的普通 UTF-8 `.mjs` 或 `.ps1`，最大 2 MiB。命令不写脚本，不拦截外部保存，也不追踪间接依赖。手动绕过窗口写入或在过期后写入仍可能让整轮失效。入口换版时继续按[等待期间更新工具](#等待期间更新工具)及原票的版本复核处理。

## 等待期间更新工具

修改正在共用的队列模块时，新增导出先于调用，删除导出晚于最后一个引用。逐次保存前，在 skill 根目录将拟写入单个模块的完整 UTF-8 文本传给以下检查。路径相对 `scripts/`。失败时先调整顺序或修正引用，保留当前可用入口。

```powershell
$nextSource | node --experimental-vm-modules scripts/check-queue-update.mjs --next queue/listener.mjs
if ($LASTEXITCODE) { throw 'Queue module preflight failed.' }
```

预检只在内存中核对拟写入模块及通用入口的静态导入和导出，不执行候选代码，不动现场文件和队列。每次只换入一个文件，已接入的其他模块取自磁盘。更新后用无参数的同一检查核对实际入口，再从项目入口只读核验 `status` 和 `files check`。项目适配、动态导入和运行时调用约定另做回归检查。

升级后创建的后台进程在取得执行权和派工前比对启动时实际载入的本地 JS 模块及 JSON 模块。项目入口间接导入的准备脚本也在其中。单张票最多跟踪 256 个文件、合计 16 MiB。启动后才动态载入的文件、普通数据文件和外部程序不在这份清单中，仍由相应的输入检查负责。

未派工时发现模块内容改变或消失，进程会在同一 PID 内重新加载入口，用原票、原队位、原所有者、原保护清单和原补丁重新检查准入。检查中碰到旧路径错误也会先复核模块。通过 `status <id>` 查看 `workerReload` 的 `generation`（整张票累计重载次数）、`consecutive`（本次准入内的连续重载次数）、`source`（发现变更的文件名）、`at`（时间戳）和 `pending`（等待接手）。重载不延长排队时限。

队列发现已载入的工具变动时，会先合并连续保存。只在换版路径上检查文件时间，最近一次保存距今不足一秒时短暂等候，最多安排三秒。时间只用于调度，版本仍按内容复核。每次准入内常规重载最多两次。准备本地产物等操作让出 Editor 和写入限制后，原票重新按顺序取得执行权时，连续次数从零开始。等待时长、进度更新、未成功的取票、仍保留写入限制的等候和 `take` 都不会重置次数。同一进程按顺序交接重载，前一执行线程正常退出后才启动下一代。仍须重新核对入口、原始版本要求、受保护文件及准备产物，不能凭构建成功直接开测。

已由本人 `take`、仍持有原有封闭窗口的写票在本次常规额度用完后允许最后一次重载，本次最多三次。若 `take` 后工具更新，只有尚未派工、未开始切换监听、从未交出写权且占用连续有效，才会沿用本人那次确认。接手进程重新核验操作约定、项目、每端 PID、已保存场景、Play 状态及空闲证明。核验成功后原位继续，无须再次领取。等待原票明确返回 `held` 再写入。反复换版、身份或约定变化、依据不足时停止准入，核对后重提。已开始的执行、持票写入及监听恢复不切换执行者。原生操作结果不明时仍按 `review` 处理。升级前已启动的进程和历史终态票不会自动重跑。

## 跨票文件归属

文件登记随本地对话的工作状态生效。队列按登记人的身份摘要只读核对本机归档记录，或核对该对话最后一条完整事件是否明确中断或结束本轮。本人仍在执行命令、该对话还有未结束的票、发布权、入口写入保护或终态之后的新登记时，保留控制权。缺少可核实的身份或记录、尾行未写完、对话已重开、状态库忙时沿用原登记。不能用等待时长、窗口状态或 Git 干净推定已停止。

`files check` 中的 `inactiveRegistrations` 表示此次查询已排除的旧登记。只读预览和等待不改原记录。下次登记、分段或发布操作会再检查活动任务，将确认已失效的旧登记及其发出的请求按到期处理。唯一原登记人退出后，尚未审批的申请停止等待，重新检查同路径的有效登记和 Git 差异。已审批或已写入的分段仍须核实原文、索引及交接。队列不代批，不移交原票，不处理磁盘改动。接手方按当前差异登记自己的范围，用原文匹配的补丁写入，只提交自己的改动。

本节和分段申请适用于 Unity 输入。[可直接编辑的文件](#直接并行编辑)跳过这些步骤。编辑器票管导入和测试。文件登记用于说明哪个对话还在处理哪些路径，写票结束、测试完成或队列清空后仍可查询。拆分、移动时同时列出旧路径与新路径。先在票外查目标与现有改动，再登记要处理的部分。提交前再查一次，逐段核对实际差异和暂存区。只提交本人负责的改动，完成提交或明确交接后归还登记。

```powershell
# 在项目根目录沿用上文的 $q 和 $p。单项目用 project，已绑定双端的共用路径用 both
$scope = 'both'
$paths = @('Assets/Common/Plant.cs','Assets/Common/PlantView.cs')
node $q --project $p files
node $q --project $p files check $scope @paths
if ($LASTEXITCODE) { throw '先核对冲突与既有差异，再选择独立路径' }
node $q --project $p files claim $scope --tag 植物表现 @paths
if ($LASTEXITCODE) { throw '查看 changed 与 conflicts，分开处理已登记和待协调的路径' }
# 按下节取得相应写票。提交前再次执行 files check
# 交付后另行执行 node $q --project $p files release $scope @paths
```

- `files` 列出有效登记，含对话的 `owner` 摘要、`mine`、可选任务名 `tag`、最近自动登记的票序号 `seq` 和到期时间 `expires`（UTC 毫秒）。摘要沿用票的标识。未提供 `CODEX_THREAD_ID` 的普通终端共用本机终端身份。独占编辑和迁移在 `ready`、`held` 的 `fileNotice.registered` 中列出同端其他对话已登记的路径。取票后重新核对，尤其要查排队期间新增的登记。
- `files claim`、`share`、`written` 和归还回执先列本次结果。按实际端和路径附相关分段摘要，包含冲突和分段写入，空结果不展开历史。用 `files check <角色> <路径>` 看完整映射、上下文及确认情况，`files list` 看全部有效登记。跨任务的本人待办最多提示三条，优先列出正被本人直接阻塞的请求，再按等待时间排序。还有更多时看 `pendingSections.omitted`，用 `files pending` 查全并取得答复参数。
- **迁移发现新调用点时，先核对文件，再改动。** 查看 `fileNotice.risks.files`，其中 `compilerLines` 提示本轮报错在他人已登记文件中的行号，`tests` 提示登记者已有哪几张待派发的验证在保护该文件。检查点、最终编译或关联验证用 `--until-errors` 提前返回时，按当前错误预览提示，仍只能在导入目录之外准备。回到 `held` 后按各端当前轮保留的前 512 个位置核对，每份文件至多显示 8 行。完整位置仍用 `errors` 查。对新涉及的路径运行 `files check`，有独立区段时先用 `files lines` 预览，再按[同文件分段与交接](#同文件分段与交接)申请。即使 `files pending` 为空，也只说明当前没有待本人确认的申请。
- 写票、`files check` 和整文件 `files claim` 的冲突提示仅关联同端、同路径、同一登记者的待派发保护项。`files check` 和 `files claim` 看 `claimRisks.files`。本人提交 `--follow-latest` 时若已有前方写票，`after.writersAtSubmit` 列出当时的写票及作用端。`status <验证票 id>` 的 `fileNotice.risks.files[].tests` 标明保护路径的验证票。本人查看时，终端只对已变化或无法核对的保护项提示路径与状态，不能据此认定具体写入者。计划让多人改同一份 C# 时，在提交验证前确认分段或对该项选用 [`reviewChanges`](#一次查看保护清单中的全部差异)。提交后才批准的分段无法追溯为提交前的凭据。
- `tests[].worktree` 按保护范围核对文件和导入信息，`same` 表示本次匹配，`changed` 表示有变化，`unverified` 表示无法可靠比较。取票前和编译中预览只查登记，显示 `unchecked`。每次比较最多查 128 个文件（含 `.meta`），共 16 MiB。清单最多列 128 项，留意 `omitted`，其余按路径查。提交 `checkpoint` 或 `finish` 前会再次提示已变化或无法核对的项。提示只供协调，不判定改动人，不改变申请、排位、编译和正式验证。
- 如果只想在登记人交付后接手，查看 `files check` 或冲突的 `files claim` 返回的 `releaseContacts`。按角色、路径和登记人选择一项，把 `requestRelease` 参数里的 `<task>` 换成短任务名，在票外运行 `files request-release <角色> <路径> <该项摘要> --tag <任务>`。摘要绑定本次查询人和看到的登记，登记变化后重新查。请求只进本机队列，不发送聊天消息，也不代为审批分段。没有活动票不能推断对方离线。
  - 同一申请人对同一登记只能留一条，重复执行同一任务返回原请求。每人最多 64 条。登记者下次查 `files pending`、`files watch` 或本人票的 `sectionRequests` 时会看到 `route=release-request`。用 `acknowledge` 参数说明预计归还条件，或用 `files close <请求 id> --reason "说明"` 结束协调。知悉与关闭都不改变登记、分段、写入或发布权限。
  - 申请人查 `releaseContacts[].pending`，或按回执的 `waitForReply` 用 `files wait <角色> --request <请求 id> <路径>` 等消息。只查当前申请，`acknowledged` 时看 `request.condition`，`request-ended` 时按 `inspectClosure` 查本人可见的说明并重查登记。原登记归还或到期会结束请求，续期不延长旧请求，换人不转交。对方暂时不在时也可以只用 `waitForRelease` 等到查询时的到期点，期间先做独立工作。归还、到期仍须复查 Git、其他登记和分段。
- 要接续别人正在改的行时，在票外运行 `node $q --project $p files wait $scope --seconds 3600 @paths`。不必先登记。默认等一小时，可选 0 到 86400 秒，0 只查当前状态。多个文件中任一文件在指定各端都没有其他有效登记就返回，剩余路径按 `waitForRelease` 继续等。双端共用文件选 `both`。可用 `-` 输入 JSON 路径数组。收到本人写票或取得发布权后停止等待。普通文档和工具直接编辑。
  - 默认只在开始与返回时查 Git。加 `--or-commit` 后，观察到相关发布权归还时复查，另约每 30 秒复查一次。文件或对应 `.meta` 的本地 HEAD 对象改变时也会提醒，仍有登记的路径继续保留。看 `files[].repo`、`head`、`initialHead`、`headChanges` 和 `changes`。无关提交、仅暂存和登记续期不触发提交提醒。此命令不能确认远端推送或作者。
  - 退出码 0 表示至少有一项在 `clean`，只供复核。退出码 3 时看 `waitReason` 和 `files[].review`。`needs-review` 表示其他登记已解除或到期，但仍有分段、文件差异或基线未核实。`local-commit` 表示仅看到本地文件提交变化。`timeout`、`own-reservation`、`no-history` 分别表示等候时间用尽、本人须先处理持票或发布权、没有队列记录。返回后按 `inspect` 重查并核对行号，再登记和取票。等待不占位、不续期、不释放任何登记。
- `files check` 按目标所在的 Git 仓库或子模块查文件及对应 `.meta`，再读当前登记。看 `files[].changes[].xy` 的两列 Git 状态，前一列是暂存区，后一列是工作树，`??` 为未跟踪，`!!` 为忽略。发现他人登记 `other-owner`、无登记的已有变化 `unclaimed-change` 或无法可靠读取 Git `git-unavailable` 时，列出 `conflicts` 并返回退出码 3。检查目录的导入信息时，明确传 `Assets/目录.meta`，只查所属父仓的这个文件，不展开目录或子模块。目录不存在时也可以按这个精确路径查删除状态。Git 状态只表示本次查询所见，不能证明作者、文件存在或内容未变。历史未登记的差异保留原状，不按最近的票追认。
- 登记人只负责联络。首次 `files claim` 或 `files share` 记录当时的 Git 状态、摘要和可定位的差异行段，不保存文件正文。续期保留首次观察，释放时一并清除。有 `changeReview` 时对照 `atClaim`、当前 `vsHead` 和 `vsIndex`。其中 `pre-existing-change` 表示登记时已有差异，`unknown-at-claim` 表示旧登记缺少可信基线，`document-diff` 提醒核对文档和 `Docs/` 下的附件。即使只有本人登记，也要确认哪些行属于本次。没有 `changedSinceClaim` 或范围不可用时，直接核对 Git 和工作区。
- `files`、释放和发布检查也会提醒本人登记中的文档及原有改动。大文件和批量读取有上限，未能观察时保留未知状态。提醒不自动分配作者、接受协作或授权整文件暂存。
- `files claim` 登记或续期。遇他人登记时返回 3，并跳过冲突文件，其余路径照常登记。双端 `both` 对同一相对路径一起决定，两端任一有冲突便都跳过该路径。已协调的共同文件可用 `files share` 并列登记，各自保留记录，按区段核对并错开实际写入。并列登记本身不会发出分段申请，也不表示对方同意改动。`--tag` 可放在 claim 或 share 的角色后，用 1 至 48 个 Unicode 字符，只接受文字、数字、点、下划线或短横线。整文件登记、分段申请与工具计划按同一规则校验，错误会给出实际长度和首个非法字符的位置及编码。只写简短任务名。
- `files claim` 或 `files check` 遇到其他登记者时，`sectionOptions` 按冲突文件及单端角色给出预览和申请的参数数组。将 `<lines>` 替换成工作区行号或增删锚点，补齐任务名。该提示不会自动建立请求。独立修改见下方的分段流程。
- `files release` 只归还当前身份指定的路径。登记自最后一次登记起 24 小时有效，跨日工作可续期。到期只撤下提示，不能据此清理、覆盖或提交该文件。登记独立于票据历史，不申请或归还 Editor，不代替手动刷新、写票、原文匹配、编译和版本复核。
- 角色必须明确。同一子模块的两个检出用 `both`，单端文件用实际角色。两边相对路径不同时分别登记。每次传 1 到 512 个项目相对文件名，用正斜线，命令支持 `Assets`、`Packages`、`ProjectSettings`、`Tools`、`Docs` 和根目录的 Markdown、RST、TXT 文档。只有 Unity 输入需要登记。文件与其 `.meta` 合并登记，大小写不区分。只匹配精确路径。长清单可将 UTF-8 JSON 字符串数组经标准输入传给 `-`，例如 `ConvertTo-Json -InputObject $paths -Compress | node $q --project $p files check $scope -`。
- 直接写入前自行登记。提交 `patch` 时若目标已有他人登记，命令会在标准错误流提示，仍按正常队列和原文检查执行。需要避免同文件写入时在提交前查清。补丁及提前修复 `repair` 经写入和读回成功后，按实际写入端自动登记文件，保留已有登记。只读测试、编译和保护清单不登记。自动登记只表明该票写过该路径，同文件其他差异仍需单独核对。

### 发布后核对剩余登记

`publish release <id>` 先归还 Git 发布权，再检查该范围内本人仍有效的所有文件登记，包含前几批留下的文件。也可随时用 `files retained [scope] [--tag <任务名>]` 只读复查。省略范围时查看整组，指定任务名时只对该标签的登记读取 Git。按实际仓库分别检查工作区、索引和对应的 `.meta`，子模块内的路径在其自己的仓库核对。目录的 `.meta` 只查该文件。

- 发布归还时，超过八条干净登记会自动按任务汇总，最多显示六组，优先列有人请求交接的任务。`cleanCount` 是干净登记总数，`tasks[].withWriteTicket` 只表示留有写票序号，不能证明已推送。未交付、仍有协作或需继续修改时保留登记。按 `tasks[].inspect` 复查目标任务，或按 `claimReview.inspect` 查看全量。摘要不提供批量归还命令。
- `claimReview.clean` 列出 Git 未报告差异的登记，带角色、路径、任务标签、最近写票和到期时间。用 `inspect` 核对当前工作区。`shared` 提示还有其他登记者，`sections` 是仍有效期内的分段数。先处理需要本人确认的分段，核对已交付的范围和后续安排，再用 `files release <角色> <路径...>` 归还已做完的部分。不要因文件干净就取消仍在准备的工作。
- `claimReview.releaseRequests` 提醒哪些干净路径有人等着接手，包括曾答复交付后归还的请求。先核对同路径分段和远端，再决定是否归还。请求与分段分开存储，不影响正常提交或归还。
- `claimReview.releaseGroups` 按任务标签列出可一起归还的本人登记。`entries` 是本次 `clean` 中从 0 开始的下标。先逐项核实交付、远端和后续安排。仅在所有选中路径都已做完时，按该组 `command` 执行 `files release-clean <范围> --tag <标签> <摘要> --verified`。部分仍需持有就改用上面的逐路径归还。开始登记新标签时，`otherTasks` 会提示本人仍有其他标签，可用 `files retained` 复查。
- 确认命令重查本人、范围、标签、登记、Git 工作区、索引和元数据。曾登记共享且记录仍在、存在其他登记者、有分段、Git 有差异或无法核实的文件不入组。用 `both` 检查同标签的双端路径时，一端不合格就跳过两端。登记续期或候选集合变化时停止整组操作并重新预览。Git 检查不持有发布权，也不会阻止检查之后的文件变动。操作只归还已确认的本机登记，不会修改文件、索引或 Editor 票。
- 若唯一原登记者已接受写前分段、文件已交付且不再需要继续持有，可检查 `claimReview.handoffs` 给出的 `files handoff <请求 id> [另一端请求 id]`。双端一起交接须同路径、同申请人、同任务。命令复查原登记、审批、HEAD、索引、工作区和导入信息。只有本人登记仍连续、每端只有一份申请且申请人尚未改动时才归还。任一端不符就保留全部登记。它不检查远端推送状态，发布者须先自行核实。申请人按 `releasedSections` 提示执行 `files recheck` 和下方的 [`files adopt`](#同文件分段与交接)，接手前仍须核对全文。不会自动授予写票。
- `changed` 统计 Git 报告差异的路径，含未跟踪、忽略和索引冲突。`unconfirmed` 包括 Git 不可读、路径无法核实和扫描期间更新的登记。`unavailable` 表示未取得清单。检查不会续期或归还文件登记。Git 无差异不能证明已有提交、推送成功或后续无需占用。
- 发布命令、文件检查和分段协作命令在返回前再查一次本人各端的 `sectionRequests`。即使当前只发单端、另一批改的是别的文件，仍可按每项的 `inspect` 核对并按[分段流程](#同文件分段与交接)处理。原有发布结果、冲突与退出码保持独立。仍保留登记时按 `fileWatch` 在本对话并行等候新申请。没有运行等待命令时，下次检查才能看到新申请。

### 共享文件的提交回执

用 `files overlaps` 只读查看本人与其他对话在同一端、同一路径的整文件登记。本人票的 `status`、运行中的 `list`、全量登记和发布检查在 `fileOverlaps` 显示前 12 个重叠路径和未提分段的数量。指定文件的命令只附带本次路径的重叠信息。先按 `inspect` 查看当前差异和登记人。没有分段时，先对齐具体范围，再按下节发起申请。已复核的独立分段用 `first` 显示默认先提交者，有 `preview` 时可预览原登记者先提交的条件。发布仍需按真实 Git 对象和有效登记重新核对。直接编辑的文档与工具不在提醒范围内。

已有重叠会在开始等待时提示。等待期间重叠清单或对应分段变化时，`files watch`、`reviews watch` 和带 `--until-request` 的等待可返回 3 和 `waitReason=file-overlap`。用 `files overlaps` 复查后继续等原票。单纯延长登记有效期不会反复唤醒，也不自动接受分段。`files pending` 仍只列待本人确认的申请。

使用 `files share` 时，`sharedBases` 给出所在仓库、当前提交、文件和对应 `.meta` 的 Git 对象号。队列为当时的每个登记者分别保留首次共享的基线。续期不覆盖，另一方归还登记也不会清掉本人的基线。只存路径和版本信息。旧版登记没有历史基线，需要继续协作的文件可重新 `share`，从这次观察开始核对。

本人运行 `files`、`files check`、`files release` 和 `publish begin/check/verify` 时查看 `sharedReview`。发布检查包含所选端上本人仍在共享的文件，即使本次没暂存它。双方分别在自己的命令回执中收到提示。已有的暂存冲突和分段许可仍单独判定。即使 `verified=true` 或已指定 `--reviewed-shared`，推送前也要复查提示，尤其是从工作区验证到提交之间的差异。

- `newly-tracked` 表示原来不在提交中的路径现已进入 HEAD，`head-blob-changed` 和 `removed-from-head` 分别表示内容改变和删除。仅 `head-moved` 表示提交前移，这个文件的对象号仍相同。核对 `baseHead`、`head`，在 `repo` 指向的检出中以完整提交号查依赖。子模块还须核对父仓的 gitlink。
- `vsHead` 对比当前提交与工作区，`vsIndex` 对比暂存版本与工作区。看 `ranges` 的旧端和工作区起始行、行数。首次提交前出现 `partial-index` 时，先核实暂存版本缺少的行。`worktree-diff` 只表示差异，不能推断作者。区间为 `enclosing`、有省略项、文件过大或 Git 状态不可确认时，逐段人工核实。共享检查的 Git 查询共用 10 秒预算，超出时标为不可确认。每次最多读 32 MiB 工作文件、32 个差异对象，单文件 2 MiB，每项最多显示 32 段。申请发布权前先读共享提示，取得发布权后仍须执行 `publish check` 核对最新版本。
- 工作区测试通过后，仍要对实际提交做只读检查。用 `git --no-optional-locks show <提交号>:<仓库内路径>` 查看提交内容，用 `git --no-optional-locks grep -n -F -e <旧引用> <提交号> -- <范围>` 查旧路径，再用 `git --no-optional-locks cat-file -e <提交号>:<依赖路径>` 确认新依赖已入库。需要补交时重新核准行和发布范围，不要直接整文件暂存。

### 同文件分段与交接

[直接编辑](#直接并行编辑)的文件不走分段申请。要和其他登记者分开修改同一个 Unity 输入文件，先在票外用 `files lines` 对照工作区与所在仓库的 HEAD。`$file` 是项目相对路径，`$role` 是单端角色。按当前工作区升序填写 `$lines`，同一请求可以混用行号替换和整行增删。混合请求会对替换区间也核对附近三行。若上下文缺失，初次预览会尽量指出已确认不同的相邻工作区行号，并列出在同一快照中可单独通过的分组。分组仍需分别申请和核验，先交付一组，再按新基线复查另一组。工具只读文件、Git 工作区及索引，交接记录保存在本地队列。不会自动修改、暂存、提交文件或联系其他聊天。

- 明确只申请独立区段时可直接用 `files claim <单端角色> --tag <任务名> --lines <行号或锚点> <文件>`。命令复用相同的映射与审批流程。只接受已有其他登记者且可独立提交的 `split`，不接管整文件。无登记者、重叠或无法独立拆分时拒绝。需要协调整文件归属时仍用 `files propose <角色> <文件> <行号> --tag <任务名>`。
- 双端同一路径、同一选区可以一次申请。使用 `files lines both <文件> <行号或锚点>` 预览，查看 `sides` 和 `canRequest`。用 `files claim both --tag <任务名> --lines <行号或锚点> <文件>` 提出请求。两端必须均为独立分段，文件对象、模式、工作区全文及行映射一致。预览遇到差异时看 `differences` 和两端的 `sides`。工作区元数据默认按原始字节比较。仅当标准两行 `.cs.meta` 的差异限于 LF 与 CRLF，且按 LF 还原后与两端同一已提交、未暂存的普通文件对象精确吻合，才允许合并申请。沿用首次导入的 GUID 格式检查，`metaEol` 标明各端换行。登记、确认、复核和发布仍各自绑定原始摘要，申请后单端只改换行也会拒绝。额外导入字段、缺少末尾换行或 GUID 不同都不能使用这条例外。各仓的索引、基线、登记和已占范围仍分别核查，两个请求一起建立或全部不建。
- 同一登记者待审的两份匹配申请会在 `files pending` 和持票提醒里标出 `paired`。用 `paired.inspect` 核对两端后，可用 `paired.accept` 给出的 `files accept <申请 ID> <另一端 ID>` 同时答复。任何一端已换版、失效或已答复，两端都不新增确认。也可分别处理。仍需每位登记者确认，写入后分别完成 `files review` 和发布核对。
- `files lines` 同时检查工作区差异、有效登记及已有分段。独立分段看 `route=split` 和 `canRequest=true`。预览不占位，申请和接受时重查。申请只建立 `pending`，仍须逐方确认、按票写入、复核和核对提交对象。
- 普通替换按 HEAD 行比较。若已有分段基于这个文件的旧版本，`mappedSections` 给出请求编号、旧文件对象 `from`、当前对象 `to` 和换算后的 HEAD 行或锚点。工具在本地核对仓库、路径、文件模式、导入信息及历史对象。每段连续行必须保持完整，首尾行在两版中唯一、顺序可核对。整行增删保留两侧锚点和删除范围。仅用换算结果判断另一份请求是否重叠，旧申请、确认和预期提交对象不变。旧申请自身换了文件基线须按当前版本重新提议，除非符合下方的[原登记者先提交](#原登记者先提交)条件。
- `route=blocked` 时先查 `conflicts` 的原因和处理提示。真正的 `overlap` 要避开所列区段及锚点，或和参与人协调。遇到 `section-race` 重新预览。旧范围已改、重复或换序、缺少历史对象、元数据不符或超过比较预算时，由参与人用 `files check` 复查，确认后关闭旧请求或按当前版本重提。单次最多读取 8 个历史版本，每个文件最多 2 MiB，跨版对齐共用 200 万个比较单元。无法核对时不会自动转交、撤销或批准。
- 等行替换用 `'20,100-102'`，行号从 1 开始。大文件多处小改时，完整比较超出预算会改算对角线附近的候选路径。只有能证明所有最优路径都在范围内才采用，沿用完整比较的选行顺序。超出预算仍无法定位时，预览以 `alignment-limit` 和 `blockedLines` 标出工作区行，不能据此申请独立写入。
- 多处整行增删用 `'after:20+2,after:100-3,after:200+1'`。先按**写入前同一份工作区**的行号登记。例中在第 20 行后插入两行，删除第 101 至 103 行，在第 200 行后插入一行。`after:0` 表示首行之前。完成后 `files review` 会按前面区段的增删自动换算后面的间隔。
- 已经落盘时用 `--existing`，各位置按**落盘后的工作区**填写。上例应改用 `'after:20+2,after:102-3,after:199+1'`。加号表示当前位置后紧跟本次已插入的行，减号表示 HEAD 中的行已从当前位置后移除。工具核对上下文，实际归属要由双方确认。
- 混合修改可一次申请，例如 `'4-5,after:5+2,10,after:15-2,18'`。替换第 4、5、10、18 行，在第 5 行后插两行，删除第 16、17 行。写前只填原行号，复核自动换算。已改完再用 `--existing` 时填 `'4-5,after:5+2,12,after:17-2,18'`。逐端核对 `mixed=true`，等行替换的 `insert` 和 `remove` 相等。

```powershell
node $q --project $p files lines $role $file $lines
# 核对 canRequest、mapping、mappedSections 和 conflicts。已落盘的改动在两条命令末尾都加 --existing
node $q --project $p files claim $role --tag include-move --lines $lines $file
# 原登记者查看 sections 中 awaitingMe 的项，再用请求 id 确认
node $q --project $p files check $role $file
node $q --project $p files accept $requestId
# 仅发起者在 split 获得全部确认、完成写入后执行
node $q --project $p files review $requestId
# 涉及 C# 旧方法时，在暂存提供方文件前复查调用方
node $q --project $p files callers $requestId
# 仍持有写票且确实写过该 C# 文件时，关联已复核分段
node $q --project $p files written $edit.id $role $file
# 复核后遇到续期或别处插行，原发起者在暂存前批量重核
node $q --project $p files recheck $requestId $anotherId
```

1. 等行替换走 `route=split` 时，`mapping` 显示基线行 `baseLine`。默认只提议尚未改动的行，`--existing` 要求选定行都在等行数的替换区间内。未跟踪或无法对齐时，普通行号请求可走 `route=owner`，由唯一的其他登记者处理请求并负责文件和 `.meta` 的提交。未跟踪文件不能拆成两个首次提交。索引与 HEAD 不一致时保留暂存，查看 `publish status`，由暂存者处理提交或合并冲突。即便索引内容恰与申请时的工作区一致，也要等此文件的 Git 基线确定。文件对象、模式、导入信息和约定范围都没变时，已确认的分段可重试 `files review <id>`。若对方已提交该文件，先核对新 HEAD 与工作区的剩余差异。唯一原登记者归还后按第 3 步核对能否独立登记。仍有其他登记者且确需重新划分时，关闭本人的旧申请，用 `files lines <角色> <路径> <当前行号> --existing` 核对已落盘的独立改动，再用 `files claim <角色> --tag <任务> --lines <当前行号> <路径> --existing` 重提并取得确认。
   - 已获批且原登记者仍在时，申请人可在写票的 `ready`、`held` 回执和 `files check` 中查看 `acceptedDrift`。提示只比较工作区和登记，最多读取 16 MiB，无提示也要核对 Git 基线。若其他人改了选区外的行，写入前用 `files recheck <申请 id...>`。工具按原 Git 文件对象重新定位，核对其他分段。只有位置唯一、目标内容、导入信息、登记身份和已批准范围都没变时才保留批准。核对 `checked[].selection` 中的新位置，持票写入后再用 `files review`。目标已改动、位置不唯一或文件基线变动时停止，不能用写前重核追认新的改动。
   - 整行增删须得到 `route=split`、`anchored=true`。逐处核对 `after`、`baseAfter`、`insert` 和 `remove`。每侧使用三行上下文，靠近文件边缘时连同边界核对。两侧必须分别唯一对应。独立增删锚点之间留三行。相邻替换可以和增删共用外侧上下文，夹在中间的未选行必须保持原样。待替换和待删除的行须与 HEAD 一致。登记重叠、其他改动占用上下文、重复区段、超出范围或基线不明时拒绝，不自动转成整文件交接。可重新划分区段，确需交回原作者时先协调。
2. 发起者用短任务名说明意图。原登记者在 `files`、`files check` 查 `sections`。用 `files pending` 只读查看需要本人确认的请求。登记后要长时间在票外工作时，可在本对话另起只读命令 `files watch [秒数]`，与准备工作并行。连续提交多张票时用 [`reviews watch --mine`](#定位复核阻塞与本地提醒) 同时等本人所有票和申请。单票用 `wait <id> [秒数] --until-request`，有尚未知悉的待确认申请时提前结束本次等待，退出码为 3，`waitReason=section-request`。原票继续执行，查看申请后按 `sectionWait` 用原 ID 接着等。接受前核对工作文件、原差异、任务名和拟提交范围。所有其他有效登记者都接受才进入 `accepted`。交回原登记者的请求进入 `assigned`，发起者不能代提。因协作需要等待时先在票外准备，禁止持有发布权等回复。
   - `checkpoint <迁移票 id> --until-request` 和 `finish <id> compile --until-request` 先提交操作，有申请时只结束本地等待。仍处于 `finishing` 时禁止直写，回复申请不移交 Editor。查看 `sectionRequests`，处理后执行回执中的 `sectionWait`，不要重发检查点或最终编译。普通写票归还后编译使用新票 ID。双端迁移最终编译可同时加 `--until-repair`。修复许可先提示，待审申请仍一并列出。若原票已回到 `held` 或结束，保留真实结果和退出码。
   - `finish … compile --submit-verify` 本身立即交回新验证票，按回执 `sectionWait` 等待。不要把等待选项加到测试参数中。本人仍有文件登记时，`held` 回执会给出 `fileWatch`。在检查点之间处理编译错误时，用这条只读命令并行接收新申请。只在下一次命令开始时检查，可能错过这段时间。
   - 暂时无法交接时，登记人从 `files pending` 取 `acknowledge` 参数，按 `files ack <申请 ID> <摘要> --until "双端验证并推送后交接"` 写一行条件，最多 120 个字符。可用同一摘要更新条件。知悉后仍为 `pending`，不批准、不续期、不改变任何票。只暂停本人对这个版本的重复提醒，`files pending` 仍列出待办。申请改动范围经复核修订或换人后，重新检查并提醒，其他登记人仍要独立决定。
   - 发起申请后，按 `waitForDecision` 在票外等待，或用 `files wait --section <申请 ID...> [--seconds 0..86400]` 合并等本人发出的 1 至 32 个申请。默认等一小时，0 只查询。只读本地队列，不查 Git，不持有 Editor。已有申请不再待审，或等待期间有人回复、部分确认、登记人变化时，返回 `section-update`。看各项的 `state`、已确认和所需人数、知悉条件，按 `waitForPending` 继续等仍在待审的项。已有知悉条件不会反复唤醒。已结束且没有可查说明、过期或无权查询显示 `unavailable`。取得写票或发布权也会停止等待。该模式退出码 3 提醒核验，不授予写入权。按 `inspect` 复查原文、范围和登记后再动手。
   - 申请人用 `files check $role $file` 查看 `sections[].acknowledgements`，含登记人、时间和条件。也可在票外用 `files wait $role --on-ack $file` 等任一登记人知悉本人的申请。已有回执时立即提示，`waitReason=acknowledged` 返回 3，条件在 `files[].sections[].acknowledgements`。去掉 `--on-ack` 继续等文件释放。知悉回执仅在本地队列向申请人和回应人显示，不能当成交接已经完成。登记解除后若原申请还在，先核对当前登记、差异与分段，再处理自己的旧申请。
   - `files watch` 每秒只读一次本人有效的文件登记和尚未知悉的待确认请求，不要求有活跃的 Editor 票。默认等待一小时，可指定 0 到 86400 秒。收到请求时返回 3 和 `waitReason=section-request`，超时返回 3 和 `timeout`。没有登记或登记已全部释放、过期时返回 0 和 `idle`。直接编辑的路径不计入。处理后仍需等其他申请时重新运行。该命令不联系 Editor、不续期、不自动接受，也不会跨对话发送消息。
   - `sectionRequests` 显示待本人确认的申请。按 `inspect` 给出的参数检查工作区。`pendingMs` 从本次提议或实际修订起算，满五分钟标记 `longPending`。原文和登记不变的复查不重置时间，旧请求缺少时间时为 `null`。`waitingBehindYou` 只列发起者被本人直接挡住的票号和阻塞票号，无法据此认定写入范围。用 `status <本人票 id>` 查单票。`status` 和 `status --recent` 在本人每张 `running` 或 `finishing` 的票上附同一批待审申请，按票号筛选也能看到。本人排队、让行或检查中的每张票也会在 `list` 和 `status` 显示 `pendingSections` 的数量、最久等待和查询命令。没有运行票时，一条本人记录还会列出完整申请。用 `wait <id> --until-request` 可在有待办时先返回，不打断后台排队。查询他人票时只在本机标准错误流提示数量和等待时间。
   - 只轮询 JSON 用 `list`。它读取本地快照，按队号列出活动票的 `id`、`seq`、`kind`、`state`、`editors`、`mine` 和适用的匿名 `testProgress`，不巡检进程或变更票。本人正在运行或收尾的每张票同时给出跨端的 `sectionRequests`，没有尚未知悉的待审项时省略。项目入口导出的 `Queue.snapshot(db => db.list())` 也在这些行附上申请。合并多票时按申请 `id` 去重，用 `revision` 识别修订。没有运行票时可直接用 `files pending` 检查本人全部待审申请。持续 `wait` 会在新申请、修订、满五分钟或直接阻塞关系改变时提醒，同一状态约每分钟再提醒一次。
   - 长脚本期间，`wait` 和 `run` 的进度行、`holds`、`reviews`、`cases <id>` 与 `notices --tests` 的标准错误流也会提示本人待确认的总数、最早一条已知的等待秒数和已满五分钟的数量。跨端统计，进度行不列文件名或双方身份。用 `files pending` 查看详情。`run` 输出长脚本结果后仍有申请时再次提示数量。终端若收起标准错误流，用 `submit` 后接 `wait <id> --until-request`，或另起只读命令 `reviews watch --mine`。只读提醒不代批、不唤醒离线对话。
   - `mapping[].changed` 只描述提议时该行与 Git 基线的差异。参与者用 `files check` 查看 `pendingSnapshot.worktree` 的当前文件摘要比对结果。取值为 `same`、`file-changed`、`metadata-changed` 或 `unknown`，其他入口未读取文件时为 `unchecked`。这次只读检查最多读取 16 MiB，不确认 Git 基线或代替接受。
   - 新的 `pending` 分段若仅有其他行改动或原登记续期，发起人和原登记者均可用 `files recheck <请求 id>`。双端可在同一条命令列出两份请求编号。某一份失败时看 `conflicts[].side`、`path`、原 `selection` 和 `reason`，能定位到具体基线行时还会给出 `baseLine`。保留通过项，逐端处理冲突。从原 HEAD 行或锚点重新定位，核对 `checked[].previous`、`selection`、`mapping`。普通待写行须在两边唯一，已落盘的独立修改还须投影为相同 Git 对象。目标、行尾、锚点、文件对象、模式、导入信息或登记身份改变，重叠、已过期、已关闭或旧请求缺少依据时，按 `conflicts` 核对后重新提议。
   - 重核通过仍为 `pending`，保留原编号和截止时间。工作区或登记基线变化时会更新 `revision`，清除本申请原有的部分确认，数量见 `cleared`。所有原登记者须查看新范围，再执行 `files accept <请求 id>`。已经全部接受、尚未 `review` 的阶段仍按下步核验。
3. 确认只表示协作约定。整文件共同负责时才用 `files share` 并列登记。分段独立负责时保留原申请，持相应写票后再写入。按登记内容逐行替换或增删完整行。保留其他字节、文件开头的编码标记、原行尾和导入信息。新增行沿用相邻的工作区换行，推算独立提交时沿用相邻 HEAD 行的换行。`--existing` 的双方确认后不再改文件。发起者在暂存前执行 `files review`，按 HEAD 和选定行计算独立提交应有的 Git 对象 `expected`，不写入 Git。首次复核前若其他人又修改了文件、基线或导入信息，先检查下列条件，无法证明独立时重新划分。
   - 删除或替换 C# 行时，`files review` 在登记事务结束后返回 `consumerReview`。分段为 `accepted` 或 `reviewed` 时，也可按 `callerPreview` 只读复查。工具只看获批区段对应的 HEAD 行，在同一 Git 仓库内查找与文件同名类型的单行静态方法声明和单行 `类型.方法` 文本。子模块按自身的 HEAD 核对。别名、实例调用、多行写法和跨仓调用可能漏报，注释和重载可能误报。无匹配、`incomplete` 或 `worktreeChanged` 都不能证明待发版本编译通过。
   - 比较申请基线 `sectionCommit` 和本次 `head`，再逐个看 `consumers` 的提交、暂存和工作区行号、Git 对象、登记者及关联分段。`sections[].staged` 只说明索引对象等于该分段预计提交的对象。若工作区已迁移而索引仍引用旧方法，先核对原行为和保留的他人改动。调用方能独立兼容旧版时先发调用方，互相依赖时将获准的调用方和提供方放进同一次提交。按实际发布组合编译，跨仓另核父仓消费者与指针。扫描不会替人暂存、授予发布权或放宽复核。
   - 分段已 `accepted` 或 `reviewed`，且已无其他有效登记者时，发起者在 `ready`、`held`、`status` 或 `files check` 回执看 `releasedSections`。有归还时的读数才会显示 `atRelease.fileChanged` 和 `indexChanged`。它们分别比较当时的 Git 文件对象与原申请、当时的索引对象与 HEAD。取票不等 Git，未取得读数时显示 `null`。可以在取票前运行 `files recheck <请求 id...>`。
   - 此时 `files recheck` 仅预览。每份申请须有一位已接受的原登记者，且没有别的活动分段。工具检查原 Git 对象、当前文件、文件模式、仓库和导入信息，要求去掉申请人的修改后精确还原当前 HEAD。支持尚未动笔、已按约定改完或用 `--existing` 登记的整行替换及锚点增删。核对 `checked` 中每项的 `base`、`selection`、`applied`、`expected` 与完整余差，确认剩余内容由本人负责后，逐端执行该项的 `adopt` 命令，即 `files adopt <请求 id> <预览摘要> --verified`。
   - 原登记者离开后，本人又整文件 `claim` 成功，旧分段仍然有效。`releasedSections[].wholeFileClaim=true` 提醒你在继续写入前先处理旧分段。即使 `files recheck` 显示 `base=expected`，也要检查 `checked[].beforeWrite`。值为 `adopt` 时，核清完整差异和导入信息，**写入前**执行同一项的 `adopt` 命令。这一步保留已有登记，关闭旧分段。确认返回 `closedSection` 和 `claimRetained=true`，接下来按整文件流程操作，省去 `files review`。
   - 申请人已有唯一整文件登记时，可以在暂存前用 `files recheck --close-released <请求 id...>` 批量收尾。每项都要有原登记者主动归还时的 HEAD 和索引文件对象，与当前文件基线一致。已审核的分段还要按原审批重现双方提交对象和工作区全文。通过的项目自动关闭本人的旧分段，保留原登记。不满足条件的留在 `conflicts`。先等关联补丁结束。登记过期、仅剩一人或文件名相同都不能证明已交接。
   - 尚未动笔的等行申请如果仍有申请前的差异，工具不会自动关闭。仅当工作区仍逐字匹配申请前本人成功写入的读回记录、原登记人已归还、申请行与当前差异分离时，普通 `files recheck` 才能给出 `requiresDiffReview`、`priorReadback` 和完整差异范围。读回记录无法证明所有差异的作者。核清每一处来源后再使用返回的 `adopt`，未核清的内容不能随整文件提交。
   - 确认时重读并校验同一预览，成功后在一次事务内登记该文件并关闭本人原申请。已有本人的登记和首次观察会保留。存在交叉改动、其他登记者、暂存或未合并的目标文件、脏的 `.meta`、过期或预览后又发生变化时拒绝转换。保留原申请核对 `conflicts`，不要用关闭申请绕过检查。转换不授予写票或发布权，不改 Git 或工作文件。后续按整文件独立登记流程核对并仅提交本人改动。
   - 已经 `reviewed` 的分段遇到续期或其他位置改动时，发起者可用 `files recheck` 一次重核 1 至 64 个不同请求。具备仓库、原文件对象和登记身份凭据的双人分段，唯一原登记者也能在暂存前运行相同命令。以 `files separate` 的两笔对象校验为准，重核只更新重新证明的工作区对应关系，不替发起者审核、接手或提交。复核期间重新读取文件、索引及元数据，在事务内复查原申请与登记。两端独立验证，任何变动均不得改写原审批的行摘要和 `expected`。逐条查看 `checked` 中的原行号、新行号和 `expected`。任一项未通过时退出码为 3，`conflicts` 给出原因，其他已通过项仍然生效。
   - 若原登记者已先提交，重核先按[原登记者先提交](#原登记者先提交)验证两笔对象。返回 `step=requester` 时沿用原请求，无需关闭、重提或再次接受。其余情况要求同一仓库和路径、同一文件对象、模式和导入信息。新请求在确认、复核时允许 HEAD 仅因无关提交前移，仍检查工作区摘要、对应 `.meta` 的提交对象和工作区内容。旧锚点请求缺少这些依据时仍须原提交一致。重新对齐后须仍是原基准行或原基准间隔，选定的内容、行尾和锚点上下文保持不变，且只提交这些行的 Git 对象完全相同。同一登记者只换任务标签时，已审核的独立分段可用 `files recheck`，仍须保留连续登记标识和完整原审批凭据。通过后看 `retagged`。只有一位原登记者用 `patch` 改了其他行、最近写票号发生变化时，发起人可以按 `recheck-owners` 的 `recheck` 命令原位核验。原登记者仅一位时也可由他核验。多位原登记者中有两人及以上换票时须重新确认。须查到本项目该登记者成功写入的原始回执，端、路径、当前全文和 `.meta` 摘要一致，二次读回及独立提交对象检查均通过后，才更新写票号并返回 `patchSeq`。原审批和有效期不变。回执缺失、变动超出该回执或还未完成首次 `files review` 时不采用新票号。撤销后重登、交接换人、变更目标行、无法精确对齐或旧记录缺少复核摘要时，核清后按原流程重新确认。命令不改源码、索引或发布权。
   - 原登记者执行 `files recheck` 时，若分段仍待发起者完成首次 `review`、文件基准已变或无法重现审核内容，查看 `conflicts[].requesterAction`。通过原登记身份复核后，发起者在 `files pending`、`files watch` 和本人票的 `sectionRequests` 中收到同一条本地提示。先查 `files check` 及实际差异，再按提示核对分段。该提示没有接受权限，重复检查不刷新等待时间。申请成功重核、改版、关闭或登记失效后提示消失。`files separate` 仍为只读预览。
4. 分段发布时先按[多仓发布与暂存冲突](#多仓发布与暂存冲突)取得发布权，手工核清并只暂存本次行。分段工具只计算预期对象，不写入 Git。手工暂存部分内容时，先在文件所属仓库写入目标 blob，并在该仓用 `git --no-lazy-fetch --no-replace-objects -C <仓库路径> cat-file -t <对象 ID>` 确认可读且类型为 `blob`，再更新该仓索引。不同检出的子模块可能使用各自的对象库。发起者的 `publish check` 和 `publish verify` 会比对源对象、目标对象及模式，并在各自仓库批量核对目标 blob。缺失或类型错误时停止并报告仓库、路径和对象 ID。删除项和子模块指针仍按原差异和配套声明核对。整文件夹带他人改动、带入对应的 `.meta`、尚未复核的分段或由发起者提交原登记者负责的文件都不能靠 `--reviewed-shared` 放行。若取得发布权之前 HEAD 已前移，再按锁定的基线检查文件对象、模式、导入信息及复核后的工作区摘要。持有发布权期间仍按整仓检查。有已复核的分段时，其他人不能整文件发布。默认先提交发起人复核过的独立对象，完成 `publish verify` 后再关闭请求。原登记者或另一发起人再按新的 HEAD 核对剩余改动。需要原登记者先交时见下节。
5. `files recheck` 报 `Ambiguous or repeated content` 时，先对照提示的 HEAD 行号和当前差异。如果选区中混有重复的括号、空行或未修改的上下文，先用 `files lines <角色> <文件> <行号,行号>` 预览真正需要替换的各行。不要省略任何将要改的行。仍有歧义就和原登记人协调。交接结束、拒绝或需要重提时，参与者用 `files close <请求 id>` 撤下请求。若同一修复已有负责人，可从 `files pending` 或待审提醒复制 `closeWithReason`，末尾追加一条说明，例如 `files close <请求 id> --reason "本批正在修复，等合并验证后再核对"`。说明限 120 字单行，避免填写源码或敏感信息。`files close --help` 只显示用法。不附说明就关闭的申请无法事后补写。若仍需交接，用 `files ack` 保留申请。仅原申请人可在本机用 `files closed [请求 id]` 查询。`files` 和对应路径的 `files check` 也会显示 `closedSections`。再次用 `files lines` 查看或通过 `files claim --lines`、`files propose` 申请时，`lastFileClosure` 提示其他参与者最近给本人的同端同文件关闭说明，换标签也可见。它不代表同一行，先核对范围和当前版本。提示不拦截申请，也不写入新申请。全队列仅保留最近 64 条带说明的记录供 24 小时内查看，未填写不留记录。说明不构成批准、测试结论或写入权，关闭不撤销文件登记、写票或 Git 操作。每组最多 64 条活动请求，同一人同一端同一文件一条，最迟随最早的相关登记在 24 小时内到期。每次 1 至 128 行，含增删时合计最多 32 个位置，替换行只计一次，UTF-8、LF 或 CRLF、最多 65,535 行，文件及对应的元数据各限 2 MiB。交接记录保存行号、摘要及关联信息，不保存源码。未通过上述入口的外部操作仍需逐段审查。

### 原登记者先提交

受跟踪文件的分段已获所有原登记者接受、发起人已完成 `review` 时，参与者可在暂存前执行 `files separate <分段 id>`。支持等行替换和有锚点的整行增删。预览只读，不代为暂存或关闭请求。

先获批再改的等行替换，可能因括号移动、重复行或选区内某行没改，被差异工具显示为几段增删。已复核的文件字节仍一致时，`files separate`、`files recheck` 和分开发布的检查按原行号在内存中还原写入前的选区，核对原映射、区外内容和已审 Git 对象。再从原登记者的独立对象按工作区行号逐行应用替换，结果必须与完整合并对象一致。原登记者先提交并释放登记时，仍须核实已提交对象与写入前文件一致，按原流程确认接手。事后通过 `--existing` 登记的替换仍需逐行对齐。

有多名原登记者、同一 Git 基准上有多份彼此确认且互不重叠的已审分段，或原登记者没有独立差异时，预览给出 `step=requester-first`。只允许发起人先按原顺序提交审核过的分段。核对 `first.from` 和 `first.to`，按 `publish` 使用 `--reviewed-shared` 检查和复核，不加 `--separate`。同文件其他申请的编号、申请人、基准或行范围无法核实时，先协调分段。核实远端并关闭申请后，`after` 中的登记者分别复查新基线上的余差。不能把几位登记者的全部余差交给一人发布。遇到跨文件循环，可先交其中一份不依赖其他修改的发起人分段，再释放发布权。文件、索引、元数据或登记有变化时按提示重新核对。

只有一位原登记者和一位发起人、两笔都有独立差异时，才可调整为原登记者先提交。原登记者应先核清去掉该分段后的全部差异都由自己负责，分别提交的代码各自能通过必要的编译、验收和依赖检查。无法确认就协调后重新划分。

1. `step=owner` 时原登记者先取得短发布权，只暂存排除已复核分段后的内容。核对 `first.from` 和 `first.to`。在原有发布参数末尾加 `--separate <分段 id> --reviewed-shared`，依次做 `publish check`、提交和带原摘要的 `publish verify`。可在最后一个共享确认参数前连续指定最多 8 个不同分段，每个文件一份。核清后推送，立即归还发布权，保留有效登记和分段。
2. 发起人在暂存前用 `files recheck <分段 id>` 核对余差，或直接用 `files separate <分段 id>` 预览两笔。若当前 HEAD 中的文件恰好等于第一笔提交的目标，`recheck` 返回 `step=requester`、新基线的 `mapping`、`base` 和 `expected`。按 `next` 复核后两个对象与 `separate` 的 `second.from`、`second.to` 一致。原申请保留原基线和 `originalExpected` 所示的原目标，避免覆盖首笔证明。发起人另取发布权，只暂存已核对的余差，按 `publish` 给出的 `--separate <分段 id> --reviewed-shared` 独立检查、提交和复核。`step=complete` 只表示文件对象已对齐，仍需核实提交和远端后再关闭申请、归还登记。
   - 漏写 `--separate` 时，`publish check` 和 `publish verify` 仍拒绝本次操作。若按已确认分段重建的两笔对象、暂存或提交内容以及其他发布参数全部吻合，`conflicts[]` 会标出 `step`、`firstCommitted`、本笔的 `base`、`expected` 和所需的 `publish` 参数。`firstCommitted=true` 表示本次发布锁的本地基线已包含原登记者的独立修改，远端状态仍需另查。此时核清余差即可，无需重复 `files review`。为 `false` 时当前核对的是原登记者的第一笔。
   - 核对共享改动后，使用顶层 `retry` 给出的完整参数数组重新执行。它保留本次仓库范围、已有分段和消费者声明，合并遗漏的分段，只在末尾保留一个 `--reviewed-shared`。复核提交时还必须匹配原检查摘要。没有 `retry` 时，先按冲突逐项核对，不要盲目加参数。
3. 两次检查都核对原工作区摘要、仓库、文件模式、导入信息、双方身份和实际差异，重建原分段并正向验证第二笔能精确还原全部内容。夹带对应的 `.meta`、其他分段、未复核改动、混合行尾或已更换登记身份都会阻止这条路径。重核时还会复查文件和元数据的暂存状态。即使行数和锚点都吻合，首笔对象或最终合并结果有任何字节差异也会被拦下。工具不推断每行的作者。若只改了其他文件导致 HEAD 前移，仍按发布锁的基线检查。

分段复核后，如果第三方已经提交了选区外的部分改动，双方都可用 `files recheck` 或 `files separate` 复核。仅当原提交仍是当前提交的祖先，且能用原行号上的完整改动块逐字节还原当前文件时，才返回 `partial.original` 和已提交的块数 `partial.landed`。此时由原登记者先交余差，`first.from` 指向当前文件，`first.to` 和第二笔的目标不变。发起方看到 `waitingFor` 时无需重复确认。拆开同一改动块、混入新内容或无法精确对齐时仍须重新协调。

#### 首笔提交后排队追加修改

`files separate <分段 id>` 显示 `step=requester`，首笔已提交且第二笔还没暂存时，唯一原登记者可以为同一个文件排一张后续补丁。保留本人的文件登记，按当前合并工作区填写行号。使用 `submit patch` 的 JSON 数组。每条替换仍须有唯一原文，整笔仅允许一个角色、一个已跟踪文件。可混用行号和整行增删，选区及其三行锚点保护范围不能碰到已审分段。第二笔暂存后不要再提交这类预约。

```powershell
$job = ConvertTo-Json -InputObject $edits -Compress |
    node $q --project $p submit patch $role --after-section $requestId --lines '371-372' |
    ConvertFrom-Json
node $q --project $p status $job.id
```

- 等待期间保留队号，其他可运行任务照常取得 Editor。原持票人查 `afterSection` 的目标对象 `from`、`to`，第二笔核实后再看 `commitId` 和 `released`。分段发起人按原顺序用 `--separate` 完成 `publish check` 和 `publish verify`，自行核实远端，归还发布权、关闭原申请，若另有本人文件登记也须归还。验证只绑定本地提交，推送状态须另查。缺少核验就关闭申请会使补丁失效。
- 条件齐备后按原顺位独立准入，不并入前票编译。写前重核第二笔提交仍在当前历史、目标文件对象、索引、模式、导入信息、登记身份、完整工作区摘要和行号。无关提交可前移，依据不全或存在新协作冲突时不写。补丁沿用普通等待期限和取消入口。需要随后验证时用 `submit verify <编译范围> --after-patch <补丁 id> <测试>`，不会用旧版启动该验证。

## 跨票编译错误

`node $q --project $p notices [scope]` 只读查看各端最近报告的 C# 错误。省略范围查询本组所有角色。即使队列已空也可查，不创建队列库、不回收票、不接触 Editor。先看文件、行列和错误码，核对当前内容、依赖与待执行的修复，再决定是否需要重编。同一位置报错可能来自依赖变化，不能凭它认定哪一行由谁写坏。

- 直接编辑的对话先按上节登记。确认写完实际改动且原票仍为 `held` 时，用 `node $q --project $p files written $edit.id $scope @paths` 记录本批确实写过的 C# 文件。只列现存的 `Assets/*.cs` 及子目录中的源码，按端分开，或在两端都写过同一路径时选 `both`。可用 `-` 传 JSON 数组。限单链接、规范路径、UTF-8、每文件 4 MiB，每次读取共 16 MiB。已获准共同负责整文件时用 `files share`。独立分段完成 `files review` 后可直接报告，回执 `writtenSections` 列出对应的申请编号、区段和有效期，不会新增或续期整文件登记。工作区文件摘要或原登记身份不符时先检查 `files recheck`。默认混合清单中有一项失败就不记录整批。互相独立的文件可用 `files written <写票 id> <范围> --independent <源码路径...|->`。登记或分段冲突时返回 3，`conflicts` 列出出错端、路径、原因及本次未记录的 `skippedSides`。同一路径指定双端时一起成功或一起跳过。核对 `changed` 和 `writtenSections`，冲突解决后只需重报未记录的路径。文件读取失败、票已变化或数据库错误仍会中止整批。登记不打开新写入窗口，不续票。补丁及提前修复会自动记录实际读回的版本。
- 普通编译、独占编辑收尾、迁移最终编译及测试前编译会在有明确错误位置时按端提示。迁移 `checkpoint` 不发布也不撤销跨票提示。错误位置先发布，队列独立核对文件内容。每端最多 32 处，核对最多 16 MiB。读不到、内容不符、超限或读回时本轮已结束，就不关联写票。换轮、恢复、原票提前修复后都不接受迟到的旧读数。
- `seq` 是报告错误的编译票，`compiledByMe` 表示本对话发起该编译。各条 `errors` 只给相对路径、行列、错误码及关联信息。内容摘要与最近写入记录相符时，`write.seq` 和 `write.owner` 指向那次记录。其 `basis` 分为工具读回的 `readback`、直接编辑者声明的 `self-reported` 和分段声明的 `self-reported-section`。分段回执在申请有效期间只关联唯一命中的替换行或新增行，`write.section` 指向该申请。删除点、锚点上下文和其他行不归给分段写者。同端、同文件字节、同位置和同错误码连续出现时，`firstSeq` 和 `occurrences` 标出初次和次数。旧票只有原始回执时标为 `legacy`，不回推写者。原始错误消息仍只在编译者的回执中。
- 同端另一个编译票有有效公开提示时，本票在首次读取该端失败回执时记下对照样本。原持票人可在 `compilers[].diagnostics.locations.priorNotice` 看提示票号 `seq`、采样数 `sampled`、当前保留的匹配条数 `matched` 和未匹配条数 `notInNotice`。`errors` 分页的 `items[].previousSeq` 只标出路径、行、列、错误码完全相同的位置。重复项按本轮实际条数计数。公开提示最多 32 处，未匹配的错误也可能早已存在。该信息仅用于协调修复，不能判定根因、归责或跳过编译。
- `contacts` 列出当前文件登记者。`mine` 表示本对话有匹配的写入记录或仍在登记中。关联提示随本地命令返回，不向聊天或外部服务发消息。本人 `begin`、`submit`、`wait` 和 `status <id>` 的详细回执用 `compileNotices`，阻塞等待时也在标准错误流提示。列表 `status` 和 `status --recent` 在标准错误流提示与本人相关的错误，`files` 及文件检查可查看与登记或查询路径相关的错误。
- 每端保留最近一批可定位的失败，后续该端成功且通过稳定检查后清除，最迟在 24 小时或对应票过期时退出。源码可能已被修复，提示只陈述当时所见。不会变更票序、自动重试、跳过编译或授权改动他人文件。

## 多仓发布与暂存冲突

共用工作区默认按明确路径发布。无关的暂存增删和分段留在原索引，不要求其他人先提交或清空。Git 发布权只协调同一分支的短期提交和复核，不占用 Editor。只有显式的 `publish commit` 会创建本地提交。它仍须具备提交授权，不会推送。

1. 在锁外准备改动和验证，按 `files check` 核对 Unity 输入归属。先 fetch，确认各仓分支、未推送提交和目标版本。检查完整清单、体积、字体和临时产物。等 Editor 时不要持有发布权。
2. 用 `publish status` 查当前发布者。给 `publish scan <范围> [--module <相对路径>] --paths -` 和同参数的 `publish begin` 传相同的 JSON 对象。键是角色，值是相对该端根目录的精确文件路径数组。包括删除的旧路径、改名两端、将更新的 gitlink 和负责提交的那份子模块内的文件。不能写目录通配符。单项目用 `project`，联动用 `both`。检查 `repos[].head`、`pin`、`drift`、`paths` 和 `preserved`。只有成功取得 `id` 才能暂存。
3. `preexisting-path` 仅指本次路径或其父子路径与已有暂存相交。区分大小写或 Unicode 拼写不能消除冲突。仅协调重叠的部分，独立工作可缩小清单先发。遇到旧调用的 `preexisting-index`，直接带 `--paths -` 重新检查和申请，不能要求别人腾空暂存区。没有列路径的旧调用只接受干净索引。遇到真实发布者、合并、索引锁或读取失败须核清现场，禁止清理他人的暂存或锁文件。
4. 只暂存清单内当前阶段负责的路径或已审分段，核对完整的 `git diff --cached` 和体积。运行 `publish check <id>`，逐项检查 `repos[].staged` 的路径、模式和对象。原暂存列在 `preserved`，不得纳入本次提交。其他对话仍登记的文件先核清区段再加 `--reviewed-shared`。多段文档按下节复核。核对成功后保留本阶段的 `review`。
5. 列过路径必须用 `publish commit <id> <review> --message <角色> <提交说明> ...`，再附本次 check 的原参数。每个实际提交的角色各写一条说明。禁止整库提交，也不要用 `git commit --only` 读取工作文件。工具用 Git 的独立索引从已审基线、模式和对象构建提交，运行仓库钩子，核实直接后继和保留项。不会替换原索引或重写工作文件。多仓中途失败时，先检查各仓 HEAD 和暂存，可用同一审核和参数继续，已提交且内容精确匹配的仓库会跳过。
6. 推送前执行 `publish verify <id> <review>`，沿用阶段参数，核对直接后继、模式、对象和保留项，再按[共享文件回执](#共享文件的提交回执)检查剩余行和依赖。推送精确使用已验证提交，复核远端。核清后 `publish release <id>`，检查 `released` 并按[发布后核对剩余登记](#发布后核对剩余登记)处理 `sectionRequests` 和 `claimReview.clean`。外部 Git 或手动改动仍可能改变分支和索引，出现差异时保留现场，按实际对象重新审查。

### 文档分段核对

文档编辑照常并行，不登记、不占 Editor。只有提交者在 `publish check` 时核对本次暂存。适用于父仓已有的根目录说明文件和 `Docs/` 中的 Markdown、RST、TXT、JSON。新增、删除、改名及其他文件按完整发布清单人工核对。

- `documentReview.files` 按发布基线和暂存的两个 Git 对象作零上下文比较。每段的 `before`、`after` 分别是原文和暂存版的起始行与行数。标题或 JSON 键仅供定位。相邻编辑可能合成一段，不能据此判断作者。仍需核对 `git diff --cached --unified=0 -- <路径>` 全文差异。
- 同一文件多段变更或预览不完整时，检查返回 3 和 `review-document-hunks`。核清总表与附件相应条目。误选其他工作时，仅调整本次本人暂存的区段，保留完整工作区和他人索引内容，再运行原检查。只剩单段且预览完整时无需额外参数。
- 确认所有段均属本次授权后，由提交者在 `publish check <id>` 原参数末尾追加 `--doc-review <documentReview.digest>`。无需其他人批准。`--reviewed-shared` 不能代替本项核对。确认绑定本次发布和全部受检文档的新旧对象与路径。出现 `document-review-changed` 时重新核对。提交后的 `publish verify` 继续使用原 `review` 核验整笔变更，不用重新确认文档。
- 预览最多展示 12 份文档、每份 24 段。超时、差异过大或无法解析时看 `partial`，对照原始差异核清所有未展示内容。不会修改文件、暂存区或已发布历史。仅直接调用 Git 的操作不经过这项检查。

### 分段发布顺序

`publish status`、`scan`、`begin`、`check` 和 `verify` 会在有相关分段时返回 `sectionOrder`。在锁外先用 `publish scan both --module <模块路径> --paths -` 区分 `module` 和 `parent`。省略模块路径时不猜仓库归属。只分析仍有效且已复核的分段请求，已提交的分段要及时核对并关闭。

- `first` 和 `after` 给出默认的先后顺序。双方的独立提交也可用 `preview` 提供的命令检查[原登记者先提交](#原登记者先提交)的条件。每项的 `first` 是分段发起人，`then` 是须等此分段的原登记者。同一文件、同一基准、同一工作区摘要下，互相接受且各自有独立已审对象的参与者列在 `independent`，各自可先送审本人的对象。首笔提交后其余各方仍须在新基准上复核。循环依赖列在 `cycles`，含涉及人员、具体请求以及本人是否在环内。单向依赖不会被并入环。
- 出现互等时，先按文件和依赖划分可独立提交的分段。涉及共享模块时先核对模块内的分段，完成一阶段并确认索引只剩原有无关暂存后归还发布权，再由下一方取得发布权、复核新 HEAD 并继续。父仓采用前重新核对模块完整提交及其消费者。禁止持有发布权等另一人提交。提示不改变授权或检查条件，也不证明某个提交可以脱离消费者独立发布。

### 共享模块和两个父仓

下例包含授权后的提交步骤。模块路径、消费者及角色按实际工程指定，`$target` 是已核实的共享提交完整 ID。每一步出现非零退出码都先核查，保留现场。

```powershell
$paths = @{
    client = @('Assets/Common', 'Assets/Common/Runtime/World.cs')
    server = @('Assets/Common', 'Assets/Scripts/Host.cs')
} | ConvertTo-Json -Compress
$paths | node $q --project $p publish scan both --module Assets/Common --paths -
if ($LASTEXITCODE) { throw '核对各仓现有暂存与操作' }
$batch = $paths | node $q --project $p publish begin both --module Assets/Common --paths - | ConvertFrom-Json
if ($LASTEXITCODE -or !$batch.id) { throw '没有取得本组发布权' }

# 如需发布共享仓，先仅在实际负责提交的检出中暂存并审查
$core = node $q --project $p publish check $batch.id --core client | ConvertFrom-Json
if ($LASTEXITCODE -or !$core.review) { throw '复核共享仓' }
node $q --project $p publish commit $batch.id $core.review --message client '更新世界规则' --core client
if ($LASTEXITCODE) { throw '核对共享仓提交结果' }
node $q --project $p publish verify $batch.id $core.review --core client
if ($LASTEXITCODE) { throw '共享仓提交不匹配' }

# 核准目标提交并按约定同步两份检出，按精确提交 ID 暂存指针与各端消费者
$intent = @('--pin',$target,'--consumer','server','Assets/Scripts/Host.cs','--no-consumer','client')
$parents = node $q --project $p publish check $batch.id @intent | ConvertFrom-Json
if ($LASTEXITCODE -or !$parents.review) { throw '核对目标指针及消费端差异' }
node $q --project $p publish commit $batch.id $parents.review --message client '同步世界规则' --message server '应用世界规则' @intent
if ($LASTEXITCODE) { throw '核对各端提交结果' }
node $q --project $p publish verify $batch.id $parents.review @intent
if ($LASTEXITCODE) { throw '父仓提交不匹配' }
# 获授权推送时先确认共享提交在远端可达，再发布父仓并核对远端
node $q --project $p publish release $batch.id
```

- 共享提交已存在时跳过 `--core` 阶段。只在父仓暂存区按已核实的完整 ID 指定 gitlink，避免从可能已变化的检出目录推断目标。`--pin` 要求两份检出及两个父仓本阶段将采用的指针全部一致。每个变更指针的端都要用 `--consumer <角色> <路径>` 逐个声明本批内容有变动、提交后仍存在的消费者。改名用新路径。已删除路径报 `consumer-deleted`，只从声明中去掉该路径，删除本身仍须纳入差异审查和提交核对。漏交或内容未变报 `consumer-not-in-same-change`。若该端只有退役项，或确认没有需要一起交付的消费者变更，使用 `--no-consumer <角色>`。工具核对变更内容，不推断语义依赖。普通发布拒绝任何未登记的 gitlink 变动。
- 一轮支持一个既有共享模块。每个 Git 工作树须位于登记根目录，从普通索引审查，不能外部指定 `GIT_INDEX_FILE`，单次只读 Git 命令限 10 秒、1 MiB 输出，每份变动清单最多 4096 项。多仓推送本身不能原子完成。部分成功时保留各端实际提交与远端读数，继续处理遗漏端，不能把一端成功当成整组完成。
- 中断后先查 `publish status`。原持有人可以沿用原 ID。没有按时长自动抢占。仅在核实原回合已中断、没有 Git 操作在途且已获交接权限后，使用 `publish recover <id> <原 owner> --verified`。按路径发布时，交接只处理本批尚未提交的暂存项。已核实未变的 `preserved` 不参与交接。有本批暂存时，命令只返回冲突清单和 `handoff`。逐仓核清内容和权限后，原命令追加 `--accept-index <handoff>` 才会按原基线转交并返回新 ID，旧 ID 同时失效。暂存内容再变则拒绝交接。没有本批暂存或旧申请尚未完成时仅解除原登记，再从头申请。交接前的审核摘要不能跨 ID 复用，已有提交需单独核对。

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

- 只在实际写入期间持票。稳定 Edit Mode 且手动刷新已确认时，可同时写互不影响、仅经导入生效的已有文件。普通 `begin` 继续用于独立的 C# 和着色器源码。**数据、UI、材质和美术源先登记，再用 `begin <范围> --files <路径...>` 取得按文件核对的普通写票。** 可混入普通源码。只写本次清单，不在票内调用 Editor、修改导入器或刷新。
- 按[可并行的输入类型](../scripts/queue/import-files.mjs)核对。支持 Unity 文本序列化配置（如 ScriptableObject 的 `.asset`）、材质、动画、UI、JSON/CSV 等数据文件。已有图片、模型和声音源可用 `--files` 原地更新，保留导入设置。队列只核对本机登记和磁盘输入，写者须确认没有外部直接读写、未保存的 Inspector 修改、自动生成任务或跨文件依赖。无法确认时保留独占。
- 每端路径相同时可选 `both`，整批最多 128 个目标。先检查已有文件和相邻的 `.meta`，再一次核对路径、归属、分段和活动写票。任一端不满足就不发票。成功回执含 `scopedFiles`。核对前后的 `files claim` 清单，确认没有冲突。归还申请只传达意愿，收到后仍可完成负责的工作。持票中不能把目标转交他人，`finish` 后按交付情况归还登记。

```powershell
$asset = 'Assets/Settings/Recipes.asset' # 换成已有的项目路径
$claims = node $q --project $p files claim project --tag recipes $asset | ConvertFrom-Json
if ($LASTEXITCODE -or $claims.conflicts.Count) { throw '先处理文件归属' }
$w = node $q --project $p begin project --files $asset | ConvertFrom-Json
if ($LASTEXITCODE -or $w.state -ne 'held') { throw '尚不可写' }
# 按核对过的原文修改文件，保留 GUID、对象身份和现有引用
node $q --project $p finish $w.id compile
```

- `blocked` 和退出码 3 表示没有写票，查阻塞者状态后重新申请。不能把缺失 id、排队中或 review 当作授权。即使中断也应核对并尽快结束自己的批次。`finish <id> compile` 对普通写票先归还再排编译，防止两个写者互等。写完可直接 `finish <id>` 后提交含编译的整轮测试。单独同步刷新用 `refresh` 或 `run compile`，底层为官方 `unity recompile`。
- 场景、Prefab、字体与图集、元数据、包与程序集、插件、ProjectSettings、创建或移动删除、原始文件读者、编辑器操作及尚未确认手动刷新的项目用 `begin --exclusive`，只在稳定 Edit Mode 或关闭时写，`finish <id> compile` 在原票中完成。已关闭的项目等按本机入口打开后再排编译。不得抢停他人 Play。

## 持票进度与长时间等待

已登记的 `open` 启动脚本可向标准错误输出单行 `Opening <角色> <阶段> elapsed=<秒>s probes=<次数> last=<原因>`。队列仅采纳票内角色、固定阶段和原因，`list`、`status`、`wait` 的 `openProgress` 也供后方受阻的票查看。`project-loaded` 仅表示本次进程写出项目加载记录，仍须正式 Pipeline 应答。`ready` 之后继续做原有的退出与稳定检查。进度不延长时限，也不能据此开第二个实例、退出 Play 或接管场景。

只读查询用 `holds`。同一份快照列出 `held` 的普通写票、独占编辑票和迁移票，已登记执行且仍由队列占用 Editor 的测试，以及各自的直接等待者。查询不调用 Editor、不读源码、不启动工作进程、不执行超时回收。空数组不代表 Editor 空闲。正在编译、等待领取或需要人工复核的票用常规 `status` 查看。

```powershell
node $q --project $p holds
# 原持票人可在实际阶段变化时报告，两个数字分别为已完成和总项数
node $q --project $p progress $edit.id editing 3 7
node $q --project $p progress $edit.id reviewing
```

- 测试行看 `testProgress`。运行票的 `status <id>` 也有此字段，直接等待它的票看 `blockingTest` 和 `blockedBySeq`。`wait <本人票 id>` 在进度变化时向标准错误流提示，例如 `#42 reporting-cases cases=12/20 last-progress=…`。只显示汇总，不展开用例名、单项判定、路径、参数或文件登记。双端测试提前归还一端后，只有仍被该票阻塞的等待者继续看到它的进度。
- 只等下一次进度变化时用 `wait <本人票 id> 120 --until-progress`。从本次首次读数开始，本人测试或直接阻塞本票的测试出现、换票、离开，或其阶段、完成数、总数变化时，命令以返回码 3 和 `waitReason=test-progress` 返回。对照 `previousTestProgress` 和当前 `testProgress` 或 `blockingTest`，当前字段消失只说明本票不再观察到那项测试。同一选项也可等本票的独立准备。阶段、关联构建、进度计数或必要子票状态变化时，返回 `waitReason=preparation-progress` 和 `previousPreparation`。本人或直接阻塞本票的编译出现、换票、离开、编译阶段变化或出现新重载标记时，返回 `waitReason=compilation-progress` 和 `previousCompilation`。单纯心跳、内存采样、时间戳和重复查询不触发。仍按原票继续等待，终态、复核和超时沿用原规则。可同时加 `--until-request` 接收本人待办。
- `testProgress.native` 和 `blockingTest.native` 显示持久任务的匿名状态、开始时间 `started`、最近读数 `observed` 和最近变化 `progressed`，时间为 Unix 毫秒。状态、阶段文本或进度值变化会立即更新。相同读数每五秒至多记一次。持续可读且没有变化时，先查原任务的执行条件。仅凭等待时长不能认定任务卡死。详见[原生任务的限时等待与取消](#原生任务的限时等待与取消)。
- `script-exited` 后，`testProgress.restoration` 和 `blockingTest.restoration` 按端显示恢复检查的 `step`、起始时间 `since` 和探测次数 `attempts`。原先在 Edit 的一端需重新回到 Edit，原有监听仍须确认空闲。仍在 Play 时不推定进入者或代为停止。脚本退出码为零也要等原实例复核。原监听明确报告所有会话都在关闭时，若最后一次等待正好跨过恢复截止时间，队列最多补一次边界复核。仅在原实例、原场景、无未保存更改、双端最新有效观察重叠且监听已空闲时才可通过。原脚本的失败仍保留，未确认则进入 `review`。
- 原持票人用 `status <id>` 查看 `restoration`。每端 `spentMs` 分开累计已结束的 `status` 实例查询、`vm_auto_editor_state` 状态读取、`inspectHost` 监听核验、`retry` 重试间隔和 `waiting` 等待同轮其他读数。当前阶段看 `since`，上一次未满足的条件看 `lastUnmet` 和 `lastUnmetStep`。检查结束后的 `elapsedMs` 是本轮检查墙钟，两端同时工作，不能相加。各项包含引擎应答时间。此处的 `confirmed` 只代表恢复检查结果，另须核对刷新计数、日志证据、输入版本和票的最终状态。旧票缺少这些分段时无法从总时长还原。
- `testProgress.stage` 从已登记派工的 `armed` 开始。带分项回执的脚本显示 `reporting-cases`，声明数量已报齐后显示 `cases-reported`。读到脚本退出码后显示 `script-exited`，原生操作仍待确认时另有 `nativePending=true`。
- 未登记分项的 Node 测试（如 `census`）由队列直接启动的脚本调用 `queueEntry` 后显示 `script-running`，进入 `nativeJob` 后显示 `native-active`。看 `testProgress.runner` 或 `blockingTest.runner` 的 `enteredAt`、`heartbeatAt`（Unix 毫秒）。脚本约每 30 秒更新一次心跳，数据库忙时跳过。心跳只说明该脚本当时能运行定时器，可能正在等子进程或报告文件。子进程、排队者和 Editor 不代发心跳。
- `runner.nativeStartedAt` 标记当前原生操作的开始，`nativeReturns` 和 `lastNativeReturnAt` 记录已归还的次数和最后一次归还时间。明确失败、本地拒绝也可能归还。仅凭心跳和归还次数不能推断采样帧、完成比例或通过状态。脚本开始报告分项进度后优先看分项，退出后看恢复检查。
- `completed` 统计已收到的分项终态，含成功和失败。`total` 取本次完整选择或脚本明确提供的总数。缺少总数、出现清单外用例或完成数超出声明时显示 `null`，等待提示用 `?`。没有分项登记和进度报告时完成数也未知。`lastProgressAt` 是最近一次收到新进度的 UTC 毫秒时间戳，无记录时为 `null`。日志更新、反复检查边界或查询状态都不刷新它。
- 完成数达到总数或脚本退出不能证明验证通过或 Editor 已归还。长时间没有新回执或心跳也不能据此认定脚本挂起。进度不改变 `testStage` 派工记录、顺位、超时、失败判定或交接条件。
- `since` 与 `heldMs` 只计当前可写阶段。`event` 表示最近一次取得写权的原因，包括初次取得、检查点完成、最终编译后待修和监听恢复后重新取得写权。迁移回到 `held` 时重新计算这段时长并清除旧报告。检查点和失败重试不重置原迁移期限。
- `blocking` 按调度器当前实际判定列出票号与排队时间。每张等待票只显示当前直接阻塞者，排队时长可能包括之前等待其他票的时间。常规 `status` 在持票行显示 `hold`，在等待行显示 `blockingHold`。`wait` 遇到持票阻塞时，在阶段变化及持票分钟数变化时向标准错误流提示。已启动的旧版等待进程可另开终端用 `holds` 查。
- `report` 是原持票人最后一次主动说明。`preparing` 表示仍在准备，`editing` 表示正在改动，`reviewing` 表示写后核对。可选的 `done total` 是同一批次的非负整数计数。用 `reportedAt` 和 `ageMs` 看报告时间与距今多久。没有报告时为 null，无法判断对话当前是否在工作。报告只保留最近一次，不续期、不申请写权、不改变队列顺序。不得按工作进程存活、持票时间或缺少报告认定原对话中断。
- `reviewAt`、`reviewInMs` 是原复核时间点和剩余毫秒数，时间点均为 UTC 毫秒。新票使用与执行进程相同的期限，`deadlineSource=recorded`。旧独占票按初次写入准入时间估算并标记 `estimated`，旧迁移缺少可靠时间时为 `unknown`。`expiresAt` 只用于 `ready` 领取期限。到达复核时间不会把 Editor 自动交给下一张票。
- 连续可写阶段达到 5 分钟提示 `long-hold`。若仍在准备则提示 `prepare-outside-hold`，到复核时间提示 `review-due`。这些提示不触发撤票或代为归还。先在票外完成阅读、设计和替换内容准备，再取票落盘。已有普通源码和符合上方条件的文本资源可以用下节的 `submit patch` 排队。独占票若尚未写入，可由本人 `finish <id>` 归还，准备好再申请。已写入时按原流程编译收尾。迁移中的退役入口和消费端必须保持隔离，不能在中间失败版本交票。

## 测试中并行准备源码

`manual=true` 只确认自动刷新抑制已生效。[Unity 的计数器不阻止显式 Refresh](https://docs.unity.com/en-us/engine/6000.7/script-reference/unityeditor/assetdatabase/disallowautorefresh)。实际退出 Play 时也观察到 RefreshV2 读入源码并触发编译。测试从编译到末次退出及恢复全程封住所占端的直接写入，包含多场之间的 Edit 空档。其他端与其他项目可独立进行。

同端忙时直接准备替换内容，通过标准输入提交 `patch`，无需占住 Editor 或另建工程。在 PowerShell 7 中按实际文件替换示例路径和文本。

双端项目可先用 `plan patch <范围>` 查看受影响端的监听记录，无需提供补丁正文。提交回执和等待时也会提示 `patchListeners`。其中 `last-observation` 是队列上次核实的监听，`pending-restoration` 表示另有票借用监听、尚需恢复。预检只查本机队列，当前会话、保存状态和实际 Play 以准入复核为准。

普通补丁须在所选端都处于 Edit 时落盘，不能自行借走监听。可以等正常退出。若确需在已授权的空闲监听期间更新，用下方的 `plan replace` 检查未执行的本人补丁，再用 `replace` 换成[带监听的双端独占票](#双端迁移时临时归还空闲监听)。取得写权后重新核对原文并自行应用改动，最后用 `finish <id> compile` 编译并恢复监听。旧票不会把补丁内容转交给新票。

```powershell
$edits = @(@{path='Assets/Scripts/Example.cs'; find='int retries = 2;'; replace='int retries = 3;'})
$job = ConvertTo-Json -InputObject $edits -Compress | node $q --project $p submit patch | ConvertFrom-Json
if ($LASTEXITCODE -or !$job.id) { throw '补丁未入队' }
# 可先做其他工作。需要结果时查自己的票
$result = node $q --project $p wait $job.id | ConvertFrom-Json
if ($LASTEXITCODE -or $result.state -ne 'succeeded') { throw $result.reason }
if ($result.compileTicket) {
    node $q --project $p status $result.compileTicket.id
} else {
    node $q --project $p run compile
}
```

- 单端按当前项目选择，登记的双端共改用 `submit patch both`，每项带真实角色 `side`，编译也选 `both`。同一文件按顺序替换，`find` 必须唯一。匹配时把 LF 和 CRLF 视为相同换行。即使有一处字节完全匹配，另一处只差换行或与它重叠也会拒绝。写回时保留选区之外和相同前后文的原始字节，替换段内的换行按原顺序沿用，新增行就近取行尾。排队后即使只改了换行，也须重新核对原文。仅限 Assets 下已有的单链接 UTF-8 普通源码和[可并行的文本资源](#手动刷新与源码写入)。资源补丁先由本人独自登记整批目标。保留原有 Unity 对象与脚本身份。禁止目录链接、元数据、二进制、创建与删除。一次最多 128 项、1 MiB 请求、4 MiB 单文件、16 MiB 原文。资源的现有 `.meta` 每份最多 256 KiB，整批最多 16 MiB。
- 确认独立时加 `--independent`，同端其他人还在写别的文件也可发布。已停止接纳写入的编译、正在运行或恢复的测试、明确的独占操作、同一文件和未完成的分段仍受保护。普通补丁保留原有顺序。`plan patch`、`plan replace <id> patch` 和 `replace <id> patch` 同样可在范围后加此参数。
- 正文通过管道交给后台进程。到号确认手动刷新和稳定 Edit，复核所有目标原文的 SHA-256 和资源提交时的 `.meta` 摘要。任一目标已变则整批 `stale`，按新原文重做。单文件原子替换并读回，多文件途中 I/O 故障会保留 `review` 供核实，不自动覆盖或回滚。队列外修改文件仍可能产生竞争。成功只表示已落盘，须核对编译结果或提交含编译的整轮验证。迁移用下节专用流程。
- 普通补丁的本人回执用 `earlierPatches` 列出更早的同端、同路径、同原文请求。只显示票序、是否属于本人和重合文件数，冲突索引只保存端、路径和原文合成的摘要。前票成功写入且读回证明原文已被替换时，队列立即将仍未派发的冲突补丁及其绑定验证标为 `stale`，无需等到号。前票取消、待复核或缺少读回证据时仍各自检查。`--after-section` 另按分段约定处理。

### 让测试依赖指定补丁

需要在补丁写完后直接编译并测试，可以在上例拿到 `$job.id` 后立即提交下列验证，省去另跑 `compile`。将示例路径换成项目的测试入口。独立项目用 `project`，已登记项目用实际角色名，双端补丁用 `both`。

```powershell
$test = node $q --project $p submit verify project --after-patch $job.id script Tools/Check.mjs | ConvertFrom-Json
if ($LASTEXITCODE -or !$test.id) { throw '关联验证未入队' }
node $q --project $p wait $test.id
```

- `run verify` 也接受 `--after-patch`。只绑定同一对话的一张排队中、执行中或有成功读回凭据的补丁。编译范围必须覆盖该补丁全部角色。补丁未完成时，验证保留顺位，空闲端仍可接其他工作。验证不会替补丁停监听。普通测试仍然独立，前后排队不自动建立依赖。提交普通测试时，如本人还有同端补丁尚未结束，命令会提示相关票号。
- `afterPatch` 显示补丁票号和状态。`confirmed` 只说明原补丁已成功读回且身份相符。失败、过期、撤销、进入复核或没有可信回执时，拒绝提交或将已关联验证判为 `stale`。重新提交的补丁有新 ID，旧验证不会自动跟随。
- 保护每个落盘文件和当时的 `.meta`，包括元数据原本不存在的情况。其他输入按普通验证准入。重新准备后、编译后开测前、提前归还和收尾时，复查仍占用端的保护内容。差异见 `protectedChanges`。即使补丁已并入其他票的编译，验证仍须通过自己的编译与恢复检查。需要验证整次独占编译的精确版本时用 `--after`。
- 等待补丁验证时，`status <本人验证票 id>` 的 `patchInputWarning` 提示变化的路径。用 `inspect-inputs <id>` 查差异和分段。持续 `wait` 时至多每 15 秒检查一次，变化时提示，带 `--until-progress` 时以 `patch-input-change` 和退出码 3 返回。提示不代表已获准换版。
- 本人先获批 C# 分段，再提交补丁并用 `files review` 核对实际写入，保留登记和分段。如果排队期间其他行改变，补丁写前、写后全文摘要必须与该分段一致。按 `recheck` 提示执行 `files recheck <分段 id>`，逐项核对原 Git 对象、获批内容、其他行的改动及调用方。重叠、元数据漂移、旧补丁缺少写前凭据或不能唯一对应原申请时，不可借此换版。
- 准入时所有差异都可复核才让出 Editor 等待本人确认。若 `wait` 返回 `input-review`，先完成 `inputReview.recheck` 指示的复核，再查 `status <id>`。确认可采用整份变更后执行 `inputReview.confirm` 提供的 `review-inputs <id> <摘要> --verified`。最多一次、最多 5 分钟，受原期限限制。只更新本张验证票，保留顺位，重新核对输入并照常编译。原补丁和其他关联票保持原版本。

### 共用同一次编译

普通编译派工前会登记与本轮相邻、已就绪且范围和编译策略完全相同的普通编译请求。轮转后，票号较小的等待者也可以共用本轮。派工和交付时都要核对实际轮转记录，且被轮转到后面的整段请求均须满足共用条件。整轮测试在全部占用端都处于 Edit 且本次编译覆盖全部占用端时，也可提供这次编译。不会等新请求、跨过其他工作或复用上次结果。要求单独执行时用 `submit compile <角色> --isolated`。

- 交付前复查顺位、输入版本和每端编译及重载回执。后来加入、已取消、版本变化、跳过某端、结果不明或隔离的请求不能共用。普通编译可共享确认的编译失败。测试只在编译成功并通过进场前检查后交付编译结果，不等待后续 Play，也不共享脚本输出。单项判定另见[复用单项检查](#复用单项检查)。
- 用自己的票号查 `status`、`wait` 和 `errors`。`sharedCompile` 指向执行本次编译的原票，编译结果按各自票号返回。共享编译成功只证明同一版输入通过编译。

### 编译前合并排队的补丁

同一范围的普通编译会在刷新前尝试接纳紧随其后的连续 `patch`。中间只有同策略、同范围、已就绪的普通编译时，允许合并前后各自声明 `--independent` 且目标互不重叠的补丁。例如编译甲、补丁 A、编译乙、补丁 B、编译丙可共用一次刷新和编译。任何参与者仍须通过原有的检查。普通写票 `finish <id> compile` 归还后也走普通编译。独占编辑在 `finish <id> compile` 后仅接纳取得写权前就在排队的补丁，且要求本次写入只改了 Assets 内已有的普通源码。工具在有候选时核对目录、文件名、文件身份、大小和时间等元数据。发现插件、资源、导入配置、包或布局变化，无法确认改动范围，或没有观察到普通源码变化时，独占票自行编译。已登记保护清单的独占编辑会把补丁留在原队位，确保登记的版本能按原样编译。测试前置准备、迁移的两次编译、整轮测试自己的编译都不接纳补丁。

- 只处理相同 Editor 范围的连续票，允许上文所述的同批编译穿插。只在后台准备、已经让出 Editor 的测试不隔断合批。邀请、授权、实际领取时都检查顺位，已回队的早票和继承顺位的准备步骤仍可排在前面。遇到其他同端等待者、验证或不同范围的请求就停止收集。不会为凑批等新票。必须保持独立版本时用 `begin <角色> --exclusive --isolated`（可加 `--wait`），单独编译可用 `submit compile <角色> --isolated`。隔离会关闭提前纳入后续补丁和共用编译，磁盘上已有内容仍参加编译。
- 持票者确认稳定 Edit 和手动刷新。各补丁的原进程在检查期间应答。连续声明 `--independent` 且目标各自独占、彼此不重叠时，同组已应答者一次获准，分别复查原文、领取发布权和落盘。未应答者继续排队，其他独立成员可以先写完。普通补丁仍逐票核对。整组共用 250 毫秒的领取窗口，超时撤回未领取的许可。已领取的发布必须等明确结果，途中中断或等待超过 60 秒会停止这次编译，写票仍保护现场。窗口按工作进程实际获得调度时检查，磁盘、数据库或进程暂停时没有墙钟保证。
- 原文不匹配时只有该补丁 `stale`，其余合格补丁仍可继续。补丁 `succeeded` 只证明落盘。`wait <补丁 id>` 或 `status <补丁 id>` 中的 `compileTicket` 指向负责本次合并编译的票，编译票的 `patches` 列出已领取的补丁。用 `status <编译票 id>` 查看结果，无须另排相同编译。编译失败时保留已写源码，按合并版本查错。验证仍走自己的编译和同版检查，补丁失败后不能把独立验证结果当作该补丁通过。

## 两阶段迁移

独占和迁移默认遇忙即返回。希望排队时用 `begin both --migration --wait` 或 `begin --exclusive --wait`。到号的 `ready` 只保留 60 秒，原对话须在期内执行 `take <id>` 并确认已变为 `held` 后才能动笔。无人领取会自动取消，无需其他对话解锁。

**已排队的写票变更范围**

`plan replace <本人原票 id> patch both` 或 `plan replace <本人原票 id> begin both --exclusive --wait` 只读查看换票条件、作用端和监听记录。新开票可先用 `plan begin <范围> --exclusive --wait` 或 `plan patch <范围>`。记录可能过时，不能当作停止许可。普通补丁不能借用监听。若前票正在恢复同端监听，核对授权与场景后，可将未领取的本人写票一次换为带监听的双端写票。

```powershell
node $q --project $p plan replace $old patch both
$new = node $q --project $p replace $old begin both --exclusive --idle-listener $role $scene --wait | ConvertFrom-Json
node $q --project $p wait $new.id
# 只在 ready 时领取，核到 held 再动笔
node $q --project $p take $new.id
```

- 也可换成 `begin <范围> --migration --wait` 或通过标准输入将完整 JSON 数组交给 `replace <本人原票 id> patch <范围>`。换票立即返回新票，补丁到号自动执行。旧申请的正文、监听选项和权限都不沿用。换成手动写票后须重新核对全部待写内容，原有分段审批规则照常执行。
- 沿用现有取消和排队规则，支持本人 `queued`、`waiting` 或尚未领取的 `ready` 独占、迁移和普通补丁。若正处于 `checking`，先检查本票状态，等检查完成。新票重新按队尾排队，扩大范围不能越过另一端先到的申请。新工作进程先就绪，再在同一事务内复查原票、取消原票并登记新票。启动、复查或登记失败不会撤掉原票。若原票先被领取或派工，按原票继续。换票成功后即使新票失败也不会恢复旧票。
- 已开始领取确认、存在原生操作、前置准备子票、分段后续补丁、已关联其他工作或进入复核的票不换。等待期间用 `status` 核对原票与新票，不能把已取消的原票当作已写入。带监听写票照常核对两端身份、场景、空闲与手动刷新，完成后用 `finish <id> compile`。

分析和准备先在票外完成。需要先删除旧接口、用编译器定位调用者、再迁移时，先确认手动刷新，使用 `begin --migration`。涉及多端显式选 `begin both --migration`。只在拿到 held 后删除旧入口，立即执行 `checkpoint <id>`，有文件登记时加 [`--until-request`](#同文件分段与交接)。它在原票中编译每个目标并保留结果，预期的编译错误会返回非零，状态仍为 held。等待时可用 [errors 按端和轮次读取编译错误位置](#读取各轮编译错误位置)，在可导入目录外准备修改。检查点期间必须等本票重新回到 `held` 并核对 `output` 后才能落盘。迁完消费者再 `finish <id> compile`。最后一次编译失败仍保留票，修复后再次 finish。成功才归还。

两次编译间保护的是同一 checkout 的未完成版本，不能让其他刷新、测试或独占修改采用它。此时仍接受其他对话的独立源码写入，不占用其他项目或无关的 Editor。编译前才暂停新增写入并等已开批次归还。不要持票做长时间调研。迁移中断时先查原票、修复并核实版本，不能直接放行中间版本。

**已确认独立的排队补丁**可用 `submit patch <范围> --independent`，`run` 同样适用。先用 `files claim` 单独登记全部目标，并核实不依赖迁移中的中间版本、与其他写入互不冲突。普通补丁默认保留原顺序。

- 普通迁移已确认目标端全部处于稳定 Edit 和手动刷新，且处于可写的 `held` 阶段时，原补丁进程可直接写入。迁移进程必须支持等待补丁归还。普通迁移如借用了监听，须等监听停止并重新确认两端均已回到稳定 Edit、手动刷新有效。旧进程、独占、检查点、最终编译、监听切换与恢复、复核和分段接续不提供这个机会。每次重新开放写入都要重新核对原文。
- 仅可越过目标文件不同且也声明独立的补丁。同端较早的常规编译、测试和未声明独立的补丁仍保留顺序。授权时复核目标只登记给本人、没有分段或在写的同名文件、迁移轮次及原票均未改变。条件不足就继续排队。读取不占写权，已领写权的补丁必须完成并读回，途中失败时先处置 `review` 再编译。
- 原票和 `--after-patch` 关联不变。提前写入成功时，补丁回执的 `duringMigration` 指明迁移票。迁移的中间编译可能故意包含错误，不能替代补丁验收。关联测试仍在自己的顺位、按原保护清单编译和检查。

**独立文件修改排在迁移票后时**，先查 `notices`、`files check` 和 `status <自己的待写票>`。尚未排队就按普通 `begin` 写入。若自己已申请独占 `edit`，确认整张申请都只改互不冲突、仅通过导入生效的已有输入，才可用返回的 `sourceWindow.command` 主动换票。包含资源时在 `--verified` 后追加 `--files <全部目标路径...>`。任何文件核对失败都保留原申请。

```powershell
$batch = node $q --project $p source-only $pendingEdit $migration --verified | ConvertFrom-Json
if ($batch.kind -ne 'write' -or $batch.state -ne 'held') { throw '未取得普通写票' }
# 只改核实过的独立文件，完成后立即归还
node $q --project $p finish $batch.id
```

仅限本人尚未派发的 `queued` 或 `waiting` 独占编辑票。指定的普通迁移票必须仍在可写期内、已核对手动刷新、覆盖全部申请端。取消旧票和发放同范围普通写票一次完成，失败保留原申请。旧 ID 不能继续写入。遇到资源独占、检查点或最终编译、测试、复核、过期或工作进程失联时不换票。新票归还前迁移编译会等待，归还后由原迁移票统一编译。需要独立验收时再排测试。

独立 `compile` 票（包括本地构建准备）可查 `status <id>` 的 `compilers[].timing.sinceCompile`。若同端前次成功编译已经复核，之后到本票派发前存在本项目已核实的补丁回执，列出前次票号和最近八张补丁票的文件数、C# 数。按实际派发和完成时间核对，早排晚写也计入。不列路径、内容或写者。它只说明两次编译之间有写入，不能证明重编原因，缺项也不能证明输入相同。仍由本次官方 `up_to_date` 确认复用。

同票连续 `checkpoint` 或重新 `finish` 时，由各端当前的官方 `recompile` 判断是否需要编译。上轮成功或源码摘要相同不足以证明导入器、配置与当前加载状态仍有效。Unity 明确成功且返回 `up_to_date` 时，`compilers[].timing.incremental` 表示本轮无需重编，`previousVerified` 表示同端上轮的成功和稳定检查是否都已确认，缺历史证据时为 `null`。新轮次仍须核验原实例、稳定状态、输入和监听。前一轮失败、结果不明或状态未就绪不能替代本轮核验。

双端迁移派工前若仅一端忙，单独复查该端，恢复时重新核实两端。先前就绪的观察只用来减少探测，不能放行编译。沿用原 3 分钟复查窗口，成功的两端检查区间须重叠。`wait` 的 `to-launch` 对应 `admission.sinceAdmissionMs`，包含预检、等候内存和另一端结果的时间。另看 `cli` 和 `after-cli` 区分本端命令与退出后的确认时间。

### 双端最终编译期间提前修复失败端

双端迁移可在申请时用 `--repair-root <角色> Assets/<私有源码目录>` 声明只归该端、只经 Unity 导入生效的目录。每端至多一个。不得声明共用目录、另一端会读的目录或原始文件读者依赖的路径。队列不能从文件名判断外部读者。无法确认归属时不声明，仍按原流程等 `held`。可以和空闲监听借用、`--wait` 一起使用。已在 `begin` 声明任何一端时，整张票都按原范围执行，不得事后扩到其他目录或另一端。

```powershell
# 申请时增加私有目录，按原流程领取、迁移、检查点和最终编译
node $q --project $p begin both --migration --repair-root client Assets/Scripts --wait

# $edit.id 是已领取的迁移票。最终编译只发起一次
$ticket = node $q --project $p finish $edit.id compile --until-repair | ConvertFrom-Json
# 若此前已发起最终编译，改用下面一行等待原票
# $ticket = node $q --project $p wait $edit.id 60 --until-repair | ConvertFrom-Json
$offer = $ticket.repairs | Where-Object { $_.side -eq 'client' -and $_.state -eq 'open' }
if ($ticket.waitReason -eq 'repair' -and $offer.pass) {
    # 示例仅适用于两份文件都在本次 paths 中且 maxFiles 至少为 2 的情况
    $edits = @(
        @{path='Assets/Scripts/Example.cs'; find='Call(oldValue)'; replace='Call(newValue)'}
        @{path='Assets/Scripts/Consumer.cs'; find='model.OldName'; replace='model.NewName'}
    )
    # 已核对本端全部修复，原票提供 recompileCommand 时才可选自动复编
    if ($offer.recompileCommand) {
        ConvertTo-Json -InputObject $edits -Compress | node $q --project $p repair $edit.id $offer.pass --recompile
        if ($LASTEXITCODE -eq 0) { node $q --project $p wait $edit.id --until-repair }
    }
}
```

- `--until-repair` 在本票出现许可或可补声明的候选时提前结束等待，退出码为 3。已获许可时 `waitReason=repair`，需要补声明时 `waitReason=repair-root`。编译和另一端的重载核验继续进行。若用 `finish … compile --submit-verify`，可执行 `wait <验证票 id> 60 --until-repair`。本人验证票仍在排队且本人双端迁移正在最终编译时，`after.repairWait` 给出等待命令，`after.repairs` 列出原票的候选或许可。也可直接在迁移票上等待并查看 `repairs`。按 `declare` 或 `command` 给出的原迁移票 `after.id` 和本轮标识操作。验证票本身没有写入权限。也可用 `reviews watch --mine` 同时查看本人各票的 `tickets[].repairs`。不使用该选项仍按原流程等待，拿到提示也可以不修。
- 普通双端迁移没有预先声明任何私有目录时，失败端完成核验后，原持票人可在 `repairs` 查看 `state=needs-root` 的候选。先核对 `paths` 的文件登记、依赖和读者，确认所选目录只归该端、只经导入生效。用 `node $q --project $p repair-root <原票 id> <candidate> <角色> Assets/<私有源码目录>` 限定本轮目录。此命令只登记范围，不操作 Editor 或源码。只用返回的 `state=open`、新 `pass` 和过滤后的 `paths` 执行上例的 `repair`。候选本身不能写入。未确认私有归属或只有共用文件时等原票回到 `held`。候选和未用许可在双端核验收尾时关闭，不延迟归还。检查点、独占借用监听的编辑票、恢复中的迁移和未提供候选的旧进程不能补声明。
- 只有最终编译已明确报错、编译进程已退出、原实例通过稳定 Edit 检查、场景已保存且无原生切换时，原对话才可能看到 `open` 许可。每轮每端最多一批，从 `paths` 选择本轮编译器明确定位的已有私有 C# 文件，最多 `maxFiles` 个。`command` 给出原票与本轮 `pass` 的参数。升级前已发出的许可仍限一个文件。沿用 `patch` 的唯一原文和容量约束，拒绝多链接文件、链接目录及嵌套 Git 仓库。检查点、共用文件、其他对话的补丁和未列入许可的文件不能提前写入。
- `repair` 在原票内复核输入、原 PID、稳定 Edit、手动刷新及轮次标识 `pass`。命令只在失败端发布补丁，不排新票，也不调用另一端的 Editor。禁止绕过命令自行写入。若读入补丁或查询期间原票先结束复核，未领取发布权的请求失效。双端复核结束时若仍有已领取的文件替换及读回，原票会等它结束。写入中断或此时再等 60 秒仍未确认，原票保留 `review`，发布进程仍在时不得解除。
- 整批原文、文件哈希与元数据在首笔写入前一起核对。之后逐文件替换并读回，磁盘写入中断可能留下部分结果，必须在 `review` 逐项核对。`applied` 只代表本批文件已落盘。原票仍须核对新文件、元数据、同端其余输入、对端完整版本和两端稳定性。只用 `repair <id> <pass>` 时，原编译失败照常返回非零。等原票回到 `held` 后核对结果，再执行 `finish <id> compile` 重新编译双端。
- 要把修复接到下一次最终编译，在补丁命令末尾加 `--recompile`。只用当前 `open` 许可返回的 `recompileCommand`。旧进程不支持时会在改文件前拒绝此选项。收到 `recompileRequested=true` 后按 `wait` 给出的命令等原迁移票，勿再次提交 `finish`。若两端都失败，必须各自在本轮提交补丁并选择复编，否则回到 `held`。
- 双端复核完成后，原票保持 `finishing`，在同一事务中核对预排验证、关闭旧许可并切换轮次。`compilers[].previousTiming.recompileAfterRepair=true` 表示从上一轮接续。队列按原实例、已保存场景、修复内容与元数据、其余输入和手动刷新状态重新检查。仍按内存预算执行双端官方编译，未改端允许由 Unity 确认 `up_to_date`。一份授权只接续一次。再次编译失败需重新修复，结果不明或版本漂移时留在 `review`。借用的监听只在最终成功后恢复。
- 默认作废失败轮次的预排验证。若只修一端且要保留一张验证票的原顺位，先查 `status <验证票 id>`，在 `after.repairs` 查看 `keepVerifyCommand`。向命令 `repair <迁移票 id> <pass> --recompile --keep-verify <验证票 id>` 传入同一格式的补丁。只能选本对话、本轮最终编译下尚未开始准备的双端 `--follow-latest` 票，清单须保护双端源码，复编范围包含修复端。所有要修的私有文件须已按整文件保护，原文及 `.meta` 必须吻合。若修复文件使用了 `reviewLines` 或 `reviewChanges`，请按分段重新核对并另排验证。
- `keepVerifyRequested` 表示已申请保位。双端复核后，队列重新核对整个清单，只更新本次获准修复的哈希和该端版本。`after.repairRetry` 显示实际保位的端和文件数。按修复回执里的 `checkSections` 查看相关文件，提交前重新核对涉及的分段。取消、其他保护项漂移或两端都需修复时不保位。其他后继照常失效。保位只适用一次，仍须等双端复编和必要的监听恢复成功，到号后重新检查脚本、输入和准备条件。未保位时可按[最终编译期间预排验证](#最终编译期间预排验证)为新轮次提交验证。原失败位置仍可按 `errors <id> <角色> --pass <轮次>` 查询。

### 最终编译期间预排验证

独占编辑或迁移的最后一笔写入完成后，建议在本对话的票仍为 `held` 时执行 `finish <id> compile --submit-verify <编译角色> script Tools/Check.mjs <参数>`。这会在一次事务中关闭写入、请求最终编译并把验证排到队尾。启用[测试前置预检](#测试前置准备)时，默认的精确后继先检查是否已知必须重建。通过后才在同一事务登记编译与验证。回执中的 `id` 是验证票号，`after.id` 是编辑票号。分别用 `wait` 查最终编译与验收结果。提交后禁止自行写入。双端迁移可按[失败端修复](#双端最终编译期间提前修复失败端)查看原票上的私有目录声明和限定的 `repair` 许可。大批改动需要跟随后续独立写入时，按[保护清单示例](#指定待验证的改动跟随最新稳定输入)在这一步登记。

- 清单、参数或队列容量检查失败时，本次提交不会改变原票。若提示已请求编译但验证进程启动失败，或提交过程中断，先用 `status --recent` 核对两张票，避免重复提交。
- 双端编辑或迁移收尾可用 `finish <id> compile --submit-verify auto script Tools/Check.mjs <参数>` 自动选择编译端。可先用 `plan verify auto script Tools/Check.mjs <参数>` 离线确认脚本声明使用双端且允许复用空闲监听。`auto` 只用于这种联合提交，保留完整测试范围与原队列顺序。
  - 前票确实借用了监听时，记录该端最终编译和稳定复核通过后的程序集摘要。到号时只有前票恢复的同项目、同 PID、同场景、已保存、空闲且无会话的监听可以复用。复核原票版本和程序集后仅编译对端。进场前再核对监听、手动刷新和程序集。证据不足、换版或换实例时不启动测试。其他会话正在使用的 Play 保持原状。
  - 未借用监听或该端已回到 Edit 时重编双端。已绑定的监听端即使后来退出 Play，也保留精确版本要求。`after.listenerDependency` 给出 `side`、`mode`、`compileWhenPlaying` 和精确版本策略。`auto` 的 `assemblyProof` 在前票未完成时为 `null`。使用旧工具启动的前票可能没有证明，此时不会在 Play 中跳过必需的复核。
  - `auto --follow-latest` 仍从标准输入读取保护清单。借用监听时只允许已登记保护且确定重编的对端跟随新输入。双方保护项都要核对。默认精确绑定原监听。两票间还有借用同一监听的双端迁移或独占更新时，可用 [`--accept-listener latest`](#指定恢复监听的迁移票) 在提交时选定恢复依据。需要双端都能跟随时显式用 `both --follow-latest --require-all`，并等监听正常退出。
- 已单独执行 `finish <id> compile` 时，仍可在最终编译或恢复监听期间用 `submit verify <编译角色> script Tools/Check.mjs <参数>` 预排，或用 `run verify` 等待结果。两种入口都支持已登记为测试且允许 `verify` 的动作。普通并行写票、迁移检查点、未获写权前的监听恢复和纯导出均不能绑定验证。
- 如果前票会把某端恢复到监听 Play，后继又要求编译该端或需要它处于 Edit，默认拒绝提交。确定要等时用 `verify <编译角色> --wait-for-edit`，合并提交也在角色后加该选项。合并提交遇到冲突时整个事务回滚，原编辑票仍为 `held`。若该端已由前票编译到所需版本、脚本支持复用空闲监听，可以只要求重编另一端，例如 `verify client`。脚本仍按实际范围占用双端，监听端保持精确绑定，不能跟随更新。需要该端重编时仍须等它正常退出 Play。队列不会替你改编译范围或停止监听。
- 看后继回执的 `after.id`、`after.seq` 和 `after.editors` 核对前票与共同范围。只关联一张仍在收尾的本对话编辑票。`finish ... --submit-verify` 遇到前票已结束或范围无交集时拒绝提交。单独的 `submit verify` 或 `run verify` 未指定 `--follow-latest`、`--queue-exact` 且没有关联编辑票时走普通验证，没有 `after`。同一次最终编译或监听恢复期间，本人可继续提交不同的独立验证，使用原有队列容量。追加验证要明确写出编译角色，不再执行 `finish`。若需跟随新输入，每张分别用 `submit verify <编译角色> --follow-latest <前票 id> <测试> <参数>` 并从标准输入传入该张的保护清单。取消某张验证只影响该票。仍运行旧版本的前票最多接一张，升级不会接管它。
- 多项测试要核对同一次编译时，第一张可随 `finish` 提交，后续逐张执行 `submit verify <编译角色> --after <前票 id> <测试> <参数>`。使用第一张的 `after.id`，不用验证票自身的 `id`。`--after` 要求本人的指定前票仍在收尾且范围重叠。票号错误、前票已结束或预检期间结束，都不另排普通测试。每张都应使用独立的输出目录。动作、入口和参数都相同的活动验证会提示已有票号。只换编译范围或保护策略不重复派工。
- 每张后继保留自己的顺序、测试范围、入口摘要和结果。前票成功且恢复完成后才会同时绑定仍在队列中的各张票，回执 `after.bound=true`。前票编译或监听恢复失败、进入 `review` 时，这一轮的待验票全部失效，重试不会接回旧票。取消或执行失败的单张测试不取消其他票。涉及同端的 `review` 仍须先核验归还。
- `--after` 选明确编译角色，和 `--queue-exact`、`--follow-latest` 分开使用。比如第一张随 `finish` 选择 `auto`，第二张可用 `submit verify client --after <前票 id> script Tools/Check.mjs <不同参数>`，前提是脚本支持复用该空闲监听。各张仍需通过自己的编辑器准入、前置物、输入和官方编译检查，未变端由 Unity 回报 `up_to_date`。中间有写者时不会插队，换版的精确验证会被拦截。需要跟随新输入时用 `--follow-latest <前票 id>` 并单独提供保护清单。
- 最终编译前后按端核对输入，普通源码计入内容摘要。后继到号时核对共同端的编译版本和提交时的测试入口。其他端按本次测试的正常范围检查。精确版本的预排只复查测试前置条件。满足[测试前置准备](#测试前置准备)条件的 `--follow-latest` 票可在开测前让出 Editor，按原票自动准备一次。

### 指定待验证的改动，跟随最新稳定输入

默认预排使用 `after.mode=exact`。从绑定的编辑票到验证票之间，若仍有写票可能改动精确绑定端，队列在登记事务中拒绝申请并列出冲突票号。可等发布后独立验证，或用下述保护清单覆盖需要重编的端。明确接受失效风险时，精确预排用 `--queue-exact`，部分跟随用 `--follow-latest <前票 id> --allow-pending-writers`（合并提交省略前票 ID）。这些选项不放宽到号时的版本检查。若需要接纳指定迁移恢复的监听，改用下述 `--accept-listener` 并核对实际恢复依据。

只在允许与后续独立改动一起验收时使用 `--follow-latest`。趁编辑票仍为 `held`，列出须原样保留的输入和须保持删除的旧入口。以下示例在申请最终编译时通过标准输入登记清单，票号只传一次。

```powershell
$protected = @(
    @{side='client'; path='Assets/Scripts/Example.cs'}
    @{side='client'; path='Assets/Scripts/Removed.cs'; absent=$true}
)
$check = ConvertTo-Json -InputObject $protected -Compress |
    node $q --project $p finish $edit.id compile --submit-verify client --follow-latest script Tools/Check.mjs |
    ConvertFrom-Json
if ($LASTEXITCODE -or !$check.id -or $check.after.id -ne $edit.id) { throw '检查原票及验证票状态' }
$finish = node $q --project $p wait $edit.id | ConvertFrom-Json
if ($LASTEXITCODE -or $finish.state -ne 'succeeded') { throw "检查最终编译和恢复结果 $($finish.state)" }
node $q --project $p wait $check.id
```

- 清单由提交者划定。普通项按提交时的文件内容和对应 `.meta` 登记 SHA-256，也可传 `sha256` 校对预期内容。删除项用 `absent`。路径使用项目内的正斜杠相对路径，角色用实际登记名。双端各列自己的路径。普通项限定 Assets 下的普通源码、`.asmdef`、`.asmref` 和 `.rsp`，拒绝链接。最多 2048 项，单路径最多 512 个字符，单文件 8 MiB，合计 128 MiB。输入 JSON 和含内容、元数据摘要的登记记录各限 256 KiB，较长路径会先达到字节上限。迁出或删除的源码在每个受影响端都要保留 `absent` 项。相对路径和摘要留在本地队列，随票过期。
- 另有强关联资产、目录导入信息或旧路径时，可追加 `hashOnly=$true`。现存文件必须给出预期 `sha256`，如 `@{side='client'; path='Assets/Art/Palette.asset'; hashOnly=$true; sha256=(Get-FileHash -LiteralPath 'Assets/Art/Palette.asset' -Algorithm SHA256).Hash}`。应当缺失时用 `@{side='client'; path='Assets/OldFolder.meta'; hashOnly=$true; absent=$true}`。支持 `.asset`、`.mat`、`.shader`、`.hlsl`、`.cginc`、`.compute`、`.shadergraph`、`.shadersubgraph`、`.shadervariants` 和单个 `.meta`。每项只核对这一个文件，要保护资产对应的 `.meta` 就另列一项。目录只列其 `.meta`。常规着色器源码仍建议用普通项自动保护两者。
- 删除源码时，`@{side='client'; path='Assets/Old.cs'; absent=$true}` 会同时记录当时 `Old.cs.meta` 的状态。要明确要求该元数据提交时也已删除，另加 `@{side='client'; path='Assets/Old.cs.meta'; hashOnly=$true; absent=$true}`。单列仍存在的元数据时使用 `hashOnly=$true` 和预期 `sha256`。
- `hashOnly` 项不能做行分析，也不能授权跟随其他端或代替源码项。至少要有一个本次明确重编端的普通项。补充项与源码共用清单上限和各阶段复查，变更、缺失、复现或无法核实都会阻止验收。
- 已开始最终编译且尚未结束时，另行提交的写法为 `submit verify client --follow-latest $edit.id script Tools/Check.mjs`，同样从标准输入读清单。不能给已提交的精确验证改策略，也不能在编辑票结束后补登记。事后的磁盘内容无法证明前票编译时每个文件及其元数据的状态。
- 登记时版本须符合前票成功编译的版本。保留原排队位置，到号后只允许普通项覆盖且本次明确重编的共同端采用更新输入。只复用监听或没有登记保护项的共同端仍须精确匹配。
- 到号、编译后开测前、提前归还端及最终恢复时复查仍持有的端。同一次扫描可同时计算整票和单端摘要。对照前票编译的摘要只含项目输入，提前归还后保留端的测试摘要还含入口脚本。复用监听时从本轮双端程序集读取中单独核对监听端。各阶段和每次进入 Play 前都重新核对，不沿用上一阶段的读数。已登记文件或元数据冲突、旧入口重现、测试入口变化、复查时前置产物仍然过期都会阻止测试或使结果失效。清单外的依赖可能改变行为，仍需完整编译和实际测试。结果适用于本票采用的版本。
- 计划、提交和本人状态回执先看 `followLatest.summary`。`latestEditors` 允许跟随新输入，`exactEditors` 必须精确匹配 `exactFromSeq` 的整端版本。`exactWriters` 列出排在验证之前、可能改变精确端输入的写票。即使保护清单逐项都匹配，整端换版也可能让整张验证失效。用 `after.protectedFiles` 核对登记项数，`after.adoptedEditors` 核对到号时实际跟随新输入的重编端，`after.listenerDependency` 核对监听来源。
- 到号时保护项相符、整端版本却不符，原申请人的 `inputChanges.stage=admission` 会列出摘要差异类别和 `scope`。其中 `side` 是被拦下的端，`reference` 和 `seq` 指明绑定的原编译或选定迁移，`compile` 和 `latest` 分别是本次编译和允许跟随的范围。`decision` 说明精确绑定的原因，`protectedFiles` 只计该端，`manifestMatched` 表示整份保护清单已经比对相符。此处只持有整端摘要，`count=null`，无法定位清单之外的文件。`candidateAtSubmit` 仅指提交时未选的候选票，不能据此认定它改了文件。实际保护项冲突优先列入 `protectedChanges`。
- 若测试用双端但只要求重编客户端，即便清单包含双端，服务端也不会自动跟随换版。若要求所有测试端都能跟随，使用 `finish $edit.id compile --submit-verify both --follow-latest --require-all script Tools/Check.mjs` 或 `submit verify both --follow-latest $edit.id --require-all script Tools/Check.mjs`，照常传入清单。任一端超出前票范围、未要求重编或缺少普通保护项，提交即拒绝。联合提交失败时原持票仍可编辑。该选项不扩大范围、不停止监听。需要保留已在 Play 的监听时，精确绑定原票或下节选定的一张恢复票。

### 指定恢复监听的迁移票

原票借用了监听，双端联测只重编对端时，可以改用两票之间一张双端票恢复的监听。支持普通迁移和带 `--idle-listener` 的双端独占更新。测试须允许复用空闲监听。初次提交即须用 `--follow-latest` 登记双端保护清单，每端至少一项普通源码保护。单独的 `hashOnly` 项不能代替它。

例如服务端借出了监听，客户端重编，两端共同验收。把路径和测试参数换成本轮实际值。先用本人持有的编辑票预览默认策略。计划不占位、不读标准输入，`preview=true` 时按每端都有普通保护项估算最大跟随范围。提交会重新检查实际清单和排在前面的写票。

```powershell
$testArgs = @('script', 'Tools/Check.mjs')
$plan = node $q --project $p plan verify client --follow-latest $edit.id @testArgs | ConvertFrom-Json
$plan.followLatest
```

默认只有客户端能跟随，服务端精确绑定原编辑票。若接受前方最后一张符合条件的双端写票恢复的监听，提交时显式选 `--accept-listener latest`。只允许特定票时把 `latest` 换成该票的序号。联合提交也可选 `auto` 决定编译端。

```powershell
$protected = @(
    @{side='client'; path='Assets/Scripts/ClientExample.cs'}
    @{side='server'; path='Assets/Scripts/ServerExample.cs'}
)
$check = ConvertTo-Json -InputObject $protected -Compress |
    node $q --project $p finish $edit.id compile --submit-verify client --follow-latest --accept-listener latest @testArgs |
    ConvertFrom-Json
if ($LASTEXITCODE -or !$check.id -or $check.after.id -ne $edit.id) { throw '检查编辑票与验收票状态' }
$check.followLatest
```

- `latest` 在登记验收票的同一事务里，取原票与验收票之间最后一张可能写入监听端的票。其计划必须是同一项目组、同一端和同一场景的双端借用。没有中间写者时保留原精确版本。最后一张没有匹配计划时立即拒绝，不跳过它选择更早的版本。联合提交失败时原写票保持可写。提交后再到的票不参与选择。
- 看 `followLatest.listenerRequest` 区分请求和结果。`value` 记录 `latest`、指定序号或默认的 `original`，`via` 说明来自 `plan`、`finish`、追加的 `verify` 或排队中执行的 `accept-listener`。旧票未记录选择方式时显示 `unrecorded`，仍可核对实际绑定。计划只预览，提交与排队中改选以这张验证票登记的写者为准。
- `resolution=no-intervening-writer` 表示中间没有可写该端的票。比如原迁移和后继验证之间只有采样票，显式选择 `latest` 仍精确匹配原迁移。`selected-migration` 表示选定另一张迁移票，`original-finish` 表示仍用原票，`missing-selection` 表示缺少应有的选择记录。核对 `followLatest.exactFromSeq` 和 `after.listenerDependency`。请求本身不能代替恢复证明。
- `after.writersAtSubmit` 中的 `plannedListener`、`exclusiveListener` 及 `after.listenerDependency.latestCandidateAtSubmit` 仅说明提交时的候选。即使成功选定后票，`latestEditors` 仍只列实际重编端，监听端始终在 `exactEditors` 中。

- 联合提交时可用 `finish <编辑票 id> compile --submit-verify client --follow-latest --accept-listener <迁移序号> script Tools/Check.mjs`。也可选 `auto`。最终编译期间追加测试用 `submit verify client --follow-latest <编辑票 id> --accept-listener <迁移序号> script Tools/Check.mjs`。仍从标准输入传清单。
- 申请借用监听时，若两端本来就在 Edit，原票没有实际借停监听。此时联合或追加提交可保留 `--accept-listener latest`，仍须提供两端普通源码保护。查看 `plan verify`、提交回执或 `status` 中的 `followLatest.listenerRequest.resolution`，`no-borrowed-listener` 表示没有选用任何监听。显式 `client` 只跟随客户端，服务端输入仍精确绑定原票，`exactWriters` 提示可能使其失效的在前写票。联合提交选 `auto` 时按原规则编译两端。若要指定某张恢复票，必须有实际借用和对应的恢复证明。已有借用而最后写票缺少匹配计划时仍拒绝，不向前寻找其他票。
- 已排队且未改选时，看本人回执的 `followLatest.listenerCandidateSeq`。这是提交时看到的候选。`followLatest.selectListener` 给出可用的命令参数，形如 `accept-listener <验收票 id> <候选序号>`。确认接受该版本后，原申请人可在准备和准入前执行一次，保留验收票、顺位、脚本和原保护清单。也可填 `latest`，只在最初登记的写者中选择。候选已取消、结束却缺少恢复证明或验收已开始准备时，不再提示执行。已失效的验收票不能追认。
- 离线准备会让出 Editor。后排写票可能在这时换掉监听版本。提交时无中间监听端写者的 `original` 和 `latest` 都保留原精确要求。若有双端迁移在让位期间开始，且正是它恢复了当前监听，队列沿用双端编译证明和限时输入复核。只有两端普通源码保护齐全、清单完全匹配、新监听输入与程序集均核实的未开测原票才可申请改选。已指定某张票、发生保护冲突或无法核实来源时不改选。
- 在 `status <id>` 或 `wait <id>` 中查看本人的 `inputReview.listener`，核对原票、候选序号、PID、场景、输入和程序集。此时 `files` 为空，未申请更新任何保护文件。明确接受这张迁移的监听后，在期限内执行 `inputReview.confirm` 给出的 `review-inputs <id> <摘要> --verified`，再 `wait <id>`。等待期间不占 Editor，最多五分钟且与其他输入复核共用一次机会。确认后 `listenerRequest.via` 为 `preparation-review`，仍按原顺位重查入口、保护清单、产物、当前空闲监听和版本，再编译对端。若证明丢失或再次换版，停止派工。拒绝时可取消本人未开测的票。
- `after.listenerDependency.migrationSeq` 和 `migrationState` 指明唯一依据，`assemblyProof` 在指定票结束后显示是否有匹配的证明。指定票必须完成双端最终编译和稳定复核，并在同项目、同 PID、同场景恢复原空闲监听。独占更新仍封住两端普通写入，选择它不授予写入或停止监听的权限。仅在有相应候选验收票时采集额外的程序集摘要。旧工具缺少证明时不能补认。
- 仅在已选 `latest` 的候选后来取消时，从登记时的监听端写者末尾，逐票核实是否在执行前取消。须有同组同场景的借用计划，未启动、未获写权，也没有借用监听、编译或原生作业记录。仅跳过连续满足条件的票，遇到第一张其他监听端写票就停。该票必须有匹配的双端最终编译和恢复证明。若已无中间写者，要求原票也有完整证明。不能越过未核实的写者向前找。成功时 `followLatest.listenerRequest.resolution` 为 `restored-before-cancellation`，`followLatest.cancelledBeforeStart` 列出跳过的序号，`exactFromSeq` 标明实际依据。验收票和顺位不变。
- 到号后核对登记保护项、监听端的输入和 DLL、当前监听来源及空闲状态。对端按原保护清单重编，开测前再复核。忙碌时等待，不停止监听。明确指定序号的迁移取消、恢复失败、证明缺失、监听退出或换版时不启动测试。需要双端重新编译时仍按上文使用 `--require-all`。

### 一次查看保护清单中的全部差异

新提交的跟随验证如果发现保护项冲突，原持票人在 `wait <id>` 或 `status <id>` 的 `protectedChanges` 中查看结果。短原因只列首项和其余数量。普通列表和其他对话的状态查询不展开整份清单。回执按发现时的状态保存，随验证票历史清除。旧票缺少当时的完整读数，不用当前磁盘内容补推。

```powershell
$result = node $q --project $p status $check.id | ConvertFrom-Json
foreach ($report in $result.protectedChanges) {
    $report.stage
    $report.files | Format-Table side,path,change
    foreach ($file in $report.files) {
        if ($file.lines) {
            $file.path
            $file.lines.mode
            $file.lines.ranges | Format-Table oldStart,oldCount,newStart,newCount
        }
    }
    $report.compilerTickets | Format-Table seq,kind,relation,sides,patches
}
```

- `stage` 标明准入 `admission`、编译后开测前 `before-test`、提前归还 `release` 或收尾 `restore`。每次按当前仍持有的端完整核对保护清单。原文件和 `.meta` 分列。新增、删除、内容变化分别记作 `added`、`removed`、`modified`。读取失败、超限或链接不安全记作 `unverified`，同样拒绝通过。一次检查可能发现多处变化。早先已发现的冲突不会因后来恢复原文而消失。
- 同一文件有多人改动时，可在该文件的清单项上加 `reviewLines=$true`，例如 `@{side='client'; path='Assets/Scripts/Example.cs'; reviewLines=$true}`。仅适用于登记时存在的 UTF-8 源文件。按字节计算逐行 SHA-256，含 BOM 和 LF 或 CRLF，末行无换行也保留差别。不保存源码。逐行摘要计入原有的 256 KiB 登记上限，建议只选需要合并复核的文件。超限时减少启用行号的项，保留原有的整文件保护清单。
- `files[].lines.ranges` 用从 1 开始的 `oldStart`、`newStart` 和对应的行数 `oldCount`、`newCount` 表示登记版与发现冲突时的区间。某侧行数为零表示该行之前的插入点，也可能位于末尾后一行。`lines.mode=ranges` 按最长公共子序列对齐，重复行可能有多种对齐方式。整次核对最多使用 4194304 个对齐单元，超出时 `enclosing` 只给出包含所有变动的外层区间，中间可能有未改动的行。读取失败、文本格式不支持或新行摘要超限时显示 `unavailable`。未登记逐行摘要或只有元数据变动时没有行号。
- 默认整文件保护。`reviewLines` 只帮助定位，单独启用时同一保护文件变化仍为 `stale`。旧票不会自动重试。
- **已批准的 C# 等行替换、锚点增删和混合分段可原票复核。** 在提交 `--follow-latest` 验证前，用 `files accept` 确认独立分段。保护清单仍列原文件，双端共用的文件要两端分别批准、分别列出。普通清单项无需保存逐行摘要。分段申请人在前方的编辑或迁移票内写完，运行 `files review`，保留登记和申请到复核结束。沿用等行替换的前后摘要校验。锚点写入前须已获批，写后按累计行数变化核对原 Git 行、增删数、两侧上下文及全部未选内容。只保存位置与摘要，验证票原持有人需要再次确认才能采用。
- 只有批准者、登记身份、源文件、元数据和整份替换前后版本都匹配，才在 `inputReview.files[].section` 给出申请 `id`、获批工作区行号 `selection` 和前票 `writerSeq`。等行替换的行号表示获批范围。锚点分段同时提供写前的 `selection`、写后的 `appliedSelection` 和 `ranges`，对应相同的前后文件摘要。若批准后原登记者修改了其他行，分段申请人可在动笔前用 `files recheck` 重新定位，保留原申请。复核晚于验证提交时，仍须证明原批准早于提交、Git 目标行或锚点和登记身份未变、重核后的写前全文恰好等于验证清单。此时 `originalSelection` 标明首次批准的位置，`selection` 是重核后的写前位置。关闭后补提的申请不能借用原批准。复核已证明范围之外的内容不变，仍需检查相关调用者。已撤回或过期、补登记的既有变更、未复核、旧版缺凭证、不能唯一关联到前方成功写票等情形均不适用。
- 排队中可用 `inspect-inputs <本人验证票 id>` 只读核对当前差异。用 `files` 对照路径和可验证的改动范围，`sections` 只列与本人登记有关的分段状态。整份清单符合文件复核条件时显示 `review-candidate`。预览不占用 Editor，不确认改动，也不延长期限。前票尚未完成时结果可能变化，轮到本票仍须重新核实前置编译、已指定监听及现有输入。只能在 `inputReview.confirm` 出现后由原持票人确认。
- 若监听端也变了，只有已经用 `--accept-listener` 或 `accept-listener` 指定监听依据且 `section.listenerSeq` 正是那张双端写票时可一起复核。监听仍固定在该票已核实的输入、程序集、原实例和场景，另一端照常编译。没有指定依据的精确端继续拦截。
- 若希望在首次派工前核对同文件的并行改动，在 `--follow-latest` 清单中逐项写 `@{side='client'; path='Assets/Scripts/Example.cs'; reviewChanges=$true}`。仅限本轮重编端现存的 C# 文件，自动记录行摘要，计入原清单的 256 KiB 上限。其余没有分段凭证的文件、增删文件、已有导入信息、固定同版的用例重试和已经派工的验证仍按原规则拦截。范围无法逐段对齐、超过 32 个变动文件或差异回执超过 32 KiB 时不提供原票确认。
- **新脚本首次导入。** `--follow-latest` 提交时若现存的受保护 C# 文件还没有 `.meta`，看本人回执的 `missingMetadata` 数量和前八个路径。仅当整份清单的变化都是本轮重编端这些脚本新增的两行 `.meta`，且内容只有 `fileFormatVersion: 2` 和非零的 32 位小写十六进制 GUID 时，才可在派工前按下方流程复核。文件格式不能证明来源。对照首次导入、文件归属和 Git 差异，核清 `inputReview.files[]` 的 `guid`、`sourceSha256` 及 `.meta` 完整摘要 `to`。无法确认是预期的首次导入时不要接受。已有元数据变化、额外导入设置、显式要求缺失的路径、精确端变化或同时修改源码都不能通过这条路径。
- 仅当所有差异都符合条件时，票进入 `waiting` 并让出 Editor。原申请人用 `status <id>` 或 `wait <id>` 查 `inputReview`。等待返回 `waitReason=input-review` 和退出码 3。逐项对照 `files` 中的 SHA-256、行区间、获批分段或首次导入的 GUID，再核对 Git 差异与调用方，确认本次验证能接受所有新内容后，在 `deadline` 之前执行 `confirm` 给出的 `review-inputs <id> <摘要> --verified`，随后用 `wait <id>` 继续。若不同意，取消本人未派工的票。不要仅凭行号互不相交确认。
- 复核最多一次、最多 5 分钟，原排队期限更早时以原期限为准。确认会重读完整保护清单。仅在内容仍与复核摘要相符时更新本票对应的文件摘要，保留原序号、作用端和前置编译记录。重新准入时复查入口、监听、产品和版本，不打断已经开跑的工作。再次换版或超时仍会失效。已结束的票无法用此命令复活。
- `compilerTickets` 列出受影响端的实际编译记录。`finish` 是本票绑定的最终编译，`prior-writer` 是提交时前方写票的编译，`verification` 是本验证票自己的编译，`same-editor` 是提交至发现冲突期间同端的其他编译。只列当时队列仍有记录的编译。各端 `phase` 是编译判定，整轮测试结论另查对应票。合批时 `patches` 列出编译票接纳的补丁票序号。
- 按 `side` 对照差异和编译范围。编译记录无法证明文件作者。结合 `after.writersAtSubmit`、[文件登记](#跨票文件归属)与 Git 差异确认归属，再按合并后的版本重验。

### 双端迁移时临时归还空闲监听

仅当项目登记了 `inspectHost`，且用户已授权临时停止确认空闲的监听时，按操作类型选择以下入口。两种方式都自动排队并要求领取，允许在末尾加 `--wait`。在申请前选好监听角色和已保存场景。不要分票停止、编辑和恢复。

- 接口迁移用 `begin both --migration --idle-listener <角色> <已保存场景路径>`。
- 双端独占资源更新用 `begin both --exclusive --idle-listener <角色> <已保存场景路径>`。例如 `node $q begin both --exclusive --idle-listener server Assets/Scenes/server.unity`。这张票复用迁移的恢复流程，显示 `kind=migration`、`exclusiveListener=true`。持有期间两端都不允许普通写票并入。未指定监听的普通独占票仍会等待 Play 结束。

1. 等待和 `ready` 期间保留原监听。60 秒内用 `take <id>` 领取。借用已确认空闲的监听时，若原票的双端预约仍完整，领取后先只读手动刷新计数，随后复查两端原进程、已保存场景、对端 Edit 状态和本端空闲证明。仅在预约仍完整、其余状态一致且仅进程发现暂时未响应时，按剩余准入时间和一次状态查询预算中的较小者重新读取整对，耗时见 `pairRecheckMs`。第二次仍不确定、场景变更、监听占用或状态命令失败均不放行。停止前最后单独确认监听就绪、没有世界、没有会话。相邻的两张交互式编辑票仍需分别恢复和领取。排队不能替代接手确认，也不能为前票出具恢复凭据。若原本都在 Edit 则不切换 Play。只有返回 `held` 才能写入。
   - 用 `status <id>` 查看 `listenerTiming`。从队列接受领取到首次取得写权记为 `takeToHeldMs`，等待确认时显示 `sinceTakeMs`。不包括排队时间和领取命令返回后的轮询延迟。旧票没有该记录。
   - `acquire` 依次列出读取手动刷新计数 `refreshBeforeMs`、双端复核 `pairBeforeMs`、最后的空闲复核 `verifyIdleMs`、停止请求至原生终态 `stopMs`、退出后复核 `verifyEditMs`、刷新计数 `refreshAfterMs` 和双端复核 `pairAfterMs`。停止已确认后若只有 CLI 暂时找不到进程，且原票仍独占两端，重新读取刷新计数并限一次查询预算复查整对，耗时见 `pairAfterRecheckMs`。不重发停止请求。总耗时还包括工作进程收到领取通知和队列检查。恢复时另看 `restore` 的启动前复核 `beforePlayMs`、原生请求 `playMs` 与最终空闲复核 `verifyIdleMs`。各段是本机调用的经过时间，含相应的重试，不等同于引擎的一条序列化采样。缺失项没有测量值，耗时不能证明已获写权或已恢复。
2. 接口迁移按上节执行 `checkpoint`，普通独占更新直接收尾。实际借用了监听的普通独占票在最终编译取样前，若未绑定后续验证，可按[补丁合并规则](#编译前合并排队的补丁)接纳紧邻的同范围 `--independent` 补丁。各自的工作进程复核独占登记和原文后写入，共用这一次停服、编译和恢复。发布中断或结果不明时保留现场供复核。要求独立版本时在 `--exclusive --idle-listener` 命令加 `--isolated`。两种票都必须用 `finish <id> compile`。最终编译失败时在原票修复重试。成功后队列只恢复本票停止的监听，确认原实例、原场景和空闲就绪后才交还。禁止另一张票提前恢复。
3. 若停止后、授予写入前发现对端进入 Play，先恢复原监听再拒绝迁移。人工操作和队列外程序仍可能在两次检查之间改变 Editor，尤其开始写入后不要手动进场。中断、实例变化或原生操作结果不明时保留 `review`，查 `listener.stage`、`nativePending` 和原始原生回执，禁止重发不明操作。私有轮询参数只保存在本地队列库的 `listener_receipts`，随票过期，禁止上传。

### 监听启动失败后在原迁移票修复

等待本人多张票可用 `reviews watch --mine`。恢复监听时，项目若明确报告启动失败、无世界且无会话，原票进入 `review`。持票人的 `review.listenerFailure` 会指出失败端和原票查询命令。仅等后继测试时，`wait`、`status <id>` 和 `reviews watch <id>` 也会在 `after.listenerFailure` 提示同一次尚未处理的复核。该测试仍为 `stale`，修复后要重新提交。只读提醒不会启动恢复、发送消息或唤醒离线对话。

保留现场，先按 `inspect` 查原票，再核实主机失败原因和下列条件。原工作进程退出、原生回执齐全且本机记录满足恢复前提后，`afterVerification` 才会列出 `recover-listener <id> --verified`。执行时仍会重新核实现场。旧票若未记录对端 PID 和场景，必须附上用户或原持票人已核实的**原对端** PID 和项目相对场景。不能根据当前进程猜测。对端指监听之外的 Editor。

```powershell
# 在已登记项目用原票的 GUID。旧票提供对端原 PID 和原场景
node Tools/Verification/EditorQueue.mjs recover-listener $id --peer $originalClientPid Assets/Scenes/main.unity --verified
# 确认同一 id 返回 held，listener.stage 为 stopped 后才修复源码
node Tools/Verification/EditorQueue.mjs finish $id compile
```

- 仅用于已获准临时停止空闲监听的场合。`--verified` 表示原持票人已确认仍是本次恢复的同一场 Play，期间没有外部接管。其他对话、普通外部 Play、仍在派工、终态不明或仅仅启动慢均不能使用。不要先 `resolve` 或另排停止票。
- 工具核对旧进程退出、双端编译通过、无在途原生操作，并只读回查原始 Play 作业成功、实际切换且终态已确认。双方项目、原 PID、已保存场景和手动刷新必须匹配。对端须空闲 Edit，监听端须稳定 Play。项目必须显式注册 `inspectFailedHost(connection,side)`，只在当前项目明确启动失败、未就绪、无世界、零会话时返回 true。只返回未就绪不够。项目的 `inspectHost(connection,side,reportFailure)` 可在同一次状态查询已查明上述故障时调用可选的 `reportFailure?.()` 并返回 false。原票正常恢复监听时，一旦核实是原实例、原场景、稳定 Play 和该故障，直接转入 `review` 并提示恢复命令，无须等满 180 秒。普通启动中仍按原窗口等待。提前报告既不停止 Play，也不替代恢复时独立重读。
- 复核通过才停止本次失败监听，确认双端稳定 Edit、场景与手动刷新无误后回到原票 `held`。原票继续占用两端，按正常迁移流程修复并 `finish <id> compile`，两端重编成功且原监听恢复空闲后才放行。上次失效的后继验证需另行提交。任一核验失败保留 `review`，原生切换结果未知时不得重发。原票私有回执按每次尝试分别保留。

入场检查遇到 Unity CLI 暂不可达或 Editor 正在重载时，原票进入 `waiting`，让出所有申请端。工作进程等 5 秒再按原序号进入 `queued`，恢复与普通票相同的顺位。已经拿到 Editor 的票继续执行。原票到号后重新检查所有申请端和版本，仍不可用就再次让行。5 秒是重试间隔，实际开测时间还取决于占用和就绪情况。空闲监听、未归还的写票和离线准备各自沿用原有规则。

同端多票遇到稳定的队外 Play 时，旧流程分别睡眠和探测，醒得早的后票可能先取到 Editor。沿用原有 5 秒重试间隔，只共用尚在等待的原票对该端的阻塞观察。到期时给较早且可准入的票一个轮询周期优先唤醒。睡眠中的票不长期占位。醒来后若已有长任务运行，按原序号等它交还，双端申请只在遇到 Play 的那一端恢复顺位。未涉及的端、探针、监听交接不继承此观察。每次放行仍须实际核查所需各端、版本和手动刷新。重复探测不减少、旧票阻塞独立端、借用旧状态放行或影响已持票者均视为失败。

已核实的空闲监听也会挡住要求该端处于 Edit 的编译、普通补丁和带该端编译的测试。只在监听稳定、场景已保存、未暂停、没有在途工作或会话时，这几类票可在同一重试间隔共用受阻结果。允许复用监听的任务、借还监听、探针、打开项目和 Player 构建仍各自检查。不会代停 Play、替申请者缩小编译范围或让后票沿用旧检查进场。

`status <id>` 的 `admissionCheck` 保留最近六次受阻观察，含时间、原始探测耗时、原因、来源票号和重试时间。共用观察沿用首次时间，不推迟到期。列表只显示最近一次。上次观察不代表当前 Editor 状态，有其他持票人时先看 `blockedBySeq`。

`status` 的 `blockingSource` 为 `ticket` 时看 `blockedBySeq`、`blockedByKind` 和 `blockingState`。让行时已有其他票占用，`status` 和 `wait` 的 `reason` 显示当前阻塞票，`lastCheckReason` 单列上次检查结果。恢复排队或重新检查时清除旧原因。`idle-listener` 表示检测到了空闲监听，提示里的票号只表示最近在同一进程和场景确认过监听的启动或恢复票。`outside-queue-play` 表示检查时未发现其他票占用，但观察到了 Play，不能判定由用户还是队列外脚本发起。任何历史记录都不能代替实时检查。已登记的单独停监听动作执行时也会占用双端复查，单独启动监听仍只需监听端。

## 测试与恢复

- `submit script Tools/Check.mjs <参数>` 或 .ps1，`run` 同步等待。`verify <角色>` 只指定编译端，票占用脚本所需端与编译端的并集。测试从刷新、编译、重载、进场到退出恢复归同一票。先封住新写入，等已有批次交回，使用当时全项目的输入。`loaded` 记录已启用手动刷新的 Editor 导入及编译计数和程序集摘要，不能凭此直写。
- 在 `createEditorQueue` 的 `actions.script.caseScopes` 中，用相对于 Tools 的规范路径（以 `/` 分隔）登记脚本。函数接收不含文件名的只读参数数组，只有核实入口、原生调用与清理都只用一端后，才为精确匹配的参数返回该角色。其他参数返回 `undefined`，沿用脚本默认范围。未登记的双端项目脚本默认占两端。直接调用脚本、入队和嵌套验票共用相同判定。共享 JS 客户端在派发测试命令前拒绝访问票外的项目。
- 用 `plan [verify <角色>] script Tools/Check.mjs <参数>` 或 `plan verify <角色> <已登记测试> <参数>` 离线查看 `editors`、`compile` 和 `listenerCandidates`。它不创建票或查询 Editor。省略 `verify` 时由执行时的空闲状态决定实际编译端。候选只表示编译范围允许复用，实际角色还须由项目实时确认，可以复用时保留原监听。明确指定编译的角色必须回到 Edit Mode，队列不会自动缩小编译范围或停掉外部 Play。
- 独立双端测试需要自行启动监听时，用 `verify <必编角色> [--fresh] --include-idle-peer script Tools/Check.mjs <参数>`。脚本须允许复用空闲监听。计划中 `compileIfEditing` 标出另一端。每次准入都按实况选择，该端在稳定且已保存的 Edit 时加入同一轮编译，已确认在空闲监听时保留原监听。这样可防止另一端在退出 Play 时才导入待编译源码，导致整张票的判定失效。

### 同一张票提前归还一端

已登记的 Node 脚本可让 `caseScopes` 的精确参数匹配返回 `{scope:'both',release:'server',watch:{client:'[ForcedWait]'}}`。角色与诊断标记由项目选择。`release` 仅表示允许脚本主动申请，省略时脚本执行期间保持初始范围。单端案例直接声明自己的 `scope`。显式编译范围仍计入初始占用。用 `plan` 查看 `editors`、`releasable` 和 `watch`。

需要额外退出并重进 Play 才能归还时，可同时登记 `releaseOnDemand:true`。原脚本在安全的用例边界用 `editorQueue.releaseRequested('server')` 检查是否有能单独使用该端的排队请求。原有监听恢复后仍在 Play 时，等待 Edit 的编译不会触发归还。查询只反映当时的需求，仍须按下列步骤归还。精确重试不启用按需归还。

脚本和队列绑定应从同一份无副作用的场景清单读取有效名称、使用端和末段归还条件。离线检查覆盖每个场景单独运行、各自接单端末段、末段在前、重复或未知参数。未识别组合保持完整占用，不授予提前归还能力。

1. 只允许原票的直接脚本在最后一次使用该端后调用。收齐所有子进程、调用和原生任务，退出本票启动的 Play，恢复原场景及监听状态。原先就在监听的实例必须仍在监听，且确认无世界、无会话。禁止为归还而停止其他对话的监听。
2. 从项目队列适配器导入 `releaseEditor`，在进入单端尾段前调用 `await releaseEditor('server')`。切换期间不要派工。两端须已启用手动刷新且处于原实例、原场景、已保存、稳定状态。队列复核双端输入、程序集及导入和编译计数。拒绝时仍持有两端，按原范围清理，不能假定已释放。
3. 成功后仅保留返回值 `editors` 指明的端，`released` 指明已归还的端。后续查询、异常处理和 finally 均不得再访问已归还端。尾段继续校验首场之前的原始版本。另一端之后的改动不使已封存的结果失效。票状态保留 `releasedEditor` 和 `releasedAt`，本票不能重新取得已归还端。

### 脚本退出后的分端复核

双端 `script`、`census` 测试未登记脚本内归还时，队列在原脚本确定退出后独立复核两端。一端已回到原 PID、原场景且已保存的稳定 Edit，另一端仍在恢复时，原执行者复查手动刷新、导入与编译计数、输入、程序集、原生调用及清理状态。证明齐全后封存该端证据并归还其轮次，`releasedEditor` 和 `releasedAt` 记录归还，恢复明细标记 `released`。此后该端可单独接票，双端请求仍需等另一端。

不会自动归还仍在 Play 的监听，也不能借超时、脚本报错或缺失证明解除占用。其余端沿用入场时的版本和身份，恢复超时只保留尚未归还的范围供原持票人复核。归还不改变原脚本的失败结果，也不授权其他对话代办复核。

### 测试交接与跨票启动异常

排队期间监听可能已经变化。以实际派工前队列最后核验的各端状态为恢复基准，先等准备、编译和重载结束。Node 脚本从项目适配器导入 `editorQueue`，按实际登记的角色名读取。

```js
const initial = editorQueue.initialEditors()
const prior = editorQueue.startupNotices()
```

- `initial` 按所占角色给出 `pid`、`scene`、`stable`、`playing`、`paused`、`dirty` 和 `idleHost`。PowerShell 可从 `$env:UNITY_QUEUE_TEST_INPUTS | ConvertFrom-Json` 读取 `initialEditors` 和可选的 `startupNotices`。本人详细票面保留初始快照。提前归还成功后，脚本重新读取时只会看到保留端，禁止拿旧快照继续操作已归还端。
- 快照只供制定计划。启动或恢复前实时复核原实例、场景、保存状态和会话。复用原有空闲监听的脚本须保留该监听。从 Edit Mode 临时启动监听的脚本须在同票内收齐原生终态，再恢复原 Edit Mode。快照缺失、现场冲突或任务未终结时不能据此切换 Play。
- 复用监听的双端 Node 测试可在对应 action 登记 `listenerHandoff: { side, command, classify }`。脚本须在直接调用 `queueEntry` 的进程内使用同一份 `unity-cli-client.mjs`。`command` 只登记无参、只读的项目状态命令。`classify(result)` 校验项目和 Play 状态，返回 `idle`、`closing`、`active`、`failed` 或未知。项目的 `inspectHost(connection,side,reportFailure,reportActivity)` 使用同一判定，仅空闲时返回 true。全部会话有身份且明确正在关闭时报告 `reportActivity?.('closing')`，有活动或启动中会话时报告 `reportActivity?.('active')`。仅当唯一的关闭中会话已经卸载世界、能够核实稳定的唯一标识时，才可用 `reportActivity?.('closing', identity)`。恢复核验只保存与票和角色绑定的摘要。故障、活动和空闲互斥。
- 仅在接手原监听时，队列核对脚本首次普通无参查询，并在对端请求 Play 前再核对监听的原 PID、已保存场景和空闲状态。仅 `closing` 允许间隔一秒只读复查，每次交接检查最多在 30 秒内发起复查，已经发出的官方查询按自身超时结束。脚本读取真实回执，指定时限的查询、原生作业和其余状态读取保持原语义。无法核实时拒绝进场，禁止切换借用端的 Play。此检查不能阻止外部会话随后接入，仍须核对实际连接和退出结果。
- 共享启动提示须有初始化调用证据。队列只读已核验的本票日志增量，每端取首条能在 48 行内沿连续托管栈定位到本项目 `Assets` 下 `Start` 或 `Awake` 的异常。仅当相邻的内层项目帧来自同一文件、同一类型的 `Init`、`Initialize`、`Initialise` 或 `Bootstrap` 系列方法，且栈中未发现命令调用，才进入 `startupEvidence`。本人可核对 `origin`、`via`、`entry` 和日志偏移。脚本非零退出且票为 `failed` 时，仍占用的相关端才会向后续测试提示。其他命名、断栈和日志不完整时可能没有提示。
- 测试可以在 `Start` 中跑完整个场次。其余可定位的异常只在本票显示为 `runtimeEvidence`。若首帧是命令方法，队列从本人脚本的标准错误尾部核对唯一的失败回执。异常类型、返回的首行摘要、项目路径、命令方法、调用位置和入口均匹配时，`status <id>` 和 `wait <id>` 会显示 `phase=command`、命令名 `operation` 和调用者 `caller`。缺证据或有歧义时只报 `runtime`。原始结果和参数留在本人回执，不跨票传播。旧票没有初始化帧证据时不再转发，旧命令可按原有异常类型、首帧、入口与唯一回执补充显示，保留原记录。
- `status`、`wait` 和提交回执中的 `recent` 提醒尚未比对输入。若此后该端已结束写入、打开或成功测试，旧提示不再转发。派工时还会比对占用范围、进程、已保存场景与监听状态、手动刷新计数、程序集、源码和项目输入元数据。只有匹配的 `same-load` 才会传给脚本的 `prior`，按 `seq`、`side`、`origin` 和 `entry` 核查。测试脚本本身可以不同。脚本可在首次进场前识别必经的相同入口并明确报告跳过原因。提示不证明本轮一定复现，队列不会据此自动中断、改判或放宽验收。

### 分项结果与源码联系人

`notices --tests [scope]` 只读查看分项失败和连续异常。队列按精确文件匹配当前有效的 `files` 登记。本人执行或登记的相关问题会出现在 `testNotices`，也可用 `files check` 按路径查询。普通 `status` 和持续 `wait` 在本机标准错误流提醒。没有登记时联系人为空。提示不授权写入，不代为发消息，也不认定故障由登记者引入。

在项目绑定的 `actions.script.caseScopes` 里，只给已核对的脚本和用例设置 `caseSources`。每项的 `sources` 按实际测试角色列出直接关联的 C# 路径。可选 `stage` 要求失败阶段精确匹配。范围仍按原脚本声明，不能借此缩小。每票最多 128 个用例、64 条文件关联。

```js
'Verification/Check.mjs':()=>({
  play:'client',
  caseSources:{
    movement:{sources:{client:['Assets/Tests/Movement.cs']}},
    reconnect:{stage:'return',sources:{server:['Assets/Network/Session.cs']}}
  }
})
```

- 若能从脚本共用的参数解析得到本次完整选择，在 `caseScopes` 返回值中加入 `caseKeys`，例如固定两项的脚本可返回 `caseKeys:['movement','reconnect']`。按本次调用选择填写 1 到 128 个不重复名称，复验时也只列本次选择。不能确定时省略。联系人表只用于匹配归属。登记完整选择后，`cases` 的 `coverage` 核对预期数、漏项和额外项。有差异时即使脚本以 0 退出也不能通过，禁止按局部结果缩小复验。
- 在上一项原生任务已终结时调用 `editorQueue.reportCase(key, passed, {stage})`，每项一次。第三个参数可省略。传入布尔判定，保留完整业务回执和整票失败退出码。单项断言失败后，前置条件仍满足的独立用例可继续。本人按原票查看 `caseResults`。未声明的名称默认仅供本人查看。不会向其他登记者提供原始参数、堆栈、错误消息与运行目录。
- 在 C# 分项捕获处保留首个异常的 `error.ToString()`，例如在已有的 `catch` 中用 `if (!report.ContainsKey("firstException")) report["firstException"] = error.ToString();`。原有失败清单和取消语义照常保留。只保存 `error.Message` 会丢掉调用栈。
- 通用入口为 `editorQueue.reportCase(key, false, {stage, side: "client", firstException: data.firstException})`，单端可省略 `side`。也可沿用现有的文件回执。紧邻的 `nativeJob` 返回 `passed=false` 和绝对 `reportPath` 时，队列可读取该端 `Logs/Verification/<本票 run-id>/…/<key>.json`，包括直接放在运行目录的文件。用例须在 `caseKeys` 或 `caseSources` 中，报告须在本次调用期间新建、无链接、不超过 1 MiB 且确认失败。支持顶层 `firstException`、`error`、`failure` 和 `failures` 中的异常文本。下一次原生调用、用例上报或 `testBoundary` 会清掉前一条线索。
- 异步项目测试在生成文件前抛出异常时，队列可从原作业的 `failed` 终态提取 `project_tool_exception` 中的项目栈帧。仅适用于本次通过 `automation` 新提交的 `runAsJob` 请求，要求已核实原作业身份和清理终态，提交的绝对 `reportPath` 与持有端、本票运行目录和紧接着上报的失败用例完全匹配。提交路径仅用于核对，不能据此打开文件。显式传入的 `firstException` 优先。恢复旧回执、未决作业和仅有错误文本时不作这种关联。
- 原申请人用 `status <id>` 的 `caseResults[].firstException` 或 `cases <id>` 的 `firstExceptions` 看首个异常的项目调用链。每项最多保留 12 个可定位的 C# 栈帧，只存类型、方法、相对路径及行号。无可用项目帧时标明 `no-project-frames`。缺失回执、旧票和读取失败时提示 `not-captured`。没有堆栈不能推定根因，诊断不改变判定。
- 匹配到 `caseSources` 及其指定阶段时，除原关联外也向首帧所在文件的当前有效登记者提示 `firstFrame`。只提供该端的相对路径和行号。如果下一项目栈帧仍在同一文件且行号不同，`firstFrame.callerLine` 同时指出调用处，便于从共用断言定位到具体检查。原票、阶段、角色或用例无法核对时不向其他登记者发布栈帧。持票用 `reviews watch --mine`，只持有文件登记用 `files watch`。等待期间新增的匹配会返回 `case-contact`，已有提示可查 `notices --tests`，不会反复打断等待。
- [匿名进度](#持票进度与长时间等待)复用现有 `reportCase` 终态。能登记 `caseKeys` 时无需另报总数。若到运行时才能确定本次选择，可在首次 `reportCase(key, passed, {stage, total})` 带上总数，或在原有安全边界调用 `editorQueue.testBoundary({total})`。总数按本次实际选择计入自动追加的依赖项。此数字仅供展示，不能替代完整用例清单、判定或复验依据。无效或冲突的 `reportCase` 总数提示会被忽略。
- 不使用分项回执的测试可在原生任务结束后的安全边界调用 `editorQueue.testBoundary({completed, total})`。总数为固定正整数，完成数为不超过总数的非负整数，只在增加时记录进展。使用分项回执的测试由队列计数，不得手填完成数。无参数的 `testBoundary()` 仍只做原有安全检查。
- `running` 是暂报，`review` 待核验，`stale` 的结果不用于提示。后续同一脚本和用例已完成的通过结果可清掉该项失败提示，其他用例和其他失败阶段不会代清。历史提示在 24 小时内且票仍保留时可见。旧进程没有上报的记录不从其他对话的输出推断。

已完成的失败票若漏登记了用例，原测试人用 `cases <本人票 id>` 查看 `unmappedFailures`。核对完整回执、直接消费源码、失败阶段以及 `files check` 中当前有效的路径和登记者。仅在确定需要该登记者核查并允许双方查看用例名时，使用 `link-cases <本人票 id> <单端> <Assets/文件.cs> <登记者 owner> <用例名...> --verified`。只关联明确核过的失败项，每次最多 64 项。无法判断时保留原回执，不按相近的名称、标签或别的失败阶段猜测归属。

- 只接受绑定及加载证据完整、汇总与逐项结果一致、没有中断或剩余项的失败票。已有项目规则的用例仍走原规则，阶段不符时也不能人工改派。批量关联有一项不符则整批不生效。用 `cases` 查看 `caseContacts`，原测试人可用 `link-cases <本人票 id> --remove <用例名...> --verified` 撤下关联。
- 关联存在本机队列，标为 `association=runner-reviewed`，只对原测试人和指定文件登记者可见。`reviews watch --mine` 等待期间新增的关联会返回 `case-contact`，已有提示可用 `notices --tests` 查看。撤销或更换文件登记、后续同项正式通过、历史清理或超过原观察时间 24 小时后不再提示。不会改写判定、复验条件、文件归属或发送聊天消息。

### 同版复验独立失败项

脚本异常退出且没有可核对的整轮汇总时，用 `cases <本人票 id>` 查看 `partial`。它保留已上报判定、最后一项、脚本退出码及可识别的 CLI 错误。一次性 CLI 遇到无效 JSON 时会附上受限的命令名、标准输出字节数和退出码。没有有效响应仍可能已经执行，切勿直接重发。脚本进程被中断或原生工作未确认时继续走原票复核。

脚本可在单独一行打印 `Running <用例名>`。`partial.announcedWithoutResult` 仅列输出尾部中匹配本次清单或未配清单时匹配联系人表、尚未上报的名称。它不能证明用例实际启动，也无法证明全部剩余项。中断记录不替代脚本汇总，不产生复验许可。已结束的中断票可用 `--load` 查看 `load.afterLastReport`，范围从最后一次上报到归还，包含收尾。

用 `cases <本人票 id> --load [已上报用例名...]` 只读核对负载。省略名称时列出已上报的失败项，尚无失败时列出全部已上报项。可在整轮结束前查询。

- 失败项的 `load.observations[].polling` 记录同一脚本从 `testBoundary` 到下一次 `reportCase` 之间，通过 `nativeJob` 已有的 `vm_job_status` 轮询。每条含所属端、调用开始时的 Unix 毫秒 `sentAt`、客户端测得的往返毫秒 `elapsedMs` 和是否收到响应 `received`。按同一时钟对照实际帧或带时间的导入日志。网络、调度和主线程各占多少不能从往返时长推出，调用与长帧重叠也不能证明阻塞。
- 不额外轮询，不逐次落盘，不保存参数、返回值或作业凭据。每项最多留前后各 32 次，`omitted` 标明省略数。整票这部分数据不超过 64 KiB。缺少边界、未上报、旧票、没有匹配轮询或已达容量时可无记录，不能据此认定没有工具活动。

- `load.timing` 区分提交到开始、开始到归还、首项上报前和末项上报后的用时。`beforeStart` 按其他票实际开工区间裁剪，重叠毫秒只算一次。它包含独立端上的票，不能据此判定谁挡住了本票。`uncoveredMs` 也可能包含前置准备、核验和已经淘汰的历史。`longestGaps` 列出全轮最长的 5 个相邻上报间隔，可能包含换场和清理。
- `load.after` 沿用后继票的输入绑定，区分允许跟进的端、实际采用新版的端与必须保持原版的端。前方写票只说明顺序，不能据此归因。
- `load.memory` 比较本票准入 `admitted`、允许脚本启动 `armed`、末项上报 `lastCase`、脚本退出 `scriptExit` 和实际归还 `released` 时的可用内存。还可查看全轮分项边界的样本数、低于编译并发阈值的次数、最低可用量和脚本进程最高驻留量。选择展示部分用例不会缩小这份汇总。
- `load.memory.nextAdmission` 只取归还后与最终持有端有交集的下一次已记录 Editor 准入。看 `gapMs`、`submittedBeforeRelease` 和 `availableMiB` 了解接手间隔和内存余量。另一端已提前交接时不会算进来。间隔内可能已有后续任务在等待或检查，不能当作空闲时长。读数变化无法单独证明某个进程释放了多少内存。回收状态另查 `memory status`。
- `load.observations` 按上报顺序列出时间与当时的样本。`sample.active` 包含仍在排队的其他票。`retainedInterval` 用本地尚存历史核对从上一条上报到本条之间的其他占票与前置准备，首项从本票开始算。区间可能包含初始化或收尾，旧记录淘汰后无法还原全部活动。
- 每次上报随同结果记录可用内存、脚本进程驻留量、最近几秒的离线启动预算和其他未结束票的状态。同一脚本进程相邻上报还列出时间和 CPU 增量。样本随逐项结果淘汰，无额外轮询。缺失或旧票未采集时保留空值。预算不能说明进程仍在运行，脚本开销不含 Unity、子进程和 GPU。用例内的负载峰值及队列外活动需另行核实。这些记录不改变调度、复验条件和测量有效性。

`cases <本人票 id>` 只读列出已上报数、通过数、失败名与完整汇总里的 `remaining`。脚本上报 `interrupted=capture_incomplete` 时，`capture.key` 必须仍在 `remaining`，`capture.stage` 为 `waiting-for-capture` 或 `reading-capture`，`unstarted` 须与去掉该项后的清单顺序一致。核对通过才展示这两项。即使首项就中断，也保留待验清单。没有终态的采集不计入已完成，整票不能按仅重试失败项处理。仅在本人明确查询时，`forcedWaits` 对照本票开始前 24 小时内同一脚本、同一项目组、本人仍保留的失败票。等待位置、操作和 resource 一致时，`related` 列出 detail 相同的样本，`otherDetails` 单列初始条件不同的样本。每组最多 8 条，保留各自的用例、请求和耗时。只要一侧缺少可核对的汇总，`sameLoad` 就保留空值。跨版本相似现象只供归因。没有完整汇总时，只从带已失败用例名前缀的标准错误行提取 `diagnostic-stderr`，不据此推断通过项、剩余项或同版。过期票只能用于排查，全部测量作废。

同一失败项有异常和等待时，脚本可在最终的 `reports[]` 项里分别保留 `error` 和完整单行 `forcedWait`。相同等待只显示一次。标有 `mixedInitialOwners=true` 的记录保留 `thread` 和原始 `detail` 位掩码。各位含义由项目定义，只能说明首次拒绝时的状态。归因时要对齐同一请求的后续检查、生产者就绪、消费者取走与重新获准时间。等待报错时刻可能早于实际结束。

若分项把原生报告的 `failures` 数组完整序列化到 `error`，最终汇总与逐项回执一致，且该失败项有唯一的 `stage=runtime-wait` 记录，本人的 `status <id>` 和 `wait <id>` 会在 `caseResults[].runtimeWait` 显示该样本。`cases <id>` 的 `forcedWaits` 也会显示原生用例编号 `caseIndex`、累计次数 `waitCount`、线程，以及标记明确给出的 C# 文件名和行号。单条耗时只代表报告所列的那次等待。计数覆盖整个用例时，不能据此断定它发生在哪一步。分项的监听端异常独立保留。

若汇总只保留了其他异常，原持票人可用 `cases <本人失败票 id> --wait-report <端> <运行子目录> <用例名>` 单独核对本端的 `Logs/Verification/<本票 run>/<运行子目录>/<用例名>.json`。此命令要求原项目、唯一登记的运行目录、明确上报失败的用例，以及在本票开测至用例上报期间生成并写完的单链接普通文件。仅读取指定的一份报告，最大 8 MiB，要求 `passed=false`，优先采用完整的 `forcedWait`。缺少该字段的有效记录时，也可读取 `failures` 中唯一的 `runtime-wait`，要求非负整数编号、正整数次数和完整的等待标记。输出仅含该项等待的诊断字段。文件已清理或无法核实则不补推结论。查询不修改票、失败原因或重试资格。

只对支持**末尾逐个传入独立用例名**的已登记脚本使用 `--retry-cases`。运行方确认初始化参数和依赖不变，按脚本要求给新运行目录。假设 `$queue` 为项目入口，`$ticket` 是本人失败票的 ID，`$freshRun` 为新运行标识。

```powershell
$review = node $queue cases $ticket | ConvertFrom-Json
if ($LASTEXITCODE -or !$review.retryKeys) { throw "无法按项复验 $($review.blocked)" }
$keys = @($review.retryKeys)
node $queue submit verify client --retry-cases $ticket script $review.entry $freshRun @keys
```

- 示例用 `client` 编译，实际按项目选择显式编译端。原脚本逐项上报后，标准输出最后一行须为 JSON，`passed=false` 且 `reports` 中每个 `key` 与 `passed` 按顺序对应原票。脚本和原票都要以 1 退出，只有用例失败且没有中断、未跑项、独立证据失败或人工复核时，才会给出 `retryKeys`。截断、结果不全或未确认加载时，按 `blocked` 提示检查。不能从联系人登记表推断测试清单。
- 新票保持正常顺位与编译检查。要求同一入口、同一占用端和完整的失败项列表，开测前核对脚本、源码、项目输入、程序集、导入编译计数和 Editor 初态。缺证、换版或原票已清退时不派发脚本。复验回执必须恰好覆盖指定用例。新票只判定本次子集，原失败记录不变。依赖先前场景、整轮连续计时、需要增加前置用例或已经改过输入时，按新版本显式安排所需验证。

### 连续异常与安全停止

使用下文同一份已核实的 Editor 日志，只统计本票新增的完整异常栈。相邻起点间隔小于 128 KiB、异常类型与消息相同、首个项目 C# 路径和行号相同的异常连续出现三次时，记录第一组及次数。若其他异常交替出现，另查最近 8 种完整项目栈。在同一张票、同一端、同一次域重载之后，三个起点跨度小于 128 KiB 且整栈字节完全一致时标记 `interleaved`。每端约每秒增量读取最多 512 KiB，首次命中即提示，持续出现时每 5 秒合并更新，收尾时复核。只读本轮最多 64 MiB。无可靠日志、单栈超过 32 KiB、栈不完整或无法定位项目帧时不能据此排除异常。

- Burst 作业运行异常也会触发同一保护。扫描器要求完整异常、紧随其后的 Burst 标记、`burst_abort` 原生帧和项目内的源码位置或 JobEntity 生成帧。原生地址不参与连续计数，项目方法和生成位置必须一致。换票、进入新域或切换方法后重新计数。外部工程、只有包帧的栈和缺失标记的日志不能触发这一路径。
- `burst=true` 表示运行时作业异常，独立于下面的 BC 编译诊断。若位置来自 Bee 的 JobEntity 生成器，`generatedLine` 仅表示生成文件行号。只有类型名与该端既有输入清单中的唯一同名 C# 文件匹配时，才用该源码提示联系人，原位置另记在 `generatedPath`。清单超过 32,768 个不同 C# 文件名、重名或无法确认时保留生成位置，不猜测源码行。止损不依赖登记或映射成功。
- 双端脚本已声明实际进入 Play 的角色、允许复用监听，且另一端进场时确为稳定、已保存的空闲监听时，失败的 `reportCase` 还会核对最近一次显式 `testBoundary()` 以来的监听端日志。只读取该用例前 512 KiB 新增内容，首次完整项目栈写入本人的 `caseResults[].listenerException` 和 `cases <id>` 的 `listenerExceptions`，并在脚本标准错误流提示。客户端首错仍单独保留。只表示同一用例期间有对应异常，需要结合两端回执查因。没有明确边界、已经交还、日志轮换、栈不完整或位置无法确认时不推断。成功项也会消耗自己的边界。
- 监听首错的 `seenIn` 和连续异常通知的 `sameStackIn` 列出同端相同首栈摘要的近期票号，最多 10 个。可据此先查是否存在共同故障。单次异常和跨版本的相同堆栈都不会自动中断其他用例，也不会替代整轮日志核验。
- 每端首次读到包含项目帧的完整异常栈，向本票持有人和该文件当前登记者显示 `first-exception`。若开测时采集的该端源码摘要、路径与此前 24 小时内已结束的写入回执完全匹配，也提醒该回执的持有人。`writeReceipt.seq` 只供联系，`recordedByMe` 表示是否本人的回执。登记和回执均不能证明故障归属。单次异常只供排查，票结束或该端交还后撤下。若同一次读取已确认连续异常，直接显示 `exception`。工作进程只记录方法名、位置和能从 Unity Jobs 固定格式提取的字段名。上述三方执行 `reviews watch --mine`、本票持有人执行 `reviews watch <id>` 均可在该票运行时收到 `source-exception`。本机命令输出提醒，未运行查询的对话不会被唤醒。
- 同票同端的已绑定日志出现相邻两条完整 `[ForcedWait]`，且等待点、非零 `request`、`detail`、`resource`、线程和可选源码位置都相同，`testNotices` 会显示 `request-wait`。每端最多四组，每组保留前两条操作和各自耗时。见到同端首个带项目帧的完整异常栈时另列 `firstException`。两者可能来自不同用例，不能据此认定因果、相加耗时或推断请求已完成。超时本身不生成这类提示，也不改变验收、取消或归还条件。
- 持票人、相关文件当前登记者和匹配开测源码的写入回执持有人用 `notices --tests` 查询，运行中可用 `reviews watch --mine` 等 `request-wait`。同时收到异常时优先显示 `source-exception`。仅向各自联系人显示相应位置。等待点按开测时该端唯一的 C# 文件名匹配，`source.via=source-location` 来自显式文件行，`type-name` 仅为类型同名提示。提前归还的端、已成功和已失效的测试撤下提醒。复核期间和失败结束后 24 小时内仍能查到。
- 本人回执中的 `repeatedExceptions[].timing` 给出工作进程首次读到项目栈 `firstProjectStack`、首次确认连续异常 `confirmed` 的观察时间和原生任务状态，以及 `scriptReturnedAt` 和 `finalCountAt`。时间为 Unix 毫秒，可能晚于日志写入。比较 `confirmed.count` 和最终 `count` 可以看出确认后新增的次数。读到一个块时可能已经积累多条，安全退出仍须等已派发工作终结。
- 本人查看 `repeatedExceptions` 的首栈字节区间和摘要，用 `stack <本人票 id> <角色>` 在原日志中核对文件身份和 SHA-256 后读回完整首栈。日志轮换或内容变化后拒绝读回。队列不另存原始栈、不截断或改写 Unity 日志。
- 当前票绑定的 Editor 日志内，Mono 工作线程的 `InvalidProgramException: Invalid IL code` 若包含完整的线程入口与 Unity 未处理异常栈，首次即记入 `fatalExceptions`。用 `stack <本人票 id> <角色>` 读原栈。脚本在下一次 `testBoundary()` 或进入 Play 前收到 `fatal_editor_exception`，保留分项结果并完成原票清理。已结束票不会回填。其他票只看到 `playRisks` 的 `unhandled-il`、方法、IL 偏移和可核对的关联，只有当前项目可唯一对应的源文件才给出文件提示。
- Play 变更已获原生终态并已登记退出责任后，在只读等待本端初始化的循环内调用 `editorQueue.checkStartup(角色)`。它读取工作进程已核实的异常，无需访问 Editor。命中后抛出 `repeated_editor_exception` 或 `fatal_editor_exception`，保留未执行项并进入原脚本的 `finally`。有原生作业在途时不会触发。不要在用例运行、任务轮询、保存、退出或恢复期间调用。
- 连续异常使下一次 `testBoundary()` 或新 Play 在派工前报 `repeated_editor_exception`。保留已完成的结果和未执行项，在原票收尾。已有原生任务继续轮询至终态。不会强停 Editor、主动停止别人的 Play 或修改日志开关。未接入边界的长任务可能继续写日志，最终核验仍会拦截零退出码的假通过。

### 避免同版重复进场

在测试动作或 `caseScopes` 返回值中用 `play` 指定实际进入 Play 的角色，值必须在该测试占用范围内。仅编译、纯 Edit、未登记的入口不订阅这类提醒。此声明不扩大或缩小写入、编译和测试权限。

- 本人可在 `status <id>`、`wait` 和 `cases <id>` 通过 `loadId` 对照开测时的加载版本。这个短标识仅供人查看，缺少完整证据时省略。跨脚本比较和跳过判定使用完整签名。
- `plan`、`submit`、`status`、`wait` 的 `playRisks` 按端、加载版本和完整首栈摘要合并连续异常。`fingerprint` 用于关联，`seenIn` 是关联序号，`claims` 是该文件当前的登记人与标签。登记只说明有协作者，不证明正在修复或已经修好。排队时的 `recent` 还没核对版本，该端新的编辑或打开票结束后撤下。进场时只有核对当前实例、场景、监听、导入编译计数、程序集、源码和配置均匹配才报 `same-load`。其他场景成功不能证明这个场景已恢复。
- 已登记 Play 且允许使用另一端监听的双端任务，`playRisks` 也检查前票实际复用的空闲监听，标为 `role=listener`。这保留原来的编译和 Play 范围。已交还的端、未占用的端和纯 Edit 检查不接收该端的提示。要用监听端的故障避免再次进场，新旧两票都需核实同一空闲监听及完整加载版本。仅客户端报断线或历史记录没有监听身份均不足以跳过测试。
- `signal=paired-job-rejection` 表示 Unity Jobs 拒绝了字段指针。失败用例的监听端首栈及该票两端各自的首次项目栈，必须同时指向相同的异常类型、作业字段、方法、源码路径和行号。只提示声明了相应 Play 和监听的任务。`alsoObservedIn` 仅列同版其他失败票中也出现该监听端首错的票号，不作为跳过依据。原测试方和对应源码的当前登记人可在 `notices --tests` 查看，`files watch` 和 `reviews watch --mine` 会将新增项当作 `case-contact` 提示。不会共享用例名或堆栈原文。
- 同一入口在 `checkStartup` 确认启动异常并以非零退出码失败后，已经在等候的测试会在派发前重查。持票人可查 `startupFailure`，后续票的 `playRisks` 用 `stage=startup` 标明启动故障。若过去 24 小时内同一脚本路径、摘要、Play 范围和完整加载版本的最近一次执行仍是这次启动失败，等待票返回 `stale`，给出前票序号、版本和报错位置，无需重复进入 Play。核实后可重新提交。不会改动已结束的票、抢停正在运行的任务或提前放行修复票。
- 其他异常默认继续执行。若确认整张新票依赖此前出错的路径，可执行 `submit verify <编译角色> --unless-repeat <失败序号> <测试> <参数>`，序号用十进制数字。入队时须有 24 小时内该端已失败票的加载记录，并在 `seenIn` 中有连续异常、上述工作线程未处理的无效 IL 或双端交叉核实的作业拒绝。编译后、脚本派发前若再次确认同版，返回 `stale` 并说明跳过的原因。输入改变或无法确认同版则按正常流程验证。选项只影响新票，不跳过编译，不中断前票。不依赖故障路径的用例可分开提交，主动重试时省略该选项。
- 需同时保护改动时将 `--unless-repeat <失败序号>` 放在 `--follow-latest` 之前。旧票可以按已有证据匹配，不补写旧回执或展示其他对话原始堆栈。

### Burst 编译与用例边界

C# 编译成功或 `up_to_date` 不能证明原生内核可用。队列在恢复稳定、实际派工前按所占端检查当前加载域。仅读取项目 `Logs/Editor.log` 或 `Logs/EditorCli.log`，从开头 512 KiB 核对进程，从末尾 16 MiB 内最近一次程序集重载核对完成标志和项目 Pipeline 路径。若重载标记已超出回看范围，仅在进程唯一、启动参数确认项目及日志路径，或项目路径参数与成功切换记录一致且使用默认 `Editor.log` 时，单独监测本票新增字节。历史域仍为 `unavailable`，期间发现的新错误仍会导致失败。本人详细回执的 `burst` 按端给出阶段、计数及最先出现的至多 8 个不同诊断位置，含错误码、可识别的方法、字段、类型和日志字节偏移。

- `after-compile` 在 C# 编译通过、原实例恢复稳定后检查当前域。普通编译和独占编辑的编译收尾遇到明确错误时返回 `failed`。迁移在恢复借用的监听前检查，遇到明确错误时原票回到 `held`，本轮后继验证作废。核对所有端的 `burst` 和登记，再用原票修复、`finish <id> compile`。检查点的诊断只给持票人。已修复的源码仍需正式编译，重试会清除原票上一轮的诊断。
- `notices --burst [scope]` 只读查看各端最近一次报告的错误和当前文件登记。按方法所属类型及字段所属类型匹配同名 C# 文件，`candidates` 只是可能的联系人。本人可在 `status`、`wait`、`files check` 的 `burstNotices` 查阅，登记人的 `files watch` 和 `reviews watch --mine` 遇到新增匹配会提示 `burst-compile`。有效期最多 24 小时，后续可靠的加载域检查、历史清理或登记变化会更新提示。旧回执 `legacy=true` 仅供排查。
- `before-compile` 按实际编译端检查重复的 Burst 失败。前一测试在进场前被 Burst 拦下后，后续普通测试仍要核对入口、前置产物和保护清单。若实际编译端的项目输入摘要相同，重新读取原实例、原日志后确认同一加载域仍有明确错误，则直接失败，`confirmedBy` 指向前票。测试入口或无关端不同不影响这一判定。换版、换域或证据不足时照常编译。独立编译、写票、绑定保护的验证和修复重试不走这条捷径。
- `before-test` 命中明确的 Burst 编译错误时保留 C# 结果，票为 `failed`，脚本保持 `not-armed`。较早加载域的错误不沿用。缺少可靠日志时标为 `unavailable`，不据此判定 Burst 通过或失败。
- 已绑定日志时，通用 CLI 客户端在发起新 Play 前检查增量。一个 Play 内连续跑多项的 Node 脚本，在上一项原生任务已终结、下一项开始前调用 `editorQueue.testBoundary()`，放在单项捕获之外。遇到 `burst_compile_error` 退出余下用例，仍在 `finally` 按原票收尾。不要将检查放在轮询、退出或恢复操作里。未接入该调用的脚本在同一次 Play 内不会自动逐项中止。
- 队列在提前归还该端或整票恢复时独立核对 `during-test` 区间，每端最多 64 MiB。命中错误或已绑定的证据轮转、截断、超限时，脚本即使返回零也不能通过。版本漂移和原生结果不明仍分别保留 `stale` 和 `review`。没有观察到日志错误不能替代实际运行验收。

### 原生任务的限时等待与取消

1. 原持票人在外层运行 `status <票 id>`。只有本人正在执行的测试通过共享客户端新提交了显式 `runAsJob: true` 的 `vm_pt_*` 工作项，确认了项目、凭据和原任务身份，且仍在排队或运行，才会提供 `nativeOperation.cancel`。核对私有回执与当前用例，确认可以取消后，照该数组使用同一队列入口执行 `cancel-native <票 id> <操作 id>`。不得把旧操作 id 换成下一项。
2. 请求只登记在原票。执行脚本下次核对同一非终态快照时，使用原凭据调用一次 `vm_auto_jobs_cancel`（`jobs/cancel`）。`cancellation` 的 `requested`、`sent`、`unconfirmed` 分别表示待处理、已尝试和回包未确认。任何一个都不足以归还 Editor。断线不重发，只轮询原 `vm_job_status`。如原快照已标记 `cancellationRequested`，则显示 `observed` 并撤去本地取消入口。已有任务先完成时，以原任务的实际终态和完成证据为准。
3. 如已进入 `review`，由原持票人读 `review.nativeRecovery` 和原私有回执。旧脚本、接续存量回执、Play 和监听切换不会获得新取消入口。仅在本人确认原工作仍可取消、此前未发送取消时，才可按原项目正式契约调用 `vm_auto_jobs_cancel`，传原 `jobId`、`jobType` 和 `jobAccessToken`。重读原轮询，核实原进程结束、清理完成、本人启动的 Play 已恢复且他人的监听未受影响，再按原票 `resolve <票 id> --verified` 失败收尾。身份或终态不明时保留隔离。

**D3D12 设备丢失。** 从派发到恢复，队列复用本票绑定的 Editor 日志增量。完整的 `Device removed reason` 和 `Unrecoverable GPU device error!` 在同一端相距不超过 64 KiB 时，`status <id>`、`wait` 和 `cases` 在 `gpuDeviceLoss` 保留首个错误码及位置。后票从 `blockingDeviceLoss` 或 `blockingReview.gpuDeviceLoss` 查看受影响端、票号和错误码。运行中 `wait --until-progress`、本人 `reviews watch <id>` 和 `reviews watch --mine` 可返回 `gpu-device-lost` 和退出码 3，无需等脚本退出。它们只在本地命令运行时提醒。日志失联、轮转、超出读取预算或不满足绑定条件时不能排除故障。

发生设备丢失后，下一次安全检查拦住新进场，保留分项回执，弃用本轮计时。原生轮询、退出和清理继续按原流程。原作业已结束且恢复检查通过才可按失败归还。若仍在 `review`，持票人按 `review.deviceRecovery` 核对原实例、作业终态、清理和另一端监听。无回执时切勿重放或凭日志放票。旧工具没有记录增量时，本人单独查询原生复核票有时会看到 `gpuDeviceHint`，它只表示原实例最后的日志线索，不能证明故障发生在本票中。该信号不判断外部游戏干扰或设备丢失的原因。

若脚本中断，`review.nativeIssue` 和后票的 `blockingReview.nativeIssue` 帮助区分原生操作停在哪一步。分类仅供诊断，不能证明操作执行与否。只有持票人能看到 `nativeRecovery`。

- `fatal-gpu`、`modal`、`play-mode` 表示切换 Play 时 CLI 没有返回内容且未登记可轮询任务。前两项分别识别到致命 GPU 弹窗、其他阻塞弹窗。先核实原 Editor 日志、进程、Play 和另一端监听，逐项核对先前任务及清理。不要套用上一项的回执，不要重发切换。原实例已退出时也须确认现场恢复，原票只能按失败收尾。
- `job-status` 用原回执复查。`cleanup` 表示仍需核实资源回收，不再取消该作业。`dispatch` 表示派发结果不明，先找与本次调用对应的回执。不凭超时、弹窗或新进程推断工作已结束。

在原脚本仍持票时，单次命令模式下的 `vm_job_status` 若收到明确的连接中断，或退出码 0、1 且输出和错误流均为空，共享客户端可在原调用剩余时限内追加一次只读复查。每个原生操作至多追加一次。项目、票权、任务身份和完整轮询参数都要一致。复查仍走原有终态与资源回收检查。弹窗、命令混淆、非空损坏回包或身份变化不触发该复查。不会重发派工、Play 或取消，也不会在脚本退出后替持票人操作。

共享客户端在 `nativeJob` 内还会核验资源回收。原生 `cleanupStatus` 仍是 `queued` 或 `running` 时，轮询返回 `status=cleanup`，保留 `nativeStatus`，继续等原任务。清理过程中不再发送取消。已启动并声明 `async-cleanup-receipt-v1` 的任务必须返回清理成功、相同的任务与清理凭据、`ResourcesReleased=true` 且没有回收错误。清理失败、未证实释放或身份变化均保留占用。没有此协议时，任务终态本身不能证明下游异步工作结束。项目工具需在完成前收齐本次创建的后台任务、读取者、独占事务及资源归还，或由取消和退出路径核对同一回收任务。不可用 Editor 空闲来代替。

单次自动化适配器可把 `scope` 注册为 `args => queue.automationRequest(args).role`。脚本也用同一解析器取得 `project`、`tool`、`args`、`timeout`（秒）、`saved`、`build`。命令参数是工具名、含已登记绝对 `expectedProjectPath` 的 JSON、可选秒数或 `default`、可选的目标工程 Logs 下私有回执绝对路径。只占匹配的一端，不能用构建目标、文件名或当前目录推断归属。脚本须复核真实目录，独占创建回执。未登记的多步脚本仍按原范围执行。

- 持久任务允许 1 至 86400 秒。普通默认 50 秒，`vm_auto_build_start` 默认 7200 秒。一般单次 CLI 调用至多 60 秒。单端 Player 构建准入、原生终态后的自动恢复，以及对 Player 或未确认原生自动化任务执行 `resolve --verified` 时， 给绑定项目的只读 `status` 最多 150 秒。每次核对在 180 秒窗口内为 Editor 状态预留 30 秒。准入仍受原排队时限约束，`status <id>` 的原因区分实例发现与 `vm_auto_editor_state`。自动恢复仍核对原 PID，人工解除复核只按失败收尾。只读查询 Player 构建时，遇到明确单一的 `STATUS_PIPELINE_LOAD_PENDING`、`STATUS_NOT_READY` 或 `STATUS_ALL_UNREACHABLE`，可在原期限内继续查询同一回执。已确认失败保留实际报错，未知终态仍需复核。构建不开放测试取消入口。
- 进场时将原生作业绑定到已核实的项目和 Editor PID。每次查询原回执时检查该进程。若本机明确报告原进程已退出，停止轮询并保留 `review`。在途查询可能仍需等本次调用结束。忙、临时断连、枚举漏报或权限不足均不足以认定退出。不要凭票龄或进程消失推断原任务已清理。
- 单端 Player 构建出现 `review.nativeIssue=player-exited` 时，持票人保留原始私有提交回执。等原 worker 和子进程退出后，在本票隔离内按项目流程仅重开已退出的项目，核对为已保存且空闲的 Edit Mode。执行 `node $q --project $p resolve $ticket --verified --player-receipt $receipt`，其中 `$receipt` 为该端 Logs 下的原回执绝对路径。队列只读查询与本票匹配的 `vm_job_status`，核对作业身份、终态、资源归还和重开后的项目与实例。仍在运行、缺少证明或复核时身份改变，继续隔离。即使读回成功，中断票也只按失败归还，不能采用产物。重新构建须另行排队。旧票和其他类型作业按原回执核验流程处理。
- 单端 Player 构建在 `vm_auto_build_start` 派发前再比对本票的项目输入和脚本程序集。已变化时拒绝启动。构建期间，队列在 Editor 外监听 `ProjectSettings`、`Assets`、`Packages` 的文件通知，只复查已登记路径的大小、时间和文件身份。本人 `status <id>`、`wait <id>` 的 `playerInputWarning` 记录首次观察时间、距票开始的毫秒数和最多 32 个变化路径。`run` 在标准错误中提示，`wait <id> <秒> --until-progress` 在新增路径时以 `player-input-change` 提前返回，票和原生任务仍继续。
- 通知可能遗漏新增文件、内容变化或短时改写。`partial` 表示已知监测缺口。收到提示先核对来源，保留原回执，不重投、不改写正在加载的资产。工具不执行保存、清除字体缓存或取消。即使没有通知或原生构建成功，仍须等原任务终态、恢复和完整输入核验，按票的最终状态决定能否使用包。过期时用 `inputChanges` 复核，不能凭修改时间相近认定自动序列化。
- 本人票的 `playerResults` 记录经原始回执确认的 Player 终态和原生报告提供的构建前、构建中、恢复后子目标。只有 `selection.compilationRestoreRequested` 为真才有明确的恢复编译请求，不能据导入次数推断切换。对照 `inputChanges`，原生构建成功仍须通过队列的输入、加载状态和恢复检查。已登记的单端构建即使不切换目标也可能触发导入和重编。只有唯一原生调用、原作业成功且零错误、构建标识和目标恢复记录齐全、同一 Editor 和干净场景稳定回到 Edit、手动刷新计数前进且未回退、输入及脚本程序集均未变，才在 `playerResults[].refresh` 记录并接受计数差异。该例外不适用于普通测试。构建票额外检查资产和 `.meta` 的文件身份、大小和时间。项目可在 `playerOutputs` 逐项声明由构建生成的 `.xml`、`.bin` 和各自 `.meta` 路径，不能排除整个目录。票为 `stale` 时不可采用输出。持票人和文件登记者可以通过 `compileNotices` 中的 `target: "player"` 识别该端最近构建的 C# 报错位置，最多 32 处。该提示和 Editor 编译独立更新，保留 24 小时，不改变登记或授予写权。
- `list` 和 `status` 的 `nativeProgress`、等待票的 `blockingNative` 复用持票进程已写入的状态。按毫秒展示已用时间、距上次记录应答及步骤变化的时间、剩余轮询预算。没有百分比就不估算。公开视图不含目标、原始回执、任务参数或取消凭据。前台运行跟随本票已登记的长作业期限和恢复窗口，显式 `wait <id> <秒数>` 到时只结束本次观察。
- 对有明确写入范围的同步项目设置命令，在 `actions.automation.settingsWrites` 按完整命令名登记 `{scope, file, verify}`。仅限单端 Edit Mode 下的一份现有 `ProjectSettings/*.asset` 文本文件，最大 1 MiB，不允许链接。适配器用同一个 CLI 客户端先取 `contract(tool)`，确认 `sideEffects` 含 `writesProjectFiles` 且其他效果仅为读取项目状态，再在 `nativeJob` 内调用一次 `automation`，原样输出脱敏后的单行 JSON 结果。队列核对原生回执摘要，交给 `verify({before,after,result})` 逐项核对实际写入及未改字段。只有同步返回 `true` 才能接受。无变化的回执也要验证。设置以外的输入、程序集、同一实例与已保存场景、已启用的手动刷新计数仍按票核对。用本人票的 `settingsWrite` 查看目标和核验结果，失效时查看 `inputChanges`，不要为取得成功状态重复执行写入。
- 单端 Player 构建可在已登记的脚本范围中指定 `playerBuild:true`，或在动作上用 `playerBuild(args, toolsRelativePath)` 精确识别。排到号后从可用内存扣除近期离线启动预留。若同队列另一端已获构建准入、正在编译或重载核验，且余量低于 4 GiB，先让出 Editor，每两秒重查。对端仍忙时连续三次达到 5 GiB 即可重试，对端结束后只保留 1 GiB 余量要求。仅预留构建位置时，额外错峰预算为 20 秒。对端已在执行原生构建、编译、重载核验或构建后恢复时，错峰总预算为 180 秒。阶段切换、对端换票均不重新计时，达到预算后继续正常准入检查。其他持票者实际占用仍须等候。查看 `playerAdmission` 中的对端票号、阶段、实际余量、等待耗时和准入方式。它只反映本队列的已知工作与系统读数，无法保证后续内存峰值。构建期间离线编译保留基础工位，暂停扩容。

新脚本可以在 `nativeJob` 内使用限时等待。先把带完整轮询参数的回执写到受保护的本机临时目录。以下仅示意允许取消的独立项目测试，保存函数由调用方提供。

```js
const result = await nativeJob(async settled => {
  const receipt = await client.automation(tool, { ...args, runAsJob: true })
  if (!receipt.polling) return receipt.result
  await savePrivateReceipt(receipt)
  const job = await settled.waitForJob(client, receipt.polling, {
    timeoutMs: 420000, cancelAfterIdleMs: 360000
  })
  return job.result
})
```

对确实依赖某一工作线程才能完成的独立项目测试，可在 `nativeJob` 内紧挨派工前调用一次 `settled.cancelOnInvalidIL({server:'Example.Simulation.Clock:Produce'})`。按项目指定角色和完整方法名。只有本次声明之后原日志新增的完整未处理异常与声明匹配，且该次新派发的 `vm_pt_*` 异步任务由原回执确认仍为 `running`，才通过 `vm_auto_jobs_cancel` 请求取消一次。适用于 `client.poll` 和 `settled.waitForJob`。原任务返回迟到的成功也按失败处理。日志更换、历史异常、已保存回执恢复、进出 Play 或清理期间均不触发这种取消。取消请求不代表任务退完，仍须核到原终态和资源归还。不可据此停止监听或强制释放会话。

`timeoutMs` 从进入等待开始，硬截止显示在 `deadline`。默认不自动取消。可按用例选择 `cancelAfterMs`（自开始等待起）或 `cancelAfterIdleMs`（自最近一次阶段变化起）。二者同时指定时取较早者。设置取消时需为原任务终态核对至少预留十秒。阶段推进后若剩余时间不足以设置新的空闲时限及预留时间，就只保留绝对时限。只有读到身份一致的可取消快照才尝试一次，无法保证引擎及时响应。默认每 800 毫秒复查，可设 `intervalMs`。可提供同步 `retry(error)`，仅对已识别的暂时性只读轮询错误返回 true。

原任务确认失败、取消、中断或自动取消后迟到的成功均抛出 `native_job_terminal`。仅在 `nativePending()` 为假、已核验该项清理和下一项的独立前提后，记录该项失败，继续在同一票调用 `testBoundary()` 并执行其余独立项。整批保留失败退出码。无终态、身份不符、超时且无法确认时保留原回执与占用，返回 75，禁止另发同一作业。

### 脚本与故障证据

`scriptExitCode` 单独记录脚本退出码。登记 `watch` 后，队列在本端 `Logs/Editor.log` 与 `Logs/EditorCli.log` 中核对原 Editor 的 PID。只采用唯一匹配且能用本次加载域的项目路径确认的文件。若重载记录已不在扫描范围内，也可用同一 PID 的启动参数同时核对项目和日志的绝对路径。这项证明仅用于标记检查。路径相互矛盾、进程无法确认或两个文件都匹配时，`evidence.file` 为 `null`，判为 `incomplete`。不按修改时间选择日志。

脚本启动前再次核对文件身份和字节边界。只检查从此时到相应端恢复或提前归还时的新增完整行起点，不拼接之前已经开始的半行。每端最多 64 MiB，分块读取，只保留文件名、标记、字节区间、命中数和判定。`evidence` 中 `clear` 表示该区间未见指定行首标记，`observed` 表示命中，`incomplete` 表示日志缺失、无新增、轮转、截断或读回不完整。后两种会让退出码为零的脚本也判为 `failed`。遇到版本变化或原生结果不明时保留 `stale` 或 `review` 的保护。日志观察不替代业务回执，不自行推断故障归属或豁免故意注入的错误。

对有唯一日志且已核实进程和加载域的测试，持票人可在 `status <id>` 的 `editorWaits` 核对各端等待。队列复用归还该端时的 Burst 增量读取，按日志顺序统计符合完整格式的 `[ForcedWait]` 行。每端保留 `count`、`maxElapsedMs` 和前八条 `samples` 的位置、等待点、操作、耗时、请求、细节、资源和线程。跨越准入边界的半行、缺少换行的尾行、轮转或不完整读回均不能提供样本。未返回该字段不能证明没有等待。按行计数，不能把多个线程的时长相加，也不能由等待开始时的身份推断整个区间的归属。此项只作诊断，`watch` 和脚本判定独立保留。

### 其他游戏与图形负载

性能反馈要说明测试时是否同时观察到其他图形负载。过去的可用内存和同队列工单只能描述本机压力，不能识别游戏。由队列在测试脚本派发至退出间取样，覆盖 `census`、普通脚本和联验，不把编译、排队或退出后的恢复耗时算成游戏干扰。只读证据不改变测试、重试、放票、原始报告或性能门槛。

持票人在 `status <id>`、`wait <id>` 和 `cases <id>` 的 `testEnvironment` 查看本次观察。`run` 在标准错误中追加摘要。`cases <id> --load` 的 `observations[].graphicsSignals` 按上次回执至本次回执的区间列出相交信号，包含准备和收尾，不代表某一帧受影响。只把发生重叠的分项列为待对照。区间省略、缺采或旧票无字段时不能推断没有干扰。

- `possible-game` 表示前台属于本次 Editor 以外的进程，Windows 提示独占全屏 Direct3D，或相邻两个采样点的前台进程相同且其单个 3D 引擎占用达到 20%。其他 3D 程序也可能产生这个信号。
- `external-3d` 只观察到本次 Editor 以外的进程有单个 3D 引擎达到 20%。普通全屏、演示模式和切走前台本身都不视为游戏。20% 是帮助阅读的标注线，峰值另列。没有把并行引擎百分比相加。
- `no-signal` 表示已采到的区间没有达到标注条件，`unknown` 表示缺少可判定数据。低负载游戏、仅占 CPU 的程序、未覆盖的时间和其他 GPU 引擎都可能漏掉。项目另起游戏进程而未绑定其 PID 时，登记 `untrackedPlayer(args)`，该次不猜测外部负载。

同一 Windows 观察进程在脚本运行期间随已有心跳采集 `testEnvironment.memory`，无需新增 Editor 请求。用 `editors.client`、`editors.server` 查看入场所绑定进程首次、末次和峰值工作集及私有提交量，单位为 MiB。各端仅统计成功采样，原实例已退出或 PID 被复用时跳过。工作集可能共享物理页，私有提交量包含当前不在内存中的页。仅跟踪初始 Editor，未计入子进程，提前交还的端后续可能已经在做别的工作。不能把首尾差值直接判为泄漏。

`minimum` 记录观察进程测到的最低物理余量及同一时点的 Editor 用量，`systemPagesInput` 记录全机每秒读入页数的峰值、对应区间和未覆盖时长。脚本和恢复阶段的完整低内存样本仍查 `testPhysicalMemory.byPhase`。联验的 `cases <id> --load` 在 `observations[].memoryExtrema` 标出与整轮最低余量或全机读页峰值重叠的分项。缺字段、缺端或缺采都不能推断压力为零。读页可能来自其他进程及映射文件。即使没有外部 3D 信号，也要独立核对内存压力、跨区状态和运行时等待。测试中不触发回收，不为采样阻塞退出。

向用户汇报帧率、卡顿、耗时或强制等待时，同列本次标注、峰值、覆盖缺口和与关键项目重合的区间。观察到其他前台 3D 活动时写明“可能有其他游戏同时运行”，保留功能和性能原判。单次相关性不能证明因果。决定是否回归时优先采用同版、相同负载和采集设置的无同类信号对照。

Windows 读取 [GPU 性能计数器](https://learn.microsoft.com/en-us/windows/win32/api/pdh/nf-pdh-pdhgetformattedcounterarrayw) 和[通知状态](https://learn.microsoft.com/en-us/windows/win32/api/shellapi/ne-shellapi-query_user_notification_state)。采样器只把匿名时段、百分比和全屏信号交给队列，不采集窗口标题、程序名、截图、键鼠或其他进程的命令行。每张测试票最多一个隔离的本机 Python 3 进程，仅用标准库。复用约 2 秒的观察节拍，每次最多一个未完成请求，单批上限 4096 项和 2 MiB，超限或相隔逾 5 秒的读数不作为连续区间。每票最多存 8 个负载区间，另计省略数。只在脚本执行期间观察，未安装解释器、设备不支持、计数器失效或采样器停顿都不应让测试等待。

### 测试期间内存和并发负载

持票人查看已结束或待复核测试的 `testMemory`，可对照准入、脚本派发前、脚本退出和整票归还时的 `admitted`、`armed`、`scriptExit`、`released`。各时点的 `availableMiB` 取系统与进程可用内存的较小值。旧票或未完成的阶段可能缺少读数。

有测试执行时，`list` 的测试行和 `status <票 id>` 的运行票或直接等待票用 `testPhysicalMemory` 显示查询当时的系统可用物理内存 `freeMiB`。低于 `belowMiB`（当前 4096 MiB）时 `low=true`。读数变化不会触发 `--until-progress`，也不会停止测试、回收在用进程或改变验收阈值。

`list` 和 `status` 在编译、重载核验或测试期间显示 `workerObservation`。单票查询也可看直接阻塞自己的任务，按 `seq` 区分。`pressure` 以可用物理内存分级，低于 1 GiB 为 `critical`，1 GiB 到不足 4 GiB 为 `low`，其余为 `normal`，取值失败为 `unknown`。`worker`、`child` 和 `commands` 分别对应队列进程、已登记的子进程和分端编译命令。只检查当前登记的进程号，结果为 `present`、`missing` 或 `unknown`。进程号可能复用，存在不代表任务推进，缺失也不授权接管或放票。`wait` 在例行检查间复用进程读数。即使用例进度未变，进程状态或内存等级有变化也会在约 15 秒的提示周期内显示。

持票人用 `testMemory.physicalMemory`，有分项的测试也可用 `cases <本人票 id> --load` 的 `load.memory.physicalMemory`。看派发前的 `startMiB`、最低值与时刻 `minimumMiB`、`minimumAt`，再对照 `byPhase.script` 和 `byPhase.restoring`。队列在脚本执行和恢复复核期间约每 2 秒采样，阶段边界另采样。沿用编译的 `lowWindows` 分段规则，最多保留 8 段，缺读会断开。汇总在终态或转入复核时随票保存，进程中断可能缺失。采样会漏掉间隔内的低谷。低余量可与等待时间对照，不能据此推断特定进程的占用、换页或卡顿原因。

未登记分项计划的失败脚本若没有其他摘要，队列也会检查本票保留的错误输出。单独的 `Error: [ForcedWait] …` 完整行需紧接调用栈才补显为 `scriptWait`，来源标为 `stderr-tail`。这条记录不能证明是首个等待，也不推测所在端或分项。

脚本在单个角色登记 `[ForcedWait]` 且没有另行登记分项计划时，若以非零退出码结束并判为 `failed`，持票人用 `status <id>` 或 `wait` 查看 `scriptWait`。脚本错误流中第一条完整的 `<分项> [ForcedWait] …` 会排在摘要前面，分项必须匹配本次参数。后续异常和 `evidence` 独立保留。日志无新增只说明对应文件的观察缺口。脚本证据不会改变失败判定、重试资格或解除隔离。

参数为 `<run-id> <tag> <分项>…` 时，只读本票本端 `Logs/Verification/<run-id>/<tag>-<分项>/report.json`。脚本执行期间生成、不超过 1 MiB 的失败报告中，`forcedWait` 与该条等待完全一致才补上 `stage`，标记 `source=stderr+report`。仅有脚本证据时为 `stderr`。旧票只从留存输出里的 `Start <分项>` 和对应的完整错误行恢复线索，标记 `stderr-tail`，无法据此断言是首错。
- 脚本应等待所有子操作，失败返回非零。使用原生任务前通过绑定的 `nativeJob` 记录执行权，原生结果不明保留私有回执并返回 75。嵌套脚本继承原票并核验范围。不能套排、拆开一个 Play 会话或绕开队列直接刷新。手动操作、外部直接写文件、显式导入和文件直读无法被工具强制拦截。
- 查看测试票时先看 `testStage`。队列在允许启动脚本前写入派工记录。下表只描述这条记录，编译、原生任务和 Editor 恢复各有自己的回执。

| `testStage` | 能确认的范围 |
| --- | --- |
| `not-armed` | 还没有脚本派工记录，前置的刷新或编译可能已经执行 |
| `armed` | 已登记派工，尚未记录脚本退出码。实际执行情况待核对，不能仅凭缺少回执重跑 |
| `script-exited` | 已有退出码。仍需检查 `nativePending`、证据、版本和整票终态 |

- `status` 查活动票，`status --recent` 找回自己的票，`wait <id> [秒数]` 取回结果。等待超时或遇到阻塞者处于 `review` 时返回 3，等待票保留原位置。后一种情况看 `blockingReview` 中的测试阶段、原生任务标记和分端编译检查进度，用 `status <blockedBy>` 核对阻塞票。解除阻塞后原工作进程继续排队，仍用原 id 取结果。
- 合并验收后要撤回重复测试，先看 `list` 或 `status <id>` 中本人的 `withdrawTest` 命令。只有登记了测试准备、仍在普通排队、单纯等产物锁或处于 `input-error` 等待输入修正，且本人没有准备子票、未封闭输入、未派工的测试才提供 `withdraw-test <id>`。执行时原子重查，已转为构建者、正在准入或由别人持有就拒绝。不按产品或脚本名猜测重复项，不撤相邻票。锁内等待进程可能在锁归还后才退出，已取消的父票不能新建发布票。
- `cancel <id>` 仅能撤回自己未执行的排队或检查任务。准入基础时限为 30 分钟。自动排队的 `patch`、`compile` 和测试，按本票实际准备时段另计 `admission.preparationMs`，包括等同一份构建和一次获准的准备复查。准备完成重新排队后继续累计前方工作。准备期间的交叠时段不重复计算。
- 排队的 `patch`、`compile`、测试和原生 `automation` 请求按前票实际占用共同端的已确认时段累计 `progressMs`，另对直接受他票复核阻塞的时间 `reviewExcludedMs` 最多补 30 分钟。前票正常结束时按成功或失败回执结算。编辑交还编译、迁移检查点、每端首次确认重载、提前归还和独立用例结果也可分段结算。重叠时间只算一次，不重置已用额度。没有新进展时准入倒计时继续，过期后不追补。原生命令仍须核验输入版本，派工后的调用时限保持不变。固定清单只计清单内用例，动态选择按已声明总数封顶，未报总数时仅认已登记名称。`lastProgress` 为最近贡献票号。轮询、心跳、重复上报、无关端和本人待确认时间不补时。进入复核不会把未确认的执行时间算成进展。等待进程实际观察到复核直接阻塞才开始扣时，归还重叠端或达到上限即停止。
- 本人通过 `review-inputs` 后仍按原号重新核验。若较晚票尚在只读检查，首次封闭前重查可用端和顺位。若对方已经封闭或派工，不抢占。只对回队时已占用共同端的实际阻塞票，按回队后的已确认用时补时。保留本人复核期限和全部版本检查，过期票不恢复。
- 用 `status <id>` 看 `admission.remainingMs`、当前截止时间 `deadline` 和按已确认进展和准备时间计入全部可用复核补时的 `latestDeadline`。两者都会随新进展更新。正常准入倒计时剩余不超过五分钟时，`list` 和 `wait` 提示 `admission-expiring`，倒计时耗尽提示 `admission-expired`。`wait <id> --until-progress` 可带此原因返回 3。先核对原票状态和阻塞者，等待命令退出不撤销票，避免重复提交。
- 普通等待与独占候选遇到占用时用只读查询，复核阻塞关系变化或可能取得使用权时再进事务。独占候选 `begin --exclusive --wait` 和 `begin --migration --wait` 与自动排队共用前票有效进展和直接复核的计时规则。轮询、心跳和无关端的进度不续期，也不延长取票后的写入时限。到号后仍须 60 秒内本人 `take`。`wait <id> [秒数] --through-review` 可继续等到号，不改变领取期限。自动准备测试输入时，仅对当前准备记录绑定的本次子票采用相同等待方式，避免前票进入复核时丢下编译、导出或安装请求。自身复核、取消、期限和人工复核权保持原样。已结束的票不追补。
- 编辑票的可写期限为 30 分钟。迁移从申请检查点或最终编译至重新允许写入期间暂停计时，累计扣除已用编辑时间。各次编译不重置额度。派工中断或超时进入 `review` 时先查 [复核与交接](#对话迁移与超时复核)。只有已核实原进程、原生任务、源码和 Editor 都已停止或恢复，确需按失败结束时才 `resolve <id> --verified`。已交接的票只有现持有人可以结束。保留原原因和已有回执，不清库、不抢占。
- 只有原对话空闲、末轮已中断、最后一条命令就是该次 begin，且发票晚于中断、没有后续操作，才可用 `recover-write <id> <owner摘要> <中断时UTC秒> --verified` 撤销迟到的普通写票。逐项核对原会话与 status。已开始写入的票不适用。接续者重新申请自己的票。
- 测试票等待其他任务时，工作进程约每 5 秒核对一次入口脚本的完整 SHA256，结束等待时再核一次。入口换版或暂时不可读时原票让行，不占 Editor，也不封闭写入。本人用 `status <id>` 查看 `entryReview`。此时 `wait`、`run` 和下方的只读提醒会返回 3 和 `waitReason=entry-review`，`run` 把提示写到标准错误流。
- 若临时改动已撤回，或保存期间短暂不可读，恢复为本票最近一次认可的**完全相同字节**后，新版工作进程在下一次入口检查时自动清除复核并按原顺位重新排队。路径、项目绑定、工作进程身份和有效期都须匹配。不会自动接受不同摘要，也不会重置时限或绕过前置票。已收到退出码 3 时可再次 `wait <id>` 查看结果。旧工作进程可能仍需原申请人核对后确认。
- 若当前入口确实变了，原申请人按 `entryReview.path` 看当前脚本和实际差异，核对本次参数、用例和使用的端。确认可以继续后，在 `deadline` 前使用 `entryReview.confirm` 给出的 `review-entry <id> <queuedSha256> <observedSha256> --verified`，再 `wait <id>`。不可读时没有确认命令。再次保存后摘要不符，须重新查看。不能确认就 `cancel <id>`。不要自动执行回执中的确认命令。
- 只更新本票认可的入口摘要。保留原顺位、时限、参数、端、前置编译和保护清单，按原流程重新准入，不打断已经开跑的票。活动票无法换测试范围。固定同版的 `--retry-cases`、已经派发或已经结束的票不能原位更新。若到准入检查才发现入口变化，仍会 `stale`。本人用 `entryChange` 核对路径和两份摘要，确认后另排。
- 到号后磁盘版本变化导致 `stale` 时，本人用 `status <id>` 或 `wait <id>` 查看 `inputChanges`，`run` 同时在标准错误流显示。编译前后核对不一致记作 `stage=before-test`，测试保持 `not-armed`。此时 `categories` 分列测试入口 `script`、源码与着色器 `sources`、其他受检输入的路径、大小或时间戳 `metadata`。无法区分时标为 `unclassified`。已开测后在恢复阶段核对到的差异记作 `stage=restore`。
- `changes` 按端列项目相对路径和变化类别，包含入口脚本 `script`、源码内容 `content`、大小 `size`、修改时间 `mtime`、新增或移除。字节不变但时间戳改变的受检文件仍会影响版本。常规测试不读取 Git 索引、项目根目录下的 Docs 或 Assets 下的 `.meta`。项目显式使用的 `Tools` 测试入口始终参与核对，直接改动正在执行的脚本会使本轮失效。
- 复用各阶段已有扫描，每次在内存中最多记录 32,768 条、2,097,152 个路径字符，回执只留前 32 项差异。超限查看 `truncated`，路径超过 512 字符标记 `shortened`。只比较该阶段仍持有的端与该测试入口。检查间短暂改变又恢复的输入、实际导入计数和程序集变化可能没有路径明细，原有整票判定仍生效。
- `stale` 的整轮测量不能采信。测试开始与恢复后对照导入和编译计数、入口与普通源码内容、选定路径和时间戳、ScriptAssemblies DLL 内容。仅正常的 Play 域重载可保持有效。共享 JS 客户端的 `vm_auto_editor_play_mode` 每次进场前也复核磁盘版本，变化时在派工前拒绝，退出和清理仍可执行。其他入口依靠整票隔离和收尾检查。`pendingSources` 在运行中尚未判定，收尾发现仅源码部分改变也会作废。DLL 摘要反映编译输出，进程身份及导入、编译计数反映 Editor 会话，无法还原每帧内存或整个工作树。

## Windows 空闲内存

双端冷启动时的 Burst 编译器可能同时占用大量内存，常规编译准入的内存门槛不限制这类子进程。内存吃紧且项目入口支持分端打开时，按队列先开当前所需端，待其稳定后再开另一端。正在冷启动、编译或恢复的进程不按空闲处理。

`memory enable` 为当前本机项目组启用空闲回收，`memory status` 只读查看 `phase`、当前余量、下次符合时间及最近结果（`waiting-queue` 表示有未完成票，`dormant` 表示当前无监测，下次归还自动启动），`memory disable` 停用并撤销未执行的请求。开关绑定本地队列与规范化项目路径，不改全局设置。使用 Windows、PowerShell 7 和当前组的官方 Unity CLI。缺少相应能力时跳过。一个项目或已登记的双端项目共用同一套流程。

队列归还后由单个短时后台进程检查系统可用物理内存。每次归还后观察 15 分钟，冷却期另计。错过观察窗口时等下次归还或重新执行 `memory enable`。连续空闲至少 2 分钟、可用不足 4 GiB 才进入检查。只核对官方 CLI 已确认的本组主 Editor 的直接子进程。用项目路径、父子启动时间、映像、导入工作进程参数或 Burst 服务的缓存路径核对归属。仅选择至少 256 MiB 且连续 6 秒未见读写、CPU 用时不超过 50 毫秒的候选。优先处理闲置导入进程。候选保留到最后一次核验，在复查期间忙起来的进程直接跳过，其他候选仍可参与本轮最多两次的回收。主 Editor、其他项目、普通 dotnet、活动的编译或导入进程均不处理。有等待 Editor 的请求、持票写入、编译、导出、发布或人工复核时整组跳过。仅当剩余测试都已让出 Editor，且都在上报分片总数的离线构建中或等待同一端同一产品时，允许检查。`active` 仍包含这些票，`offlinePreparations` 单独计数。`blockedBy` 最多列出四张仍影响空闲判定的票号和状态。首次取得分片进度或加入同一构建时可启动观察。回收前再次核对票、构建、进程及空闲状态。双端每次共用一次有数量上限的进程查询，各自匹配父进程、启动时间与项目。发出请求前和收到许可后均用原进程句柄复查 CPU 和读写计数，活动变化就跳过，记为 `worker-changed`。新任务、发布或构建结束都会撤销未发出的操作。不会回收离线编译器的工作集。Play 端本身也跳过，只有已登记且核实空闲的监听允许另一端继续检查。监测不申领测试票，正常任务不等回收。

只请求 Windows 回收可分页的工作集。进程、已分配内存和磁盘内容保留。工作集减少量包含共享页，实际可用内存变化需另看系统读数。下次用到已回收的页可能需要重新读入。每轮最多处理两个后台进程，恢复到门槛就停止。确实找到候选、但全部未通过静默采样且没有发过回收许可时，在原观察窗口内最多再等两分钟，压力持续且组内活动未变才重新验身和采样一次。`observedWorkers`、`quietWorkers` 是本次首轮观测数与最终候选数，`recheckedAfter` 标明上次没有静默候选的观测时间。没有合格进程、身份不明或已发许可时不凭此重试。派发后至少间隔 30 分钟，避免反复换页。无需运行常驻服务。`last.workers` 区分 Windows 返回的 `trimmed`、`rejected` 和结果不明的 `unconfirmed`，`beforeMiB` 与 `afterMiB` 只计该进程的工作集。`freeBeforeMiB` 与 `freeAfterMiB` 记录系统读数，可能受到其他程序影响。

### Static Cost Ledger

按一组最多两个角色、每端最多 32 个指定映像的直接子进程计。每次检查至多 4 次官方状态核对、3 次进程采样，合计最多 192 个子进程记录，超过上限跳过。连续空闲期间含一次复查最多共 6 次进程采样。各样本只保留身份、时间、I/O 计数和工作集，命令行仅在本机匹配，不回传。单个辅助进程、一个空闲计时器、最多两次系统调用。队列库只存一个策略和最近一次摘要。Unity 主线程只接受原有只读检查，进程采样和系统调用均在外部进行。检查期间不持有数据库事务或占用 Editor。判定为 pass，系统调度、WMI、分页及官方 CLI 延迟不提供硬时限保证。

## 排序和开销

当一张票已经同时占有两个 Editor，且两端都要求编译时，普通编译、测试前编译、独占写入收尾和迁移都分别派发两条官方命令。先完成的一端立即记录结果，两个结果按登记顺序返回。只有所有必要编译通过并确认 Editor 稳定，才能启动测试或交还执行权。每端独立计时，普通编译错误仍收集另一端的诊断。编译命令超时、断连或工作进程中断时保留原票供核查，禁止重放。恢复会同时核对工作进程、测试脚本与两端编译进程。

双端默认并行。客户端和服务端各自读取本端刷新基线，哪一端就绪就立即派发本端的 `recompile`。另一端仍在读基线、编译、重载或核对回执时也能派发。物理内存余量、历史低点、离线进程预留量和逻辑处理器数都不会让双端编译改为串行。系统自行管理虚拟内存，队列不调整分页文件。内存紧张时仍可能发生换页或分配失败。

- 仅当项目目录嵌套、`Library`、`Library/Bee` 或 `Temp` 使用目录链接，或显式设置 `UNITY_QUEUE_SERIAL_COMPILE=1` 时串行。若已发现先发命令结果不明，停止尚未派发的写操作。已经派发的两端分别等到结果明确，无法确认时进入复核。
- 用 `compilers[].timing.admission` 查派发策略。`mode` 为 `first`、`parallel` 或 `serial`，串行原因记在 `reason`。`sinceAdmissionMs` 包含本端预检。实际重叠时间按各自的 `cliStartedAt` 和 `cliExitedAt` 判断。`availableMiB` 和 `dispatchMiB` 分别记录双端准入和本端派发时的系统与进程可用内存较小值。读数不可用时为 `null`，不推断系统提交余量。换版前已经派工的工作进程按原策略完成，旧回执仍会显示当时的内存等待。
- 迁移检查点和修复后的最终编译复用同一派发方式。输入未变的一端也由 Unity 判断能否增量复用。只有两端都通过实例、输入、重载和稳定状态核验后才归还。原生打包和离线构建有各自的资源预算。

`list` 显示正在执行的 `compilation`。`status <id>` 查看本票 `compilation` 或直接挡住本票的 `blockingCompilation`。`seq` 为执行票号，`steps` 只列仍在工作的端。`confirming` 核对矛盾的编译回执，`verifying` 核对首次稳定状态，`rechecking` 表示此前已稳定、正在与对端共同复核。首次复核期间，`steps[].postCliElapsedMs` 从编译进程退出开始累计，`probes` 是本端发起的状态查询次数。`reloadStage` 取工作进程最近上报的标记。`server_start` 表示观察到 Pipeline 服务重启，`domain`、`refresh`、`unloading`、`unloaded` 分别对应域计时、强制刷新汇总、卸载开始和结束。这些标记不能证明 Editor 已就绪。`freePhysicalMiB` 和 `wait` 的 `physical-free` 是查询时的物理余量。低于 1024 MiB 标为 `critical`，低于 4096 MiB 标为 `low`。读取进度不会发起 Unity 查询。

排查离线构建时用只读的 `plan-offline <活动数> <待启动数> <每进程估算MiB>`。它只返回当前预算下的 `wouldGrant`，不预留内存。已在构建或等同一产物时也可以看 `status` 的 `preparation.lastOffline`。其中 `at` 是实际构建进程上一次采样的时间，`active`、`remaining` 是当时的活动数和待启动数。拒绝扩容时，`editor-busy` 表示编译或重载核验仍占用资源，`memory` 表示可用内存不足。`freeMiB` 已扣除临时预留的 `pendingMiB`，`requiredFreeMiB` 和 `shortfallMiB` 表示新增一个进程需要的余量与缺口。连续同一原因阻塞时约每 10 秒更新一次，停止请求扩容后保留最后一次采样时间。采样不计为构建进度，也不证明产物可用。相同条件下无需更新记录的拒绝走只读查询。增加并发前仍在写事务内重新核对余量和预留。

`list` 和 `status` 的等待原因会标出同产物的唯一在建票、已报告的进度和最近 15 秒内的扩容限制。例如 `1 active, 3 pending` 指一份构建的分片数。门槛针对新增进程。等同一产物的请求仍须在取得构建锁后重验输入和产物。仅预算读数变化时，`wait` 在定时输出中更新余量和缺口，不将其计为工作进展。

`lastOffline.window` 用于判断已有分片工作期间，为什么不能增开进程。相邻两次留存的观测相隔不足 15 秒、分片数和单进程估算一致且原因相同时，间隔计入仅内存不足的 `memoryMs`、仅 Editor 忙的 `editorMs`、同时受限的 `bothMs` 或余量不明的 `unknownMs`，互不重复。原因切换的间隔不计。新获准、分片变化或采样断开时开始新一轮统计。观察跨度不是构建停顿时长，不用它推算节省时间。

离线编译器在启动进程前用同一入口 `admit-offline <活动数> <待启动数> <每进程估算MiB>` 取得本次新增数 `grant`。适用于最多 4 个分片的作业。每个构建保留一个推进名额，Editor 编译期间不扩容。成功返回 `completed` 后，首次稳定核验仍在进行时也不扩容。已核验后的双端共同复核、单纯等待 `up_to_date` 后的稳定读数不会单独延长限制。允许扩容时只用 5 GiB 以上的余量。最近 5 至 6 秒获准启动的估算量会从同组可用内存中暂扣，之后按系统实时余量计算。此操作不创建 Editor 票、不回收别人的票、不停止现有进程。阈值只用于启动决策，不能保证覆盖 Unity、Tundra 或原生编译器的峰值。

同端按对话轮转。每次实际归还 Editor 后，把该对话在此端未开始的请求放到当时其他对话之后。同一对话同端保留提交顺序。单次探测、未开始就取消、准备子步骤和同批编译的跟随票不另计一轮。顺位和归还在同一笔事务内更新。执行中的测试、编译和编辑继续到安全归还，轮转不限定单张票的耗时。

只选当前能执行的请求。某端忙时，需要两端的票不预留空闲端，两个独立单端请求可同时获准。新读者不能越过已排队的写入。唯一例外是[独立原子测试](#按需派发原子测试)已轮到，但另一个对话的独占编辑或迁移申请仍排在它自己的普通测试后面。只有申请和旧测试在同一次归还中排到后面、原子项按到号输入执行且顺位更早、没有补丁、其他写入或版本约束挡路时，才让原子项先取得这次机会。原对话内部顺序和写入顺序保持不变。后来的写入不能越过锁定整版的验证或已排队的编译。已封闭的写入窗口、准备子步骤继承的顺位、隔离请求和缺少轮转信息的旧票保留原顺序。进程唤醒顺序不决定执行权，`list` 和 `status` 显示实际阻挡票。

`--after-patch` 保护原补丁的文件及元数据，其他输入在派发时确定。若一次独立补丁发布很快结束，另一对话已轮到的独立补丁仍可在验证前发布，两者可共用接下来的一次编译。前提是它在第一笔开始写入的事务中已入队，当前工作进程就绪、范围未扩大、文件互不重叠，且每个相关验证都能确认原补丁的独立发布和回执。缺少凭据时按原顺序执行。不等新补丁，不跨越已封闭的窗口，也不打断已开始的验证。

本机队列用 [SQLite 回滚日志的移除](https://www.sqlite.org/atomiccommit.html#deleting_the_rollback_journal)提示其他进程重新读取状态。等待方先订阅再核对，只在确实轮到自己、收到补丁邀请或目标状态变化时提前重试。领取仍要经过原事务。[文件通知](https://nodejs.org/docs/latest-v24.x/api/fs.html#caveats)可能缺失，保留原有定时复查。排队时通常每 500 毫秒核对直接阻塞者，入队和状态检查仍能回收其他失联票。持续占用、进程暂停、磁盘阻塞或官方 CLI 停滞时没有墙钟保证。

每端单次编译给 CLI 10 分钟。重载时若本次编译明确零错误但原生失败标志仍在，须看到同一实例新增一次编译和域重载，再查 `script recompile_status`。只有 completed 且两项失败标志和错误列表全部清空才放行。CLI 本地校验明确未派发可直接失败，已派发、已有回执或结果未知仍先查原任务。

按提交时版本执行的独立导出和自动化写操作只绑定所选 Editor 的输入，宜在同范围的写票结束后提交。前段摘要含入口和选定配置，后段含普通源码。任何一段改变都会拒绝采用旧请求。独立普通自动化排队时，同端早先的写票成功归还后即可检查源码，不必等正在使用 Editor 的编译或测试结束。每组已归还的写票只查一次。读取期间若又有写入，舍弃这次观察。只有配置和入口不变、源码已变、写票清单仍一致且原票未派发时，才提前退回原票。没有变化或读不到时仍走完整准入检查。编译和常规测试按到号时的项目输入执行，测试入口须与原申请人最近一次明确确认的摘要一致。

提交前可用 `plan inputs <范围>` 只读查看所有尚未结束的源码写票。它与后继验收使用同一份写票分类，按排队顺序列出编号、类型和重叠端，不启动 Editor、不计算项目摘要。独立自动化默认拒绝同端待写入。`plan automation <命令> <JSON> [秒] [回执]` 同时看写票和已登记的空间预算。`--if-no-writers` 仍可显式要求这项检查。扫描前和插入票据的事务内各核对一次。有重叠的编辑、迁移、补丁或普通写票时直接退出，不占队位、不派工。等待已知写入结束后重新确认输入再提交。其他端的独立写入和前面的纯测试不触发拦截。此检查不锁定后续版本，也不涵盖外部改写。确定接受失效风险时用 `submit --allow-pending-writers automation …`（`run` 同样适用），到号仍须精确匹配。

每端常规容量 16 张活动票，双端各计一张。若一端全是双端票，仍可接纳该端一张独立请求。若同一对话占满常规和准备额度，另一对话有一个加入轮转的位置。扩容本身不授予执行权。每组保留最近 64 条终态，仍有依赖的记录另行保留。单票参数 16 KiB，最多关联 32 个运行目录。结果和错误各留最多 65,536 和 32,768 字符，长编译结果保留每端判定、统计和诊断样本。每次扫描选中项目的 Assets、Packages、ProjectSettings，每次不超过 524,288 个目录项、128,000,000 个路径字符、深度 64，入口脚本限制 2 MiB。每次测试版本检查使用 1 MiB 缓冲区分块读取普通源码与 Library/ScriptAssemblies 下最多 8192 个 DLL，两类各限 1 GiB。版本检查不遍历其他 Library 数据、Logs 或 Git 历史。离线自测用 `node --test scripts/editor-queue.test.mjs scripts/queue-throughput.test.mjs scripts/selection.test.mjs scripts/file-sections.test.mjs scripts/publication.test.mjs scripts/unity-cli-client.test.mjs scripts/worker-inputs.test.mjs scripts/shared-files.test.mjs scripts/compiler-errors.test.mjs scripts/review-handoff.test.mjs scripts/idle-memory.test.mjs`。

## 按需派发原子测试

项目选择器用 `planSelection` 按已登记脚本拆成单项，提交组合时封存每项执行约定和入口摘要。队列只存摘要、位置、资源需求和运行编号。组合不占 Editor。按 Editor 范围、Play 需求和空间类型分别补票，同一对话同类请求已有一张普通候补时暂缓新增。执行、票外准备和结果处理可与后续申请重叠。容量不足不丢单，归还或让出后唤醒。发票时重新核对容量和原始收尾依赖，单票沿用常规预检、轮转、编译、验证和恢复。

- 用 `selections` 读本人尚在派发或仍有活动票的组合。本人票的 `list` 和 `status` 标出 `selection.id`、从零开始的 `position`。各项可能跨对话穿插，不能按连续票号推断归属。
- 项目可在 `actions.script.playSession` 为已审查的单项返回相同的 Play 环境标识。同组、同端、同一空间类别、无前置写票且未指定 `--fresh` 的相邻候选，才可能共用当前票。最多连续 4 项。不会为凑批等待，也不会预占余下项。另一项工作能在本票归还后接手时，在当前原生操作结算和必要恢复后交还。不能打断在途 Job。
- 派发器用 `selectionRoom(lane,control)` 检查候补。运行脚本只能用 `nextPlayCase(db)` 预览下一项，逐项调用 `reportCase`，在无在途原生操作、前项通过并完成环境复查后，才以 `nextPlayCase(db,offer,args)` 申请接手。队列同一事务核对持有者、请求摘要、顺位与取消状态。返回 `false` 时不要创建产物。停止接手时调用 `finishPlayCases(db)`，立即恢复环境。其余项目独立排队。
- 同一票内的每个位置仍有自己的运行编号、原始报告和重试判据。脚本的最终 JSON 按接手顺序列 `planned` 与带 `key/run/passed` 的 `reports`。完整匹配且确认版本及恢复后才承认逐项结果。票外发布可按运行编号核对产物，并返回 `{failed:[用例名]}`。中断或身份不明时不得从同票其他项推断成功。
- 组合位置与票号一起提交。控制进程中断后只恢复未发位置，已发票仍由原工作进程负责。取消待发项不干预已发票。活动组合和未发项的已分配目录受 `check-cleanup` 保护。
- 结算时保留逐项摘要，最近 64 张票以外也能核对执行、恢复、结果处理和复用来源。组合发票结束满 30 天且没有活动票后，后续登记可回收该组摘要。项目仍需按运行编号和用例核对原始结果。仅结果处理失败不构成重测理由。
- `waitSelection` 监听指定位置的队列变化，到齐、需复核、调度进程中断或超时即返回。读取摘要和产物不占 Editor。不同端分别比较实测版本，不能把跨版本的通过项相加作为同版整批验收。

## 复用单项检查

仅对项目用 `reuseCase` 登记的确定性单端 Edit 检查启用。每票一个用例，排除 Play、性能、采集、配置修改、绑定写票、局部重试及提前释放。两种命中都只返回判定引用。本人用 `status <id>` 看 `reusedTest.sourceSeq`、`key`、`confirmedAt` 和 `method`。不复制原票的私有输出，也不生成本次脚本回执。

- `same-pass` 用于已就绪的相邻同项请求。与普通编译一样，轮转后的执行者可能比等待者票号更大。实际执行前、完成时两次核对，期间未遇到其他工作且执行票完整通过才一同结算。后来提交的票不加入本批。
- `same-load` 在准入封闭写入后、编译前核对项目与入口、工作进程加载的模块、参数、源码与资源版本、Editor 实例与场景、导入和编译计数、域及程序集。只看相同输入最近一次真实执行。摘要、单项判定、退出、恢复或原票记录不完整就实跑。命中时跳过重复编译和脚本执行。入口换版复核后重新识别输入，来源记录淘汰后不能继续复用。
- 要新产物时使用 `submit verify <编译角色> --fresh script …` 或前台 `run verify …`。同时指定等待监听时先写 `--wait-for-edit` 再写 `--fresh`。

## 测试前置准备

`plan verify` 离线列出 `preflight.storage`、`conflicts` 和 `listenerHints`。历史监听记录只作线索。项目可以用 `preflightListeners` 登记可监听端。需要该端处于 Edit 且无人占用时，即使没有历史记录，提交也会做一次实时只读核查。仅在确认空闲监听冲突且该端仍未被占用时拒绝提交。状态不明时留给准入核验。提交后才确认空闲监听冲突时，默认结束尚未派工的验证，按需用 `--wait-for-edit` 明确等待。队列不会代停监听或缩小编译范围。

已登记的空间预算在提交前核算。任务在实际写入前自行核查空间时，项目可登记 `checksStorageAtUse`。入口和预算与提交时一致就跳过工作进程的重复扫描。缺少相符的预检记录时在申请 Editor 前检查，可以与前票并行，等待预算时仍可取消。写入前的实时核对始终保留。报告中用于补充失败阶段的文件读取在归还之后执行，原始错误先随终态保存。

### 归还后处理结果

登记了 `actions.script.afterEditor` 的 Node 测试可以交接一个至多 256 KiB 的本次运行文件清单。只交接不依赖 Editor 的工作。脚本退出、回执、恢复、日志、输入和程序集核对仍在原票内完成。原生作业未决或恢复未确认时不能提前放行。

- `state=processing`、`editors=none` 时，其他请求可以使用已归还的端，原运行目录继续受保护。`wait` 等到文件处理也结束才给出终态。`resultProcessing` 分别列出归还时间、处理时长和处理结果。
- 脚本失败不会因文件处理成功而通过。处理失败或进程丢失将整票标为失败，保留原始判定和脚本退出码，检查原票错误即可。该阶段没有重启或接管 Editor 的权限。

项目可给 `createEditorQueue` 登记 `prepareTest: {check, prepare}`，只作用于测试。两个函数都可异步，接收 `{spec, projects, editors}`。其中 `editors` 是本次占用的角色名数组。`check` 只能只读核对构建输入、版本和正式输出。通过或无需准备时返回布尔值 `true`。不满足时返回 `false`，也可返回 `{ready:false,issues:[{side:'client',product:'Renderer',reason:'inputs-changed'}]}`。最多 64 项，角色必须在本次占用范围内。产物和原因各用 1 至 48 个英文字母、数字、点、下划线或短横线，首字符为英文字母或数字。不要传完整路径、日志或参数。

只在进入 Play 时使用的产物可登记为 `prepareTest.playProduct`。项目在 `check` 和 `prepare` 里按 `spec.playMask` 选择产物，在所有进场入口登记 `play`，包括同一文件的 `script` 调法。启用后，未登记的脚本通过共享 CLI 请求进入 Play 会在派发前被拒绝，停止和清理不受影响。

等待准备的 Play 票让出普通队位。按占用端各让出一个，每端最多 16 个，不能用来追加新的普通 Play 申请。独立准备的子票按对应端计算额外容量，等待 Play 产物时还保留一个发布申请位置。仅缺所登记的 Play 产物时，队列按本次编译范围检查空闲端。若有写入回执确认的 C# 改动仍未编译，可单独排一次编译。每端同时最多一张这类编译票，按正常顺序执行，不合并后来的补丁。用 `preparation.scriptCompiles` 查进度。派发前原准备结束或其他编译已处理改动时，取消多余的编译。测试恢复后仍按原策略核对输入和编译。

按实际目的选入口。下表中的 `<测试>` 可以是 `script Tools/Check.mjs <参数>` 或已登记的验证动作。

| 目的 | 命令和时机 | 版本与准备 |
| --- | --- | --- |
| 验证当前工作区 | 本人写票成功结束后用 `submit script Tools/Check.mjs <参数>` | 普通测试到号再准备，按实际空闲端编译。需要指定重编端时，在没有重叠的本人写票时用 `submit verify <编译角色> <测试>` |
| 只接受本次编辑的准确版本 | 本人最终编译或监听恢复期间用 `submit verify <编译角色> <测试>` | 自动绑定为精确后继。只复核，不自行准备新版本 |
| 接受后续独立改动，保护指定文件 | 仍持票时用 `finish <id> compile --submit-verify <编译角色> --follow-latest <测试>`，已在收尾时用 `submit verify <编译角色> --follow-latest <id> <测试>` | 从标准输入传[保护清单](#指定待验证的改动跟随最新稳定输入)。只有清单保护且明确重编的端可跟随，其他共同端仍要求精确匹配 |

项目可启用 `prepareTest.preview=true`。精确后继入队前只读检查，已知产品 `inputs-changed` 时直接指出失效端和产品，不占队位。合并提交 `finish <id> compile --submit-verify` 时，单独的 `playProduct` 过期只提示，照常发起最终编译。精确后继到号仍缺产物时返回 `stale`。若合并提交被其他产物拦截，原票仍为 `held`，须改用上述跟随流程，或先单独 `finish <id> compile` 并等成功。若另有任务将提供**同版**产物，可在编译角色后加 `--queue-exact` 明确保留精确预排，到号只核对一次，不等待产品、更换版本或补做构建。无本人的对应收尾票时拒绝此选项。

预检只用于选择路线，不能证明可以开测。异步预检迟迟不返回（2.5 秒）或读取失败时仍在准入时复查。预检期间收尾票结束或被替换时停止提交，先查原结果。跟随验证优先登记保护清单，排好后再提示当时是否符合准备条件。

普通测试先提交再准备。用 `submit` 取得票号，用 `status <id>` 或 `wait <id>` 查看进度。到号后，工作进程检查入口和前置条件。需要准备时先解除写入封闭，原票转为 `waiting`，不占用 Editor。独立准备返回后按原序号恢复排队，已获准的其他任务先完成。准备期间可撤回原票。撤回或进程失联不会重启测试，也不会终止已经单独派工的导出或发布。检查仍在运行的子票后再处理现场。

- 到号后确认缺项时，**同一对话为该产物单独排的必要子票**可沿用原测试顺位。队列按准入时的 `issues` 核对产品和角色。构建器先报告 `building`，派编译和已登记的导出操作，然后离线构建，报告 `publishing` 后用 `begin <scope> --exclusive --wait` 发布。各产品每端的编译、工具操作和独占发布分别最多继承一次。登记了 `exportProduct` 的单端编译导出合票须匹配原产品和角色，同时占用编译及工具操作两次额度。先前已用过任一额度时，合票按自身编号排队。直接用 `run` 调用 `prepare:true` 的操作在只有一个明确产品时也能关联。匿名缺项、越出产品端范围、重复步骤、普通补丁和迁移均无优先权。子票保留原编号、实际范围、授权与版本检查。
- 后票只读检查结束、首次封闭写入口前，队列再比较一次顺位。已登记的准备子票、完成准备并回队的原测试和在本次检查期间已完成输入复核的早票，只要所需端都能取得，就按原测试序号参与排序。多个测试共用同一次构建时，先返回的等待者仍须给此时已回队的更早测试让位。让位后保留票号、原时限和版本条件，到号重新检查。已封闭、已发领取通知、已派工或待复核的任务不让位。仅发布成功尚未回队、等待构建锁、离线生成、入口待审或单端受阻时，不为原测试预留空闲端。同一对话在准备期间新排的编辑或迁移仍在 `queued` 且未封闭写入、未领取时，原测试的必要步骤可继续按原顺位登记。若同一对话后来的写票已在最终编译或恢复监听，原测试可以登记首张准备编译票，也可以在已报告 `publishing` 后登记首张独占发布票，仅限准入时已列出的产品和端。写票归还后才能派发，退回修复或进入复核时继续等。此例外不适用于检查点、导出或重复发布。每个产品、步骤和端只给一次，不能用来追加普通任务或越过正在检查、已派工或已持有的编辑票。原票取消、退出准备或改关联后，未执行的旧子票按自身编号排队。原票的 `preparation.ticket` 显示子票 `seq`、排队时的 `orderSeq` 和直接阻塞者 `blockedBySeq`。子票的 `preparationForSeq` 和等待者的 `blockingPreparationForSeq` 标明顺位来源。正常结束的准备工作按沿用的顺位给后方重叠端补时，`lastCompleted` 仍记实际完成的子票号。
- 普通测试默认只准备一次。绑定精确版本的后继测试不自动重做。只有显式 `--follow-latest`、保护项和精确端核对通过、每个缺项都是 `inputs-changed` 且所属端均在保护范围和本轮重编范围内，后继才可自动准备一次。匿名失败、缺失文件、回执或导入配置异常照常拦截。已经开始测试编译的票不再准备。
- `prepare` 额外收到 `env`、`run`、`issues` 和 `report`。跟随新版时，准备范围收窄至需重建的端。已有独立准备命令时，把 `env` 传给子进程。此环境移除 Editor 执行票据、权限和测试版本，并标记禁止递归测试。`UNITY_QUEUE_PREPARATION_ID` 仅用于关联，跟随新版时 `UNITY_QUEUE_PREPARATION_INPUTS` 是允许重做的缺项 JSON 数组。取得同产物构建锁后再检查，已就绪直接返回，遇到清单以外的变化停止。导出和独占发布分别申请票，离线生成不持票。不可在已持票脚本中再申请票、调用测试或停止 Play。
- 离线构建器在编译期间重新计算输入摘要，发现变化时用 `report('building-changed', product, observed, total)` 报告，可附与 `building` 相同的计划计数。构建者的 `progress.inputsChanged` 与等待者的 `relatedBuild.inputsChanged` 会提前提示。计数未变时不刷新进度时间，阶段、顺位和内存保护不变。列表和详情都取同一构建者报告的计数。比对 `list` 的 `preparation.updated` 与 `status <id>` 的 `preparation.relatedBuild.updated`（构建者用 `preparation.progress.updated`）确认是否同一时刻。时间戳和 `countAgeMs` 对应上次计数变化，预算轮询不会重置。存在计划时，`countBasis=compilation` 表示只计实编，`scheduled` 包括发给编译进程的复用阶段。再次核对摘要一致后报告普通 `building` 可撤下提示。发布仍须重新核对输入。
- 调用 `report('waiting', product)`、`report('building', product, observed, total)` 或 `report('publishing', product)` 报告阶段。独立进程可带上述环境运行同一队列入口 `_preparation building <product> <observed> <total>`，等待和发布阶段只传阶段与产品。计数可省略，提供时用不超过九位的非负整数。`building` 可在两个计数后附加 `original compile cacheHits shared`，即原总量、计划编译数、缓存命中数和重复输入共享数。后三项之和必须等于原总量。`progress.plan` 和 `relatedBuild.plan` 只说明计划，`observed/total` 是已观察到的处理进度，可能含复用项。`preparation` 显示阶段、累计毫秒、缺项、最近关联票和已报告进度。同端同产品只有一张活动构建或发布票时，等待者可见 `relatedBuild`，有在途关联步骤时看 `relatedStep` 的票号、状态、顺位和前方阻塞票。若没有关联构建，只有一个已登记的同端同产品独立导出在途，显示 `builder=independent-candidate` 和 `possibleExport`。这条线索不证明锁归属，也不改变顺位。没有可见进度或有多个候选时显示 `builder=unreported` 或 `ambiguous`。原测试撤销后，离线进程可能仍持有产品锁。相同产品名不能证明同一输入，拿锁后仍须复核本地回执。构建者失去派工资格时，项目工具可留存一份有界、已校验的中间结果，交给下次独立核验。不得借用原票身份或根据进度发布。
- `list` 提供简明阶段和计数。`status` 另列 `countAgeMs`，表示最近一次不同计数距今多久。长等期间 `wait` 约每 15 秒提示准备时长、最近计数变化和仍新鲜的扩容限制跨度，计数不动不代表进程已挂起。

也可登记 `actions.publishLibrary = {file:'Build/Publish.ps1', scope:'client', prepare:true}` 后，在 `prepare` 中用 `await run('publishLibrary', [])`。独立发布票在所需端稳定 Edit 且先前测试、写入都归还后执行。发布脚本先复核版本，其他对话已发布同版就直接成功退出。只在票内替换正式输入。

若关联的构建子票在**派发前**只因源码版本改变而 `stale`，可免一次手工重投。仅适用于 `building` 阶段已登记产品、尚未报告分片进度且准备原因均为 `inputs-changed` 的票。子票返回退出码 75 及 `stage=source-changed-before-dispatch`、`parent`、`dispatched=false`。构建器须先核对所属准备票和回执，终止本次准备并释放构建锁后，才向队列传回数值 `error.code=75`。队列同时查验子票身份、未派工状态和退出码。单凭错误文本或退出码不能重试。

准备子进程最终检查失败时，可在标准输出单独返回 `{"queuePrerequisites":{"ready":false,"issues":[...]}}` 并以非零状态退出。沿用 `check` 的端、产品和原因校验。原票的 `preparation.issues` 保留初始缺项，`prerequisites.issues` 给出最后阻塞项。详细输入路径只给原持票人。无有效明细时保留原始错误，不追加扫描。

独立构建可把注册的非测试 Edit 操作与编译合在一张票。为操作声明 `verify:true`，用 `submit verify <角色> <操作> ...` 提交，再用 `wait <id>` 读取原票。先核对输入，随后在同票内编译、等重载、复查版本再派发操作。建议到操作真正启动才分配输出目录。只因源码变动在派发前终止时，退出码仍为 1，`output` 的 JSON 含 `stage=source-changed-before-dispatch`、`ticket`、`seq` 和 `dispatched=false`。只接受本人原票的终态 `stale`，核对编号、顺序号、操作、范围和 `startedAt=null`。构建器须重新核实自身依赖，限次回队尾。脚本自己打印的同名内容、编译失败、已派发或结果不明均不授权重放。

单端固定范围的专用导出操作还可声明 `exportProduct: {name, matches(args)}`，用只读同步函数核对提交时绑定的全部产品依赖。仅在同端 `verify` 还未派发、只有源码摘要变化且依赖核对明确返回 `true` 时，原票在当前顺位绑定新版本。持票人的 `exportRecheck` 记录产品名及 `submitted`、`admitted` 两个版本。仍须通过本票编译、域重载核验、依赖复查及全版本核对。项目导出器在创建输出前再查原始依赖，接收成功回执时核对原票、版本和已复核的编译结果。通用自动化、测试、跨端操作和监听复用不适用。

原票按原顺位重新核对入口、前票、保护项和精确端。若已有同版成品则复用，否则只可为原产品和原因再准备一次。查看 `preparation.recheck` 中原导出子票的编号及耗时。再次发生同类变化则以 `stale` 结束。已经派工、回执不明、真正编译失败或发布异常均不自动重放。

准备返回后，原票重新确认 Editor 状态并封闭写入，按原保护清单、原入口、原最终编译和完整测试范围复核。编译后进场前再次检查。仍失效时按 `stale` 退回，在本人详细回执的 `prerequisites.issues` 查完整清单。`prerequisites.stage` 区分到号时的 `admission`、准备期间的 `preparation` 和编译后的 `before-test`。源码冲突同时保留在 `protectedChanges`。构建器抛错时为 `failed`。最近子票编译成功只说明脚本已编译，发布申请被拒时先核对本人的在途写票或复核票，再查看本人回执 `errors` 末尾的导出、构建或发布错误，核清保护项后再重投。`plan` 不做准备。

项目准备器可以用 `input-error` 表示同版输入已被编译器明确拒绝，正在等待修正。期间应先归还产品锁，不占用 Editor。修正后仍走正常编译、发布和测试准入，等待本身不能证明新版本可用。对已登记的编译导出操作，准备器可用 `editorQueue.preparationCompilerIssue(原票编号, 操作名)` 读取最近的同端 C# 失败提示。仅在本人准备范围匹配、写票或该导出确实编译失败且已完成编辑器复核时返回 `{seq, until, current}`。归还产品锁后调用 `current()` 核对进程存活、最新通知和完整输入，只有仍命中才等待，最长至原错误产生后两分钟。没有提示或输入改变时按正常路径申请编译。

项目可选的同步只读函数 `prepareTest.diagnose({errors,issues})` 只能解析留存的脱敏错误，返回首错的 `stage, side, product, path, line, column, code, message`，可附 `endColumn, workspace, log`。二进制校验中的容量错误可用 `program, target, field, capacity, limit` 代替源码位置，容量必须确实超过上限。路径用相对路径，日志相对工作目录。只有原申请人的失败票详情显示 `preparation.failure`，原子票和原错误照常保留。如果还没有产品进度或子票，首行能明确识别的脚本符号错误会出现在原申请人的 `preparation.startupError`。无法解析时用 `wait <id> 0` 查看本人 `errors`。该函数不参与排队、撤销、放行或重试。

`check` 可在 `inputs-changed` 项附 `baseline: 'verified'` 和 `inputs: [{path,change}]`。路径相对该端项目，变化用 `added`、`changed` 或 `removed`，缺少逐文件依据时只给 `baseline: 'unavailable'`。本人详细回执的 `prerequisites.issues` 最多列 64 个变化，`omitted` 记录省略数。准备失败时，`inputs-changed` 描述的是最初检查与已安装产物的差异。要判断构建期间是否又有变动，应核对本次导出的摘要、后续步骤和本人 `errors`。路径取检查时的快照，`claims` 为查询时仍有效的文件登记，不据此认定实际修改人。公共状态与构建允许清单只用端、产品和原因码，逐文件明细不参与授权。

## 对话迁移与超时复核

对话换了 ID，原票、文件登记和分段请求仍认原持有人。不能根据同一目录、标题、任务名或空闲时长推断接手关系。原对话仍可正常工作时由它完成当前批次。迁移前先查 `reviews`、`holds` 和 `files`。能先结束写入就先结束，告知接手者当前票 ID、原对话 UUID、要移交的任务标签和仍需复核的内容。只移交协调记录，不发送原生凭据。

### 接手已中断的普通写票

原对话取得普通写票后中断且写票超时进入复核时，接手对话先查 `reviews` 和 `status <id>`。只在 `reviewBy=verified-successor` 时按 `recovery.ifVerified` 继续。核实原任务已经停写、关联工作均已结束、没有其他人在操作该端。使用 `resolve <id> --verified`，无需唤醒原对话。队列依据本机对话终态、写入授权、进程和任务记录，在实际检查 Editor 前后复核。身份不明、终态早于授权、检查时对话恢复或仍有任务时保留复核。只按失败结束旧票，保留源码和原始原因。接手人用 `files check` 核对工作区和登记，另取写票和验证票。不能据此接手运行中的任务、监听、编译、测试、离线维护或 Git 发布。

### 定位复核阻塞与本地提醒

- `reviews` 用本地只读快照列出复核票、本人是否持票、直接等待者、监听阶段、进程存活迹象和原生任务标记。遇到阻塞时，等待者的 `blockingReview` 也有这些状态和编译进度。新票记录实际转入复核的时间 `entered`。旧票没有可靠记录时 `ageMs=null`，不能用开工时间或原定复核时刻冒充实际进入时间。
- 进入复核达到五分钟尚未确认时显示 `long-review`。本人在 `status`、`files`、申请、等待、编译收尾和发布时会收到本地提示。执行 `reviews ack <id>` 表示已看到，五分钟后仍未处理会再次提示。它不续期、不放票，也不证明对话持续在线。缺少报告和 PID 消失都不能作为抢票依据。
- `list` 的运行票可见 `gpuDeviceLoss`。进入复核后看 `review`，直接等它的票看 `blockedBySeq` 和 `blockingReview`。摘要给出票号、复核责任方、进入时间、已确认时间、提醒状态和已记录的设备故障端及错误码。确认只表示有人看过，归还以原票核验结果为准。恢复条件及本人可用命令见 `reviews`。
- 多票用 `reviews watch --mine [秒数]`。每秒只读一次本机队列，跨票交接继续检查本人未完事项。本人有待领取票、复核票、运行票设备丢失、[失败端修复许可或待声明私有目录的候选](#双端最终编译期间提前修复失败端)、测试入口变化、待确认分段或被复核票直接阻塞时返回 3，`waitReason` 依次优先报告 `ready`、`review`、`gpu-device-lost`、`repair`、`repair-root`、`entry-review`、`input-review`、`section-request` 或 `blocking-review`。同时检查 `tickets` 和 `sectionRequests`，尤其留意 `ready` 的领取期限。没有更高优先级的事项时，运行中的测试命中本人登记文件的异常或连续请求等待会返回 3 和 `source-exception` 或 `request-wait`，等待期间收到[新增失败关联](#分项结果与源码联系人)时返回 3 和 `case-contact`。等待超时返回 3 和 `timeout`，没有本人活动票、待确认申请或当前异常时返回 0 和 `idle`。仍有文件登记时，`fileWatch` 给出跨票等待命令。已结束各票的结果用原 ID 读取。等待不会接票、接受申请或续期。
- 原对话可在独立终端运行 `reviews watch <id> [秒数]`，默认一小时。每秒只读一次本地状态，待领取、进入复核、运行票设备丢失、测试入口或受保护输入变化、有分段请求或等待超时返回 3。`waitReason=section-request` 时原票继续执行，查看 `sectionRequests` 并处理后再等待。票已结束返回 0 并给出实际状态。交接后旧持有人不再可读。命令不联系 Editor，不常驻、不发送聊天消息，不会唤醒已关闭的对话。
- `files` 和 `files check` 的 `activeContacts` 把登记者与当前活动票并列展示。同一所有者不表示该票写过该文件。`blockedByMe` 仅在调度器确认该联系人被本对话直接挡住时出现。排队、等领取和复核期间，`sectionRequests` 也会提示需要本人答复的分段请求。先在票外核对 `files`、接受或关闭请求，独立部分继续准备。不要先等对方取得被自己挡住的票，也不要因文件登记或分段同意就直接写盘。

### 单端独占编辑后的离线维护

需要替换已加载的原生插件时，先确认该端没有使用中的会话、未保存的修改和他人的任务。只在有权正常关闭该实例时操作。若项目一开始已关闭，从票外执行项目的离线准备入口，安装时由它申请独占票。不要持着自己的写票再调用会取票的准备或启动命令。

- 单端 `begin <role> --exclusive` 在已保存的稳定 Edit Mode 取得后，若在这张票内正常关闭了原实例，确认所有写入已结束，执行 `finish <id> --closed <role>`。命令不会关闭 Editor。它要求原 PID 已退出、官方 CLI 对该项目明确返回无实例且没有告警。成功只表示交还独占权，没有编译或测试凭据。原本就关闭的端仍用普通 `finish <id>`。
- 若普通归还遇到 Editor 退出，或离线核验未通过，先查 `reviews`。看到 `check-closed-edit` 后由原持票人核实写入已结束、原项目确实关闭，再用 `resolve <id> --verified --closed-edit <role>`。若已经重新打开，核实现场稳定、没有待完成操作后按 `resolve <id> --verified` 收尾。复核均记为失败。等待者只看到原因和处理方，不能代为放票。
- 归还后从票外重新核对输入、准备并安装插件，再按项目入口打开和验证。已加载旧 DLL 时仍需正常关闭后再替换。上述离线入口不适用于旧票缺少原始身份、双端票、迁移、编译、借用监听和有在途任务的情况。禁止根据进程消失推断测试通过。

### 系统重启后逐端核验已退出的测试

Editor 意外退出时，持票人先看 `status <id>` 或 `wait` 里的 `editorCrashes`，核对端、原 PID、日志名、崩溃位置和前六个项目栈帧。`test-delta` 来自本次已绑定的日志增量，只取 `Crash!!!` 后原生栈内的项目源码位置和可识别的释放调用。旧票仍在 `review` 且明确报 Editor 关闭时，若原日志不超过 1 MiB、启动路径、进程和时间均吻合，`instance-log` 可提供较弱的线索。旧日志轮转后可能无法再查。两种线索都不证明根因，不能代替原生任务和现场核验，也不会触发重启或放票。

脚本退出后队列还要核验原实例、监听和版本。若 Editor 退出或机器重启，后面排队的 `open` 无法替原票收尾。原进程已退出且具备原始回执时，`review.hint=check-exited-test`，`recovery.originalPidGone` 标明原 PID 消失的端。只有持票人能看到候选命令。进程消失无法证明项目关闭、重开或原生任务结束。等待者用 `wait <id> --through-review` 可在复核进度或确认状态改变时收到本地提示。持票人先查 `reviews` 和 `status <id>`，对照原始报告核实原生任务、停止和清理回执。脚本返回 0 或系统重启都不能证明测试通过。

确认原任务结束后，在作业外选择与现场相符的一条命令。以下用 `client` 与 `server` 举例，实际角色取自当前项目。

| 所选端状态 | 持票人执行 |
| --- | --- |
| 所占端全部关闭 | `node $q --project $p resolve $ticket --verified --closed` |
| 仅核实客户端关闭 | `node $q --project $p resolve $ticket --verified --closed client` |
| 仅核实服务端重开后已稳定 | `node $q --project $p resolve $ticket --verified --reopened server` |
| 原客户端已回 Edit，原监听仍有唯一已卸载世界的会话在关闭 | `node $q --project $p resolve $ticket --verified --restored-edit client` |
| 客户端原进程消失，原服务端仍处于进场时的模式 | `node $q --project $p resolve $ticket --verified --stable-peer server` |
| 客户端原进程消失，服务端从 Edit 进入 Play，退出脚本后仍在空闲监听 | `node $q --project $p resolve $ticket --verified --idle-peer server` |

只接受进入测试时已登记项目绑定与原实例、脚本确已退出且没有待确认请求的测试复核票。`--closed` 和 `--reopened` 都要求所选端原 PID 已退出。关闭核验按项目绝对路径并行查询官方 `status`，逐端要求唯一的 `STATUS_NO_INSTANCES`、完整空列表、无告警。重开核验要求同一项目的新主实例、已保存的稳定 Edit 或已核实空闲的监听。提交时还会复核持票人、范围、回执和进程状态。

原持票人按 `--closed` 核实测试退出时，队列在归还该端的同一事务中记录当时仍在排队的相关票。先前的测试、编译和持有该测试准备顺位的编译或导出步骤，若准入时又查到该端关闭，会先让出资源，按原时限等重开。`admissionCheck.closedBy` 标明原复核票号，`closedSide` 标明离线端。同组只在一次检查间隔内共用“尚未重开”的观察，不共用放行结论。可另排 `open`，可用端仍可独立工作。重开后照常核对实例、测试入口、受保护的输入和编译结果。新提交的请求不继承这次等待，原失败票不会重放。设备报错、原进程消失或签收提醒都不能单独触发归还。

当双端测试已退出，原空闲监听仍在等待唯一已卸载世界的会话完成关闭，持票人可查看 `review.recovery.ifRestoredEdit`。先核实原测试和清理回执，确认没有在途任务。仅在恢复时已记录单个关闭会话摘要且两端原 PID 在场的情况下提供 `--restored-edit`。两次只读检查须确认原实例、已保存的原场景、稳定 Edit 和同一关闭会话，中间复核双端手动刷新、导入与编译计数和程序集摘要。身份变化、多会话、仍有世界、缺少原证据或无法读回都会保留双端隔离。仅归还原来处于 Edit 的一端。服务端及依赖它的双端票继续等待。会话摘要只证明两次观察一致，不能证明会话归属，也不授权停止 Play。待监听确认空闲后再复核剩余端。

脚本退出后的只读复核若暂时没有结果，且系统可确认绑定的原 PID 已消失，队列在已发出的查询结束后转入 `review`。进程仍在或无法确认时保留原复查窗口。先通过 `--closed client` 或 `--reopened client` 归还失联端后，持票人可按 `review.recovery.ifRemainingIdle` 指引核实剩余端的原回执，再用 `resolve $ticket --verified` 复核该端。任一端的进程退出都不自动放票。

若要先归还仍在 Play 的服务端，只有原持票人查看到 `review.recovery.ifIdlePeer` 后才使用 `--idle-peer server`。适用于两端都从 Edit 进场、原双端仍隔离、仅一端原 PID 消失的 `script` 或 `census`。脚本及工作进程已退出，两端均有原项目和实例绑定，原生任务与清理均无待确认记录，恢复查询已记录服务端从稳定 Edit 进入同场景 Play。先核实原始回执。工具只查幸存端，两次核对原 PID、原项目、同一已保存场景、稳定且未暂停的 Play 和项目确认的健康空闲监听，中间比对手动刷新、导入和编译计数及该端进场程序集摘要。活跃世界、会话、启动失败、版本变化或证据不足均不得放行。核验成功只归还服务端，保留 Play 和监听现状，不认领监听。后续任务仍须通过各自的准入检查。客户端继续隔离，原持票人须另用 `--closed client` 或 `--reopened client` 完成复核。旧票缺少分端证据时，先按前段核实失联端。

只有原双端测试仍同时隔离两端，工作进程已退出，恰好一端原 PID 消失，且原始双端加载记录完整时才可用 `--stable-peer`。指定仍存活的端。队列只读核验该端原项目、原 PID、已保存的原场景、稳定状态和原模式。若原为监听，还须核实仍为空闲监听。手动刷新必须生效，导入与编译计数须与进场时相同。核验前后均检查原实例及状态，任一项不符时继续隔离。另端恢复后仍要另行核验，不能用幸存端的检查代替。

单端核验通过后只交还该端，剩余端继续由原票在 `review` 隔离。最后一端交还时整票以 `failed` 结束，保留脚本退出码、原错误和输出。按原顺序调度后续请求。不会启动 Editor、切换 Play 或重跑测试。进程身份不明、回执缺失、旧票缺少绑定时保持隔离。各端都已打开且核实稳定时仍可用原来的 `resolve <id> --verified` 以失败结束。

### 迁移票交接

原持票对话仍可操作且需要提前交接时，在一次已复核的检查点或失败的最终编译返回 `held` 后停止写入，确认没有其他写者，执行 `handoff park <id> --verified`。原票进入 `review` 并保持隔离。等原工作进程退出再接手。已因编辑时间耗尽进入复核的票无需执行此步。

原持票人可直接跳到下节恢复原票。若用户已明确把该任务交给新对话，且确认原对话已停止写入，由**新对话**执行下列命令。原对话 UUID 是聊天链接中的完整 ID，不能用票号、所有者短标识或当前对话 ID 替代。不要修改环境变量冒充原对话。

```powershell
$plan = node $q --project $p handoff plan $ticket $originalThread $tag | ConvertFrom-Json
$plan | ConvertTo-Json -Depth 8
# 核对原票、双方、文件和分段请求后，在同一接手对话中执行
node $q --project $p handoff accept $ticket $originalThread $tag $plan.review --verified
```

- `plan` 只读，五分钟有效。选择原对话的一个精确任务标签，清单必须全部属于接手任务。只接票时用 `--ticket-only` 替代两处标签。原对话 UUID 只用于核对队列归属。工具无法自行判断用户意图，`--verified` 表示新对话已核实授权、旧任务停止、文件范围正确。
- 仅适用于下面允许恢复的单端或双端迁移。未结原生操作、旧工作进程仍在、任一方另有重叠票或 Git 发布、接手方已有同文件登记、双方为同一分段请求两端、复核内容改变时拒绝。不要为接手再申请一张重叠票。
- 接手后原票原位保持 `review`，原持票身份失效。文件仍按原到期时间和共享基线检查，未选的登记、其他人的票、暂存区和发布权保持原样。所涉分段请求清除旧同意和提交预期，由双方重新核验。此步没有写入许可，不执行编译、停止或恢复监听。

### 继续处理原票

迁移检查点或失败的最终编译回到可写阶段后，主动暂停或编辑超时进入 `review` 时可以继续原票。另一种可恢复情况是本轮所有编译 CLI 均已退出，各端都有明确成功或失败回执，只有重载后的只读复核超时。此时 `reviews` 显示 `hint=resume-migration`，仅限当前持票人操作，不能直接交接、放行或按编译成功处理。原编译诊断和未确认的历史读数保留。借用过监听时必须已确认停止。

若迁移的第一次检查点或最终编译在派发前因读取 Editor 状态超时进入复核，先查 `reviews`。只有原写入期、确有暂停记录、没有任何已登记编译器、原实例和场景记录完整，且明确是所选端的 CLI 状态或 `vm_auto_editor_state` 读取超时，才允许原持票人按下方命令恢复。前后两次都要核对原实例和已保存的 Edit 场景，中间核对手动刷新。此时普通 `resolve` 不能将未编译的中间文件交给后票。恢复不会自动重放原操作。回到 `held` 后补完原检查点或最终编译。

首次申请检查点，另一端从队列外进入 Play，若派发前超时且没有任一编译器记录，原持票人也可在该次 Play 正常结束后恢复。原监听仍在 Edit 时直接按下方命令核验。若同一监听已重新启动，先用项目的监听状态入口核实空闲、无世界和会话，执行 `resume-migration <原票 id> --verified --reborrow-idle`。只允许原来已获准借用的同一监听，重查两端 PID、已保存场景、手动刷新和监听空闲后才会发起一次新的停止。保留原停止回执，原生操作未决时不能重新派发。恢复到 `held` 后仍须执行检查点和最终编译。

一端先通过、另一端仍重载时，先前的读数不足以同时放行两端。联动复核中的 `rechecking` 只读 Editor 状态。若此时有人从队外进入 Play，等待其正常退出，不代停。读数明确为 Play 且该端复核超时后，原持票人仍可用下方命令核验。恢复不会自动编译。回到 `held` 后显式提交最终编译，由 Unity 判定输入是否仍为 `up_to_date`。已因旧收尾失效的后继验证须重新提交。

等待方用 `wait <本票 id>` 看到 `waitReason=blocking-review` 和退出码 3 时，本票仍在队列。查看 `blockingReview` 的 `reviewBy`、`acknowledged`、`hint` 和监听阶段。已识别的队外 Play 另列 `obstacle`，复核中的编译端用 `previouslyVerified` 标明先前的结论。可按 `continueWaiting` 给出的参数继续等本票。只有原持票人能看到 `resume` 命令。

持票人先确认原任务停止、无待确认的原生操作、所占端原实例和原场景均为已保存的稳定 Edit、手动刷新正常。无监听迁移以准入时记录的 PID 和场景为准。缺少原始身份的旧票不猜测。核实文件登记和最近错误后由当前持票人执行。

```powershell
node $q --project $p errors $ticket
node $q --project $p files
node $q --project $p resume-migration $ticket --verified
```

命令保持原票隔离，在读取手动刷新状态前后分别核对原 PID、原场景、稳定 Edit、无未保存修改且未暂停。任一检查不通过仍留在 `review`，确认现场恢复后可用同一命令再查。等状态为 `held` 才继续修复，新获准的编辑时间为 30 分钟。修复后执行 `finish <id> compile`。只在最终编译和全部复核通过后才按原票恢复借用的监听。不会重放上次编译或停止操作。恢复监听时启动失败且仍在 Play 的情况另用 `recover-listener`。任何回执未知、身份变化或现场不符都先查明，不用 `resolve` 把中间失败版本放给下一票。

## 读懂编译等待

连续测试只为各自实际需要的端做官方刷新检查。成功的 `up_to_date` 在 `compilers[].timing.incremental.recompiled` 标记为 `false`。若当前端已复核，上一张占用相同范围的测试成功，期间没有其他涉及该范围的作业派工，且项目绑定、原实例、场景、监听、计数、程序集与项目输入摘要一致，`sameLoadAs` 标出上一票号。仅用于核对进场时的加载版本。测试脚本和参数仍各自执行，测量与结果不可代用。出现换版、重启、部分归还或缺证时不关联。无需在每张测试前另排一次单独编译。

`status <id>` 的 `compilers` 和 `wait` 分端显示进展。`pid` 只跟踪尚未返回的 `recompile` 或只读 `recompile_status` 子进程。两者之间的 Editor 状态查询和等待期间为空。已返回的进程号只供追溯，见 `timing.cliPid` 和 `timing.statusPid`。`phase` 显示编译判定。`editorCheck` 的 `pending`、`verified`、`rechecking`、`unconfirmed` 分别表示等待首次确认、本端已确认、正在与对端共同复核、退出时未获确认。单端编译成功后仍须等整票恢复，不能凭进程退出或 PID 为空接管 Editor。

每端得出明确判定后，`checkpoint`、`finish` 和 `wait` 等待期间会在标准错误流按端各提示一次只读摘要，标准输出仍留给整票结果。原对话也可随时用 `status <id>` 读 `compilers[].diagnostics`。其他对话和列表查询不展开原始摘要，另有[跨票编译错误](#跨票编译错误)提供位置和关联信息。`errors`、`warnings` 取自 CLI 统计，缺失时为 `null`。`messages` 包含内层和外层报错，最多 32 行，每行 512 字符，编码后合计最多 16,384 字符，省略时标记 `truncated`。新一轮迁移编译请求会清除上一轮摘要，把已有的分端状态切换为 `pending`，上一轮计时移到 `previousTiming`。处于 `finishing` 时仍禁止直接写入，单端诊断不能替代[失败端修复许可](#双端最终编译期间提前修复失败端)或最终结果。

### 读取各轮编译错误位置

要在另一端仍在编译或重载时先整理补丁，可在原票上执行 `checkpoint <id> --until-errors` 或 `finish <id> compile --until-errors`。已经提交过该轮编译时，只用 `wait <id> --until-errors`。用 `--submit-verify` 预排测试的对话也可对验证票执行 `wait <验证票 id> --until-errors`，或直接按 `after.errorWait` 续等。

- 本轮任一端的编译进程已退出，回执明确失败且有可定位的错误、可辨认的 IL 后处理异常或明确的未重编回执时，本次等待返回 3 和 `waitReason=compiler-errors`。无需等该端通过空闲复核。迁移票看 `errorPreview`，仍在排队的本人验证票看 `after.errorPreview`。普通等待验证票时也按端、按轮提示一次。历史失败不会触发新一轮的提醒。原票若已经归还或回到 `held`，按实际结果处理。
- `failures` 按端列出当前轮次、`editorCheck` 和预览中的最多 32 个不同的 Assets 源码位置。`previewLimited=true` 表示预览未覆盖全部位置。执行 `command` 中带轮次的 `errors` 命令分页核对，按下文的 `complete` 判断是否齐全。
- `readOnly=true` 只供在可导入目录外整理补丁。`pass` 是编译轮次。不要把它当作修复令牌。按 `resume` 继续等待原迁移票，重复使用 `--until-errors` 会再次返回当前错误。检查点必须等 `held`。双端最终编译时可用 [`--until-repair` 查看本端许可](#双端最终编译期间提前修复失败端)，有 `needs-root` 时先自行核实私有范围。只有 `open` 许可中的 `pass` 和 `paths` 才能交给 `repair`。两种等待选项同时使用时，已有的修复许可或候选先返回。

迁移票的 `checkpoint`、`finish` 和 `wait` 在返回整票结果时，按失败端在 `compilers[].diagnostics.locations.items` 给出前 128 条 C# 错误的 `path`、`line`、`column`、`code`，缺列号时为 `null`。位置从完整回复提取，保留原序和重复项，不受 32 行消息预览或整票 `output` 截断影响。任一端先返回时，原对话就能按 `locations.command` 读取。查询只读本地队列，不联系 Editor，也不改变持票状态。

| 在队列入口后追加 | 读到的内容 |
| --- | --- |
| `errors <id>` | 原对话这张票各端保留的失败轮次、阶段和数量。每端保留最近四个失败结果，随票过期。旧版没有记录时不推断历史。 |
| `errors <id> <role>` | 该端最近一次失败的首页。即使后来成功也能查，`current=false` 表示已换轮。 |
| `errors <id> <role> --pass 1 --offset 128 --limit 128` | 指定端的第 1 次编译，从第 129 条读取。按返回的 `pass` 固定轮次，继续传 `nextOffset`，直到它为 `null`。每页 1–512 条。 |

`reported` 是 CLI 报告总数，缺失为 `null`。`received` 是 CLI 实收条数，`located` 是解析到的安全相对路径位置数，`available` 是可分页取回数。仅在 `complete=true` 时才能按本轮总数确认位置取齐。无位置的错误、仅有外层失败、上游明确标记截断（`upstreamTruncated=true`）或本地截断都不能判全。每端每轮最多 8192 条，位置 JSON 最多 1 MiB，压缩后最多 128 KiB，触及容量而舍弃条目时 `capped=true`。仅保留位置与有限的标识，不另外保存报错正文或日志。

编译器没有提供 C# 行号时，检查同端同轮的 `locations.ilPostProcessing` 或 `errors` 输出。队列只采用同一条诊断里彼此吻合的 Bee 程序集名、正在运行的后处理器与异常，最多列 8 条，超出时标记 `morePostprocessors`。有堆栈时，`firstFrame` 是首帧，`processorFrame` 是首个同命名空间帧。这些信息只供排查，不代表已经定位到源码，也不会开放提前写入。

若 Unity 明确回答仍有编译错误且本次没有重编，`notRecompiled=true`。先用 `historyCommand` 查看原票历史。`errors` 在同端连续未重编前有保留的失败轮次时给出 `previousFailure.command`，遇到成功轮次或历史缺口即停止回溯。旧轮次不能证明当前输入仍有相同问题。原持票人等到 `held` 后核对并修正输入，再按正常流程执行最终编译。没有新的编译终态和双端恢复证据时不放行验证。

普通测试在原票报错前已经排队时，队列按实际编译端比对 Editor 进程、项目输入元数据和源码内容。即使测试入口或双端组合不同，只要所需端仍是同一个空闲进程，原票有可定位的 C# 编译错误并已复核和归还，最新通知在两分钟内且该端输入完全匹配，就将重复票标为 `failed` 并给出原票号。不会发起编译、执行测试或延长原错误的有效期。仅借用的监听端不算编译端。报错后提交的请求、显式编译、绑定写票的验证、指定用例重试和打包仍走原流程。

`source=cli` 取自编译回复，`envelope` 来自外层失败。若 CLI 只返回部分条目，队列只在对应项目的 `Temp/pipeline_recompile_status.json` 本轮已更新、读前后稳定、明确失败、总数一致，且 CLI 已返回的每条原文均与前缀逐条一致时才补齐，标记 `source=pipeline`。该文件会被下次编译覆盖。若仍缺项，趁换轮前核对本轮状态文件及对应端 `Logs/Editor.log` 同一次编译段。多段可能重复，不能把跨轮日志合并为本轮回执。错误位置只帮助定位，不能替代写票、提前修复许可或后续程序集的真实编译。

#### 预查失败程序集的下游调用

迁移票的某一端已有本轮官方编译失败时，原持票人可按 `errorPreview.failures[].downstreamCommand` 或 `errors <id> <role>` 返回的 `downstreamCommand` 操作。对侧正在复核时也可用。以下两个命令都只读本地文件，不另取票、不发 Unity 命令、不写入编译结果。

```powershell
node $q --project $p downstream $ticket $role
node $q --project $p downstream $ticket $role --roslyn
```

第一条按本轮所有已收录的 `Assets/*.cs` 错误位置匹配当前 Bee Editor 响应文件。只接受唯一匹配的依赖图，按输出路径追到直接和间接引用它的项目程序集。`origin` 标记失败源所在程序集，`rebound` 列出将用内存引用替换的依赖。无下游或低内存时先用这份清单排查。旧轮错误仍可用 `errors <id> <role> --pass N` 查阅，不能用于预查。

第二条显式启用 Windows 上 PowerShell 7 自带的 Roslyn，按图传递内存中的编译引用。用它检查当前磁盘上的修复候选，尤其是上游阻止 Bee 编到下一层时。只给出程序集、相对路径、行、列和错误码，最多 256 个可定位项，未显示数量见 `omitted`。不运行分析器、源生成器或 Unity 后处理，不输出 DLL。响应文件可能尚未纳入新文件，也可能缺少生成代码。结果仅作线索，零错误也不能判定通过。官方首次编译、最终编译、双端稳定复核和测试照常执行，未改端沿用官方 `up_to_date` 判断。

只在扣除队列近期离线预留后至少有 5 GiB 可用内存时启动。每个 Windows 会话最多运行一个分析进程，关闭并行编译，托管堆上限 1 GiB，超时 60 秒。每 500 毫秒检查可用内存，低于 4 GiB 时停止本次诊断。跳过原因见 `skipped`，不占位、不自动重试。轮次、依赖图、输入文件身份或时间戳变化时丢弃结果。只在原有写票或修复许可范围内改源码。

### 各端耗时

当前轮次看 `compilers[].timing`。正在等待的命令在状态变化时输出分端耗时。长步骤没有变化时，约每 15 秒更新一次。

| 字段 | 含义 |
| --- | --- |
| `cliElapsedMs` | 从启动编译命令起计时，命令结束后固定为 `cliMs` |
| `postCliElapsedMs` | 命令退出后累计到本端首次复核通过，重试不清零。中断时保留最后一次记录，须同时看 `editorCheck` |
| `statusElapsedMs` | 历次官方状态查询的累计耗时，含当前查询。CLI 通信和等待引擎应答均计入 |
| `editorReadMs`、`refreshReadMs`、`compilerStatusMs` | 首次复核期间读取 Editor 状态、读取手动刷新计数、只读复核编译回执的各自累计耗时，含当前请求。复核回执不会再次发起编译 |
| `retryElapsedMs` | 矛盾回执和稳定性复核两类重试间隔的累计时间，含当前间隔 |
| `recovery` | 将 `postCliElapsedMs` 分成四段累计。看实际在途的查询 `probeMs`、因重载迹象暂缓查询的 `deferredMs`、重试间隔 `retryMs` 和其余交接时间 `otherMs`。查询包含等待引擎应答的时间 |
| `reloadSamples` | 在本轮编译需要新域时，沿用内存采样定时器，在查询、切换步骤以及复查刷新和卸载时只读观察日志增量。按顺序记下本轮首次观察到域重载开始、Pipeline 停止、服务重启、域计时和强制刷新汇总的 `beginAt`、`stoppedAt`、`serverAt`、`domainAt`、`refreshAt`。时间戳反映观察时刻。缺少原进程、日志不完整、跨日志、重复重载或单份增量超过 512 KiB 时不推算刷新后的耗时 |
| `recovery.afterRefreshProbeMs` | 已观察到完整的强制刷新汇总后，四类查询仍在途的累计时间下界。含当时那次查询的剩余部分，`reloadSamples.refreshStep` 标出观察时所在的查询。等待摘要显示 `probe-after-refresh>=`。已计在 `probeMs` 内，不能据此判定 Editor 空闲或全部可以省去 |
| `reloadTimeline` | 在同一域内观察到完整顺序且已核验时，将退出后的墙钟分成四段。从 CLI 退出到观察到本端 Pipeline 重启为 `exitToRestartMs`，到域计时汇总为 `restartToDomainMs`，到强制刷新汇总为 `domainToRefreshMs`，最后到核验完成为 `refreshToVerifiedMs`。这些是日志观察间隔。实际编译和域重载耗时分别看 `engine.tundraMs`、`engine.domainReloadMs`，与各段有重叠 |
| `recovery.afterRefreshStatusMs` | 刷新汇总之后仍在等待官方 `status` 应答的累计时间下界，含失败和成功查询。等待摘要显示 `status-after-refresh>=`。它属于 `afterRefreshProbeMs`，其中失联部分见下一行。旧回执只有在能确定刷新前全部查询都是 `status` 时才补算 |
| `recovery.afterRefreshUnavailableMs` | 已观察到刷新汇总后，官方 `status` 返回单一 `STATUS_ALL_UNREACHABLE` 或 `STATUS_PIPELINE_LOAD_PENDING` 的在途时间下界。跨过刷新点的查询只计后半段，次数见 `reloadSamples.unavailableCalls`。这段包含在 `afterRefreshProbeMs` 中。缺少可靠区间时省略。不能据此推断查询进程失效或可节省同等时间 |
| `reloadTimeline.afterRefresh` | 最后一次有效的官方状态和空闲应答均在刷新汇总之后时，末段可再拆为刷新后等到状态可达的 `toReachableMs`、随后读到空闲的 `toIdleMs` 和余下核验的 `finalCheckMs`。第一段可包含查询重试和等待 Editor 主线程回复。日志时间不证明实例已可用 |
| `statusPhases` | 观察到完整顺序后，把 `statusElapsedMs` 分成 Pipeline 重启前 `beforeRestartMs`、重启到域计时汇总 `restartToDomainMs`、域计时到强制刷新汇总 `domainToRefreshMs`、刷新后 `afterRefreshMs`。一次查询可跨多个阶段，按观察时刻分摊。四段总和已含应答耗时，不与引擎计时相加。缺少分界读数时省略 |
| `refreshWaitMs`、`postRefreshCheckMs`、`unloadWaitMs`、`unloadRetry` | 分别记录等待强制刷新收尾、观察是否开始卸载、观察卸载结束的暂缓时间，均计入 `recovery.deferredMs`。看触发阶段 `triggerPhase`、应答码 `trigger`、耗时 `triggerMs`、恢复查询的依据 `resumedBy`、下一次查询结果 `outcome` 和耗时 `ms`。等待摘要显示 `refresh-wait`、`post-refresh-check`、`unload-wait` 和 `next-status`。日志中首次观察到卸载开始和结束的时间见 `reloadSamples.unloadAt`、`unloadedAt`，两者间隔不能当作卸载耗时 |
| `worker` | `compile` 与 `recovery` 分别展示编译命令执行期间和退出后核验期间队列 Node 进程自身的累计 CPU 毫秒 `cpuMs`、采样驻留峰值 `peakRssMiB`。沿用现有定时器。双端共用进程时观测区间会重叠，不能相加。Unity、CLI 子进程和其他应用的占用不计入此字段 |
| `statusBreakdown` | 首次确认前已返回的官方状态调用按结果分组。看 `shellStarts`、`shellReuses` 及 `results` 中各组的次数 `calls`、总毫秒 `totalMs` 和最长一次 `maxMs` |
| `editorStateResults` | `vm_auto_editor_state` 的实际应答分组，按 `idle`、`busy`、`cli_deadline` 等记录次数、总毫秒和最长一次。对端复查单列在 `peerCheck.editorStateResults`。调用耗时已计入 `spentMs`，空闲应答仍须核对场景、Play、暂停与域计数 |
| `afterReloadStatus` | 观察到同一日志中 Pipeline 停止、重启和域重载结束后才开始的查询，单列 `STATUS_ALL_UNREACHABLE` 与 `STATUS_PIPELINE_LOAD_PENDING`。观察时刻为 `reloadProgress.reloadedAt`。耗时已计入 `statusBreakdown`，不可重复相加。缺少完整证据时不作推断，日志标记不能证明 Editor 已就绪 |
| `shellRenewal` | 旧记录的 `atBoundary=true` 表示仅一次不可达就提前更换查询进程。现场换进程后的首查仍不可达，随后同一个进程成功，现已撤掉这次提前更换。`retiredAt`、`trigger` 和 `triggerMs` 记录何时关闭它、触发原因和当次耗时。下一次例行查询返回后才有 `outcome` 和 `ms`，等待输出显示为 `next-shell`。均已计入状态查询总时长 |
| `postCliMemory` | 编译命令退出和首次复核期间每次状态查询返回时，记录系统与进程两者可用内存的较小值。看退出时的 `exitMiB`、已采样最低值 `minimumMiB`、最近一次 `latestMiB` 和样本数 `samples`。仅用于诊断，未扣离线预留，不能用派工前余量推断重载时的峰值 |
| `physicalMemory` | 本端本轮编译及复核期间的系统可用物理内存。最低值、时刻和队列步骤看 `minimumMiB`、`minimumAt`、`minimumStep`，各步骤最低值看 `stepMinimumMiB`，双端追加复核用 `peer.` 前缀。`byPhase` 按 `compile`、`deferred`、`probe`、`peer` 和 `other` 分列样本数、低于门槛的次数和最低值。等待摘要显示 `physical-min` |
| `refreshChecks` | 刷新计数查询按结果分组。看 `results` 的次数和耗时。计数未确认后重新查实例与空闲状态的累计时间分别为 `recheckStatusMs`、`recheckEditorMs` |
| `reusedReloadCheck` | 为 true 时，先完成的一端已在核实矛盾回执时完成首次稳定检查。等待命令显示 `reload-check=reused`，双端交还前仍须共同复核 |
| `peerCheck` | 首次确认后，为双端共同复核额外发起的查询。记录最近触发端 `trigger`、轮数 `rounds`、实际状态查询次数 `probes`、各步耗时和独立的 `statusBreakdown` |
| `pipelineWaitMs` | 观察到本轮 Pipeline 停服后暂缓查询的累计毫秒数，含当前等待，单列于普通重试间隔之外 |
| `finalizingWaitMs` | HTTP 服务启动后，官方查询明确暂不可达、域重载仍在收尾时暂缓下一次查询的毫秒数 |
| `stepElapsedMs` | 当前单步用时，切换步骤时重计 |

迁移票的 `compilers[].totals` 按端累计编译、首次复核、状态查询、重试间隔及计入的轮数 `passes`，含当前轮与已记录的失败轮。每次真正派发的命令只计一次。旧版本已覆盖的轮次无法恢复。状态查询与重试是命令退出后耗时的一部分。两端可能并行，累计值不能相加当作整票墙钟时间。

- 每次迁移检查点和最终编译都通过官方刷新确认各端当前输入。`timing.cliStatus` 保留 Unity 返回的状态，长回执截短时也保留该字段。同票修复一端后重复 `finish <id> compile` 时，仍由 Unity 检查两端。只有本轮成功的 `up_to_date` 才表示该端沿用已有编译产物，无需新域重载。上一轮通过、磁盘摘要相同或仅一端有源码改动都不能代替本轮检查。
- 官方 `status` 明确报告 `compiling` 或 `reloading` 时不继续发送 Editor 查询。`exitToEditorStateMs` 记录编译命令结束到首次请求 `vm_auto_editor_state` 的时间，`editorStateQueries` 记录请求次数。`wait` 的 `status-requests` 和 `editor-requests` 显示各自累计发起次数，同一步骤重复出现时可用它们区分重试和仍在等同一次应答。`completed` 成功回执可能先于域重载。已取得手动刷新基线时，还要确认新域和恰好一次新编译。
- 编译后的每段连续轮询按端复用官方 `unity shell` 进程。按[CLI 绑定约定](cli-and-jobs.md#绑定与参数)，状态查询、单次命令、`recompile` 和只读 `recompile_status` 都从各自目标项目的根目录启动。每次 `status` 仍指定绝对项目路径并核对主实例。收到 `STATUS_PIPELINE_LOAD_PENDING` 等结构化应答后可以复用进程。同一查询进程在观察到域重载结束前的最后一次和结束后的首次查询都只报 `STATUS_ALL_UNREACHABLE`，且已绑定原 PID，才因连续不可达关闭该端的查询进程。下一次例行查询使用新进程，仍按原项目和 PID 核验。每端每轮至多这样换一次，不额外探测、不延长时限，也不重发编译。仅凭重载日志、低内存或另一端忙碌都不会换进程或放行。
- 单次状态查询超时 20 秒，超时、管道关闭或协议错误时回收该端查询进程。核验收尾时关闭，不跨票共享。动态命令继续单独调用官方 CLI，沿用[命令回执约定](cli-and-jobs.md)。
- `shellStarts` 与 `shellReuses` 分别统计新建和复用外层官方 shell 的请求。CLI 仍可能为每条 `status` 启动独立进程。这两个数字无法说明内部进程数、Pipeline 重连次数或握手耗时。`reachable` 仅表示能从状态应答识别主实例，仍须核实是否空闲。对照 `spentMs.vm_auto_editor_state`、`spentMs.vm_pt_queue_refresh_state` 和 `timing.engine` 分析同一时间段。
- `verifiedAt` 和 `exitToVerifiedMs` 保留首次确认时间。`lastUnmet` 是最近一次未满足的条件，确认成功后仍保留。检查当前阻塞时看 `editorCheck`、当前步骤和票的 `reason`。有 `peerCheck` 时，它的 `startedAt`、`step`、`verifiedAt` 反映最近一轮，`elapsedMs` 和 `statusElapsedMs` 只累计额外复查期间的时间。两轮间空闲时间、脚本收尾及另行核验监听的时间单独处理。仅一端有一轮复查且两端都确认完成时，`peerCheck.afterPeerMs` 和 `wait` 的 `peer-check-tail` 显示复查在对端核验完成之后所占时间。零表示复查未拖长这一轮的结束时间。多轮、时间关系无法确认或缺少终态时不推算。
- 有手动刷新计数基线、本轮 `recompile` 返回 `completed` 且需要验证新域时，队列会检查本次编译的日志。若同一份日志先记录 `CopyFiles Library/ScriptAssemblies/*.dll`，再记录唯一一次有更新的 Tundra 构建成功，原 PID 仍在，`assembly_updated` 表示等待 Unity 开始重载。每秒复查，最迟在 CLI 退出后 40 秒结束此阶段，计入原复核期限。出现重载宣告或停服时立即转入对应阶段，服务已重启或重载已结束时直接查官方状态。`assemblyWaitMs` 单独计时。仅更新 PDB、编译失败或 `up_to_date` 时不进入该阶段。
- 同一份可信的本轮增量日志出现 `Reloading assemblies after forced synchronous recompile.`，且原 PID 仍在时，`reload_announced` 表示 Unity 已宣布强制重载。每秒复查，最多暂缓 20 秒，避免查询即将退出的旧域。`announcedWaitMs` 单独计时。停服后改用下述阶段。普通输出、重复宣告均不续期，重载结束、服务重启、证据有歧义或无进展到期时恢复官方查询。所有暂缓都计入原有复核窗口。
- 本轮唯一日志依次出现域重载开始和 `Pipeline Server stopped`，且能确认原 PID 仍在时，队列每秒检查日志和进程，暂缓状态查询。`step` 显示 `pipeline_stopped`，`reloadProgress` 记录最近阶段、观察时间、暂缓期限与恢复查询的原因。停服、插件刷新、模式初始化、类型初始化依次为 `stopped`、`plugins`、`modes`、`types`。停服时每个新阶段从观察时起最多暂缓 20 秒。没有进展就恢复查询。重复行、普通输出与单独的失联提示均不能续期。停服与重启后收尾共用首次观察停服起的 80 秒观察窗口，计入原复核期限。重启后发出的状态查询跨过这个窗口才返回暂不可用时，队列再读取一次原日志，记录查询期间出现的重载完成标记。此读取不延长窗口，也不能证明 Editor 已就绪。
- 已确认本轮停服、还未观察到服务重启，且 `stopped`、`plugins`、`modes` 或 `types` 对应的静默等待已结束时，只有官方查询单独返回 `STATUS_PIPELINE_LOAD_PENDING` 才错开下次查询。间隔最多增加上次请求的耗时，且与该请求合计最多 20 秒，按整秒向下取整。继续逐秒检查原 PID 和同一日志，服务重启、日志轮转或身份不确定时立即恢复查询。新间隔只在原 80 秒观察窗口内生效，不算阶段进展，也不延长核验。次数见 `reloadProgress.loadPendingPauses`。
- `timing.pendingPipeline` 表示本轮已见停服、尚未见重启、至少两次返回等待加载且尚未取得 Editor 状态。本人和等待者的 `blockingReview.compilers` 可核对 `observedMs`（从观察到停服到当前检查或停止核验）、`calls` 和 `statusMs`（本轮等待加载的次数与查询耗时）。两段时间可能重叠。复核期间不再累加。先核对原实例和原日志，不凭此推断崩溃、具体阻塞位置或回收完成。
- HTTP 服务启动或 Pipeline 描述文件写入后，除[首端内存预留](#排序和开销)外立即查一次官方状态。服务可能在 InitializeOnLoad 阶段启动，随后 Unity 仍在唤醒对象。只有本轮同一日志已明确出现停服与重启、原 PID 仍在、域重载尚未完成，且重启后的官方状态只返回 `STATUS_ALL_UNREACHABLE`、`STATUS_PIPELINE_LOAD_PENDING` 或通过原 PID 复核的 `STATUS_NOT_READY` 时，才在 `domain_finalizing` 暂缓重试。每次这样的应答最多暂缓下一次查询 20 秒。期间逐秒复查，见到域重置完成、域重载剖析或强制重载刷新结束就结束这一阶段。除下述刷新收尾条件外立即恢复查询。仅有错误文本、混合错误或其他故障均不据此延后查询。
- 手动刷新编译从同一日志确认停服、重启和域计时，尚未发出首次 Editor 状态读取且没有更换过查询进程时，以下情况可以错开一次重试。
  - `triggerPhase=domain` 要求已见本轮强制重载宣告。重启后发出的官方查询跨过域计时汇总，返回单一 `STATUS_ALL_UNREACHABLE` 或经原 PID 核对的 `STATUS_NOT_READY`，强制刷新汇总还没出现。此时进入 `refresh_finishing`。刷新结束即恢复查询，若已观察到资源卸载则用剩余预算跟进。
  - 可用余量低于 1 GiB 时，单一 `STATUS_ALL_UNREACHABLE` 的收尾读数首次看见域计时，也可进入上述等待。`profileOnReturnMs` 是从收到应答到同一查询收尾时读到标记的间隔。若下一次观察才看到强制刷新汇总，沿用下述最多一个采样周期的卸载检查。计时仍从原应答返回起算，采样延迟消耗已有预算。查询已经收尾后才出现的域计时不触发此处理。
  - `triggerPhase=refresh` 要求已见本轮强制重载宣告，重启后的同一次查询跨过域计时和强制刷新汇总，只返回 `STATUS_ALL_UNREACHABLE`。若还没看到卸载开始，`post_refresh_check` 从观察到刷新完成起最多观察一个采样周期（2 秒）。看到卸载开始才转入 `post_refresh_unload`，否则恢复查询。
  - `triggerPhase=unload` 要求一次完整的刷新后查询仅返回 `STATUS_ALL_UNREACHABLE`，同时已见 `Unloading … Unused Serialized files` 且未见结束。此时直接进入 `post_refresh_unload`。
  - 上述阶段共用一个截止时刻。间隔从触发查询返回起算，不超过其耗时，与该查询合计最多 20 秒，向下取整到秒，且须为下一次查询保留完整的 20 秒预算。每秒复查原 PID 和日志，见到卸载结束、重复宣告、日志不再唯一完整或进程不确定即恢复查询。每轮每端至多一次，阶段推进、静默和再次失联均不续期。所有正式检查照常执行。对照时一起看不可达次数、下一次应答和刷新到核验的墙钟时间，不能把减少的查询耗时算成等量提速。
- 官方状态、空闲状态或刷新计数读取期间若出现重载迹象，队列丢弃跨域的读数，重新核对项目、原 PID、空闲状态和新域计数。`reloadProgress.discardedReads` 记录丢弃次数，`before` 与 `lastBarrier` 标出最近受阻的步骤和原因。`discardedProbeMs` 只累计被直接作废的查询时长，属于 `recovery.probeMs` 的一部分，可能与引擎重载重叠。编译只派发一次。
- 原 PID 无法确认、日志轮转或重载区间不明确时，立即恢复官方查询。每份日志仅读本轮新增的最多 512 KiB，超限时直接查 CLI。日志及进程存在性均不能证明服务就绪、批准派工或归还 Editor。
- 看 `timing.step`、`stepElapsedMs` 和 `lastUnmet` 定位当前操作、持续毫秒数与上次未满足的条件。重载期间的 `STATUS_ALL_UNREACHABLE`、`EDITOR_NOT_RUNNING` 可暂时出现。保留原票，只重查状态。矛盾回执复核间隔 2 秒，稳定性复查间隔 5 秒，均从上次查询开始计算，前一次返回后才重查。矛盾回执和整票稳定性复查默认各有 3 分钟重试窗口，正在执行的 CLI 另有超时。
- 迁移编译成功并需要确认新域时，若本端仍报 `STATUS_NOT_READY` 或 `STATUS_PIPELINE_LOAD_PENDING`，且原 PID 在、同一份本轮日志在整票复核的最后一分钟可确证重载阶段推进，可从原截止时刻起多给一次最多 60 秒的只读复查。`timing.reloadProgress` 的 `extensionStage`、`extensionAt`、`extensionUntil` 记录依据和期限。重复行、普通输出或单纯失联均不延长。继续按原节奏查询，仍需原身份、空闲状态和域计数通过。在途命令按自己的超时收尾。若仍未确认，保留 `review`，按[继续处理原票](#继续处理原票)核验。
- 官方只读回执单独报告 `STATUS_NOT_READY` 时，表示发现了 Editor，但主线程暂未就绪。状态查询、Editor 状态、手动刷新计数和 `recompile_status` 都沿用当前步骤的复核窗口。状态查询的次数与耗时按原码记入 `statusBreakdown`。首次准入尚未绑定 PID 时继续等待，不按已关闭处理。仅有文本提示、同时报告其他错误、子进程退出未确认时，不能据此重试。
- 编译复核及测试收尾遇到 `STATUS_NOT_READY` 或 `STATUS_NO_INSTANCES` 时，队列用本票已确认的原 PID 检查进程是否仍存在。原进程仍在或存活状态不明时，保留执行权，按当前步骤的时限重新查询。测试收尾按 5 秒间隔、3 分钟窗口逐端复核，单次 CLI 调用另有超时。只有官方状态重新匹配原项目和原 PID，且 Editor 稳定、原监听按约定恢复、输入复核通过，才能正常结束测试。脚本退出码照原值判定。原进程已退出、恢复时实例更换或超时仍无法确认时，保留 `review`。首次准入没有本票的原 PID 时不能凭进程名猜测实例。
- 借用空闲监听的迁移在双端最终编译和稳定检查通过后，再核对原监听的 PID、场景和保存状态。恢复前后遇到 `STATUS_NOT_READY` 时只重查状态，每次核验沿用 3 分钟窗口，查询间隔 1 秒。恢复后确认原实例已在 Play 且监听空闲，才归还并绑定后继验证。不会因短暂未就绪重发编译或 Play 切换。恢复不能确认时保留 `review`。
- `EDITOR_NO_REPLY` 表示官方 CLI 明确报告 Editor 在应答前或命令完成前关闭连接。仅凭错误中的提示无法判断原因或命令是否执行。队列只对读取 Editor 状态、读取手动刷新计数和登记为只读的 `inspectHost` 做限时复查。编译前和测试首尾单独读取计数遇到暂时断连时，按 5 秒间隔、3 分钟窗口复核原实例和状态后再读。重载期间沿用已有窗口。普通 `COMMAND_FAILED` 不适用。编译、测试脚本、Play 切换及原生任务均不自动重发。持续失联、实例变化或操作结果无法确认时，正在执行的票保留 `review`。
- 每端一有明确编译结果就开始只读检查。该检查和另一端的编译可以同时进行。每端最多一个在途检查。提前检查持续 3 分钟仍未确认且对端尚未返回时，`awaiting_joint_check` 单独记录等对端的时间。整票复核仍保留完整窗口。若本端状态不可达、自动化未应答、编辑器仍忙或域计数不符，已就绪的对端不随每轮重试重复查询。本端恢复后复核需要更新的对端。实际轮询间隔计入 `spentMs.retry_timer`。
- 双端编译复核新域时，官方 `status` 已找到原实例，第一次 `vm_auto_editor_state` 仍可能超时。若对端已有待更新的复核结果，下次重查本端 `status` 时可同时启动一次对端的身份与空闲检查，记录为对端 `peerCheck.overlapAfterStateTimeout=true`。仅 `status` 失联、忙碌应答或连续超时不会反复触发这项并行检查。每端仍至多一笔在途查询。若重试再失败，先前没有与成功检查重叠的读数仍要重查。复查期间以当前 `repairs` 为准，过期许可不能写入。
- 双端票的一端收到零错误但 `compilationFailed=true` 的回执，须先核实原项目和 PID、空闲且未暂停的 Edit Mode、新域、恰好一次编译及干净的 `recompile_status`。若对端还在等待首次检查，此次核验可计为本端首次确认，省去紧接着重复的 `status` 和 `vm_auto_editor_state`。对端就绪时必须重新读取本端实例和状态。若对端已完成首次检查，确认了新域或本轮明确成功且无矛盾的 `up_to_date` 可直接触发两端并行查询，无需等一端的 `status` 返回才检查另一端。两端都须重新核实原实例和稳定状态，最终通过的检查区间必须重叠，归还前仍核验输入与监听。单端票保留原有收尾检查。
- 刷新计数的 `confirmed` 表示观察到新域和恰好一次编译，`previous_domain` 表示仍在旧域，`unexpected_count` 表示出现意外的编译次数。未应答与超时按实际错误分组。计数读取失败后，原空闲状态不能用于交还。双端检查时，首次计数丢失后重新确认原实例和空闲状态，再让已就绪对端的最终复查与本端下一次计数读取重叠。持续失败时不逐轮唤醒对端。重查耗时已计入 `spentMs`，含引擎响应和 CLI 通信，不能全归入工具开销。
- 开测前可复用本票最后一次联合复核中，编译端确认新域并核实手动刷新的计数。仅限同一实例、稳定且未暂停的 Edit 状态，读数距采用不超过一次探测间隔。其他端单独读取。复查替换旧读数，应答丢失后重新核实原实例并读取所有所占端。退出时始终重新读取。进程身份、Editor 空闲状态和新域计数仍分别核验。
- `cliMs` 记录编译命令耗时。从该命令退出起，`exitToResultMs` 量到形成分端判定，`exitToProbeMs` 量到第一次查询，`exitToStableMs` 量到首次观察到空闲，`exitToVerifiedMs` 量到该端首次通过稳定检查。矛盾回执先查询后判定，另记 `confirmationMs`。首次空闲时域计数仍可能未变。`spentMs` 按步骤累计已结束区间，`status` 和 `vm_auto_editor_state` 包含 CLI 通信及引擎应答时间。迁移的 `previousTiming` 保留同端上一轮计时。
- `timing.physicalMemory` 在编译启动、步骤结束及活动期间约每 2 秒采样，随下一次常规状态回执写入。低于 `belowMiB`（当前 4096 MiB）的连续样本归入 `lowWindows`，记录首末采样时刻和该段最低点。可用内存恢复、读数失败或间隔超过 3 秒时分段。最多保留前四段和最后四段，省略数看 `omittedWindows`，全程最低点仍保留。单点无法证明持续时长，采样可能漏过短暂低点。与 `postCliMemory` 的采样口径不同。这些样本仅供诊断，后续[双端编译](#排序和开销)仍独立派发。
- `timing.engine` 只读该项目 `Logs/Editor.log` 和 `Logs/EditorCli.log` 从派工前到该端稳定检查之间的增量，每文件最多 64 MiB。记录唯一可辨的 Tundra 构建、域重载和强制重载刷新耗时。域重载明细中的 `finalizeReloadMs` 表示收尾耗时，`initializeOnLoadMs` 表示其中处理 InitializeOnLoad 特性的耗时，`awakeInstancesMs` 表示其中唤醒还原对象的耗时。重复的耗时项为 null，缺失、轮转或多份日志均有记录时不推算。`tundraReports` 统计本段匹配到的构建结果行数，不能单凭行数认定发生了重复编译。
- `engine.refresh` 仅取唯一一次强制域重载刷新紧随的缩进摘要。总导入数和实际导入数看 `imports`、`actualImports`，脚本编译、过期资源导入和后处理耗时分别看 `compileScriptsMs`、`importOutOfDateAssetsMs`、`postProcessAllAssetsMs`。等待摘要的 `import-stage` 即使在 `actual-imports=0` 时也可能很长。阶段计时可能相互包含，内存低点与等待重叠只能帮助定位时段。
- `disposedExecResponses` 统计同区间 `/api/exec` 响应已释放的异常行。其中在域重载停服后、服务重启或重载结束前，下一行明确指向 `System.Net.HttpListenerResponse` 的次数另记为 `disposedWhileStopped`。这些计数无法确定请求归属。刷新可能包含域重载，构建也可能已计入 CLI，不能把它们相加或倒推队列空耗。日志计时不改变编译判定，脚本的 `watch` 仍单独验收。
