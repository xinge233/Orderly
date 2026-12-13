# 归序 Orderly

归序是一个本地优先、可审查、可中止、可回滚的个人文件与事务工作流程序。本仓库当前提供首版垂直切片：总体 AI 可以提交结构化 Action 数组，宿主按顺序校验和执行；写入、删除必须确认；删除只会进入项目回收站；执行记录、快照和事件可以跨重启查询。计划能力保留但默认隐藏，可在设置中重新启用。

## 当前可用能力

- 本地规则计划器：把少量明确的中文指令转换为结构化计划。它不连接外部大模型，界面会如实标注这一限制。
- 自包含模块：每个 `Module/module_*` 在自身目录携带动作契约、只读查询、本地计划规则、执行器、逆操作和 UI 资源；宿主与前端不保存具体模块映射。
- 模块控制：唯一的控制模块 `module_system_control` 管理系统业务模块的启停、侧边栏顺序、管理顺序、声明式设置、Action/Query 的 AI 可调用状态，以及模块级 Action AI 风险上限。
- 文件模块：用户显式授权本地目录后浏览文件根，读取文本、PDF、Office 和可由本机 OCR 识别的图片，使用默认应用打开，创建目录与文本、受控覆盖、64 MiB 以内上传、移动并移入同卷项目回收站；标题右侧可在“只读 / 写入 / 删除”之间调整 AI 可调用的最高风险，风险变更弹窗可选择不再提醒，并可在模组设置中恢复提醒。
- 日程模块：读取并修改已有日程的时间。
- 学习界面参考扩展：新增 `研习蓝` 浅色主题、只读 AI 学习助手、知识脉络与复习自测模块。它们不是 V7 已交付能力；全局 AI 接入不等同于学习模块的上传、自动整理、任务记录、自动出题与自动阅卷能力，这些学习能力仍明确标注尚未接入。
- AI 直执：业务 Action 默认允许 AI 调用，用户可在模组设置中动态关闭；Action 数组顺序执行，首次失败停止并逆序回滚此前完成项；支持指向前序输出的宿主解析引用。
- 真实 AI 接入：根目录 `ai/` 的 Python 3.14 + FastAPI 服务负责模型配置、提示词、会话和结构化决策；Java 宿主只做本机 IPC 网关、最终契约校验与执行。API Key 只临时保存在 Python AI 服务进程内。
- 模块与动效生成器：受保护系统模块 `module_system_codegen` 提供模块生成和动效生成两种模式。模块专属提示词与 Python 提案逻辑位于 `Module/module_system_codegen/ai/`；候选文件由宿主校验后写入隔离工作区，自动构建，并通过独立回环端口的镜像宿主在 WebView2 新窗口中预览。每个文件步骤可连带回滚；应用版本后旧源码进入项目回收站，新源码登记为下次启动生效，当前运行实例不被热替换。
- AI Query：模型可选择模块已声明且允许 AI 调用的只读 Query，最多 4 条，由 Java 校验并执行。查询原始结果始终返回本地界面，并在受控大小上限内自动回传模型用于展示或后续决策；不提供可修改的发送开关。
- 中央控制：风险分级、服务端确认、路径边界、快照、持久化执行记录、事件时间线和逆序回滚。
- 本地界面：动态模块侧栏与总览、彼此独立的可持久化卡片和侧边栏排序、默认时间线且可切换摘要的历史记录、设置弹窗；旧版计划功能启用后恢复计划界面，独立的可拖动 AI 对话 Dock 始终可用。已加载模块可主动显示锚定到自身侧栏行的通知，支持文字、本地图片、CSS/JS 动效、可选按钮以及短期或长期停留。
- Windows 完整版：正式应用包含 Java 运行时、完整 JDK 21、Maven、本地仓库、AI 可执行文件、WebView2 宿主和模块源码，并通过 WebView2 原生窗口显示界面。终端用户不需要自行安装 JDK、Python 或 Maven；只需系统具备 WebView2 Runtime 并单独提供真实模型 API Key。

## 启动

### Windows 完整版

普通用户使用 GitHub Release 中的 `Orderly-0.1.0.exe` 安装器，或解压 `Orderly-0.1.0-full-app.zip` 后双击 `Orderly.exe`。安装器为当前用户安装，不需要管理员权限，也不需要安装 JDK、Python 或 Maven。完整版使用系统自带的 Windows PowerShell 5.1 作为启动编排层，界面由随包 WebView2 宿主承载。

完整版运行时数据默认写入 `%LOCALAPPDATA%\Orderly\data`，包括工作区、回收站、执行记录、模块治理和日志。模块源码与运行 JAR 保留在安装目录；jpackage 的当前用户安装目录对该用户可写，因此设置界面中的模块下载、源码安装和本地 Maven 构建仍可工作。可通过 `ORDERLY_DATA_DIR` 把应用数据改到另一个专用目录。

完整版安装器尚未进行代码签名，Windows SmartScreen 可能显示“未知发布者”。应用不会自动更新；升级前应保留 `%LOCALAPPDATA%\Orderly\data`，安装新版本后再次启动即可继续使用原有数据。

### 源码开发

源码开发环境要求：支持 Windows PowerShell 5.1 与 PowerShell 7+；另需 JDK 21、Maven 3.9+、Python 3.14。脚本显式使用 `JAVA_HOME\bin\java.exe`，因此必须把 `JAVA_HOME` 指向 JDK 21；即使 PATH 中还有另一个 Java 版本，也不会用于构建或启动。启动脚本会创建或复用 `ai/.venv`，安装 FastAPI、Uvicorn 和测试依赖，然后启动仅监听回环地址的 Python AI 服务。

```powershell
.\scripts\start.ps1
.\scripts\start.ps1 -BackgroundModules
```

源码启动默认先读取 `target/build-manifest.json` 并校验运行输入与 JAR 哈希。全部有效时直接启动，不调用 Maven；只有对应输入变化、产物缺失或哈希不符时才构建受影响部分。`-ForceBuild` 忽略清单并完整重建，`-SkipBuild` 只用于明确知道产物有效的验证路径。`-BackgroundModules` 在后台上继续监督缺失或新增模块，Java 健康检查通过并打开界面后由 `scripts/build-module-background.ps1` 按队列处理待构建项。首轮构建结束后 `scripts/watch-module-downloads.ps1` 继续监督新下载模块，空闲时不持有仓库构建锁；发现新源码后再执行单模块构建和宿主刷新。后台默认最多同时运行 2 个模块 Maven worker，可在设置弹窗的“系统设置”中调整为 1-4；worker 只生成候选 JAR，校验、原子发布和宿主刷新始终由单一父进程依次完成。启动入口 `启动归序.cmd` 在源码目录使用该模式，在预构建运行包中直接按清单启动且不调用 Maven。

直接运行 `build.ps1` 默认执行模块与宿主测试；`-SkipTests` 仅用于明确的快速启动或验收路径。`-BootstrapOnly` 只构建控制模块与宿主，`-ModulesOnly -ModuleName <module_*>` 只构建一个业务模块且不重建宿主，`-SkipKernelInstall` 复用已安装 kernel。前台完整构建默认串行；只有显式传入大于 1 的 `-MaxParallel` 才并行，且并行范围仅限相互独立的模块 Maven 构建。后台渐进启动读取 `.orderly-data/build-settings.json`，默认并发为 2；多个 worker 使用隔离 Maven 仓库，发布仍保持单线程。

`build.ps1` 会在整个构建期间持有基于规范化 `repoRoot` 哈希命名的仓库级互斥锁，防止两个外部构建同时写共享 Maven 仓库、模块暂存或宿主 target。`modularity.ps1` 从首次移动模块源码前开始持有同一把锁，直到源码恢复、最终重建和清理结束；它嵌套调用 `build.ps1` 时使用同一线程的可重入所有权。默认等待上限为 120 秒，超时或获取失败会报告 `repoRoot`、锁名和原因。

可用以下命令单独构建并以已有产物启动：

```powershell
.\scripts\build.ps1
.\scripts\build.ps1 -MaxParallel 3
.\scripts\build.ps1 -BootstrapOnly -SkipTests
.\scripts\build.ps1 -ModulesOnly -ModuleName module_fs -SkipKernelInstall
.\scripts\start.ps1 -SkipBuild
.\scripts\start.ps1 -ForceBuild
.\scripts\start.ps1 -BackgroundModules
```

开发构建默认使用仓库内 `.m2-repository`。前台有效并发为 1 时直接使用共享 Maven 仓库；前台并发大于 1 时，以及所有后台 worker，都在 `target/build-parallel-*` 下使用独立可写仓库，共享预热仓库只作为 Maven 3.9+ 的只读 tail。kernel 安装、模块 JAR 校验、候选暂存发布、宿主编译和宿主 JAR 检查始终由主进程串行完成。任一 worker 失败时会收尾已启动 worker，并报告模块名、Maven 原始退出码和日志路径。

`target/build-parallel-*` 会保留每次构建的 worker 原始 `stdout`、`stderr` 和运行元数据；显式并行时还会保留隔离 Maven 仓库，用于复现依赖解析与失败。受控清理只允许在该目录所属仓库没有任何构建或模块化验收运行时，按专用前缀删除旧的 `target/build-parallel-*` 运行目录；不得通配删除 `target/`、`target/orderly-modules/` 或宿主 target。

模块阶段失败不会改变既有 `target/orderly-modules/` 和宿主 JAR。宿主阶段失败会恢复上一套模块暂存和宿主 JAR；恢复失败会作为独立错误明确报告。不要只清空 `target/orderly-modules/` 来启动新版本，应用运行期间也不要重建、替换或删除其模块目录；源码增删后应重新构建并重启。

需要验证已有本地仓库不含远端回退时，可使用严格 Maven 离线模式；每次 Maven 调用都会带 `-o` 和指定仓库，并行 worker 也不会联网回退：

```powershell
.\scripts\build.ps1 -Offline -MavenRepository .\.m2-repository
.\scripts\build.ps1 -Offline -MavenRepository .\.m2-repository -MaxParallel 3
```

`gate.ps1`、`start.ps1`、`modularity.ps1` 与 `verify-offline.ps1` 接受相同的 `-MaxParallel` 并只透传给 `build.ps1`，不复制并行调度逻辑。`gate.ps1`、`start.ps1` 与 `modularity.ps1` 也透传 `-Offline`、`-MavenRepository`。`start.ps1 -MavenOffline` 让 Maven 使用包内 `maven-repository` 严格离线构建；离线源码包同时包含 `python-wheelhouse` 时，Python 依赖也只从该目录安装。`-Offline` 仍要求直接复用现有 `ai/.venv`，不会联网准备 Python 环境。Node 测试依赖不属于离线源码包承诺。

Java 宿主只监听 `127.0.0.1:8080`，Python AI 服务使用每次启动分配的 `127.0.0.1` 临时端口和随机 Bearer Token。源码开发可打开 <http://127.0.0.1:8080/>；Windows 完整版在健康检查通过后打开 WebView2 窗口。后台模式先等待 Java 健康检查，再启动模块构建；Python 环境准备与 AI 服务启动同时进行，不会阻塞框架首屏。宿主或 AI 服务异常退出时，启动脚本会清理本次启动的子进程。后台日志与模块状态分别位于 `target/background/`、`target/module-build-status.json` 和 `target/module-build-priority.json`。

侧边栏底部的“退出归序”会在二次确认后停止 Java 宿主、AI 服务和后台模块构建。Action 或计划执行期间禁止退出；退出后重新运行 `启动归序.cmd` 即可恢复，未完成的模块构建会重新进入后台队列。

待构建模块会以真实构建状态显示在侧边栏和总览。点击待构建模块会写入优先请求；正在运行的 Maven 不会被抢占，调度器会在下一个可用 worker 上选择它。存在未就绪模块时，AI 输入会先提示等待；用户确认后，AI 在全部模块完成或失败前不会提交模型回合，也不会执行部分 Action。

源码启动首次运行会在仓库根目录创建 `.orderly-data/`；完整版默认使用 `%LOCALAPPDATA%\Orderly\data`：

- `music/`：侧栏播放器识别直接放入目录的 MP3、WAV 和 FLAC。可使用同名 JPG、JPEG 或 PNG 封面，也可使用支持的内嵌封面。鼠标停在侧栏播放按钮上时，滚轮可调节音量。在「设置 → 音乐」可打开目录、调整播放顺序和开场歌曲，以及恢复从列表隐藏的音乐。

- `.orderly-data/workspace/`：隔离演示工作区。
- `.orderly-data/trash/`：应用回收站。
- `.orderly-data/state/`：各模块自己的集合状态、初始化标记和执行记录。
- `.orderly-data/executions/`：宿主统一持久化的执行、步骤、参数、输出、快照和审计结果。
- `.orderly-data/module-governance.json`：业务模块启用状态、两套排序、模块设置、Action/Query 的动态 AI 可调用状态和模块级 Action AI 风险上限；使用原子文件替换写入。
- `.orderly-data/module-removals.json`：等待重启清理的业务模块删除登记；启动扫描会跳过对应 JAR。
- `.orderly-data/trash/modules/`：已移除模块源码和构建产物的本地回收站。
- `.orderly-data/system-features.json`：宿主功能开关；首次运行默认关闭计划功能。
- `.orderly-data/build-settings.json`：后台模块构建并发；首次运行默认 2，允许 1-4。

不会扫描或修改其他个人目录。首版可以通过 `ORDERLY_DATA_DIR` 环境变量改用另一个应用专用目录，但仍不支持选择任意系统文件夹。

## 演示

首次启动时，当前安装的模块可以各准备一次示例文件、待办和日程；用户清空后重启不会再次播种。右下角 AI Dock 在未配置模型时用于临时输入 DeepSeek API Key；也可以进入“设置 → AI 接入”切换自定义模式和配置无计划删除预览。写入、删除均需确认。独立 AI 计划不依赖旧版计划功能。若要使用本地规则计划器，先在设置中启用计划功能，然后可以尝试：

```text
创建文件夹 竞赛材料
```

```text
移动 收件箱/示例笔记.txt 到 竞赛材料
```

```text
删除 待整理/草案.txt
```

写入和删除计划都需要用户勾选确认，删除不再要求输入确认词。执行后可以在历史记录中回滚，验证文件、待办和日程的逆序恢复。

## 验证

```powershell
.\scripts\doc-gate.ps1
.\scripts\gate.ps1
.\scripts\test-webview2-host.ps1
.\scripts\modularity.ps1
.\scripts\test-build-parallel.ps1
.\scripts\test-build-plan.ps1
.\scripts\test-startup-cache.ps1
```

`scripts/doc-gate.ps1` 是只读快速门禁，不访问网络，不启动 Java、Maven 或 Node，也不写运行数据。它解析 `scripts/*.ps1` 的 PowerShell AST，检查关键规则、契约样例、上下文配置、仓库地图脚本引用，以及 Git 跟踪和未跟踪未忽略 Markdown 的合并冲突标记和本地相对链接。DOCX 会检查 OOXML ZIP 结构、必需部件、路径安全、宏部件和 XML 完整性。已跟踪但工作区删除的文档会跳过正文读取，但其他文档指向它的本地链接仍会失败，关键文件仍必须存在。`scripts/test-build-parallel.ps1` 不依赖 Pester，在 `target` 下用临时 Maven 包装器验证默认串行、显式并发、隔离仓库、失败退出码、原始日志、失败后产物不变和严格离线 `-o`。

纯文档变更需要变更集非空、分类可信且每一项都是安全路径下的小写 `.md` 或 `.docx`。Markdown 规则适用于所有 Markdown 文档，包括 `AGENTS.md` 和 `.codex/agents/**` 角色卡；它们仍必须通过关键规则和本地链接检查。DOCX 结构校验不判断文字内容和页面排版，实际修改 DOCX 内容或排版时仍须渲染受影响页面并核对版式。

`gate.ps1` 会先无条件调用 `scripts/doc-gate.ps1`。当变更是纯 Markdown/DOCX 文档时，`gate.ps1` 在文档门禁成功后直接退出，不运行 Maven、Node 或 Python 测试；空变更集、其他文件类型、混合变更或分类不确定的变更继续完整门禁。完整分支使用标准 Python `jsonschema` 校验契约样例，并执行模块化 Maven 测试与打包、框架与模块 UI 语法、前端 Node 测试，同时检查物理删除调用、业务样式硬编码色值、固定模块映射和固定业务端点。`-DocumentOnly` 要求变更集必须是非空纯 Markdown/DOCX，否则失败且不启动构建。`modularity.ps1` 通过移动源码和重启宿主，验证全业务模块、移除单模块、零业务模块（保留 `module_system_control`）、恢复、临时模块自动发现与可逆移出、模块 UI/查询/计划规则、动态主题与已选主题失效回退；结束后恢复原生模块源码，并清理 `target` 验收临时目录。服务启动后的端到端 HTTP 烟测由 `scripts/smoke.ps1` 完成。

### 完整 Windows 发布与离线源码包

正式发布提供三类资产：`Orderly-0.1.0.exe` 当前用户安装器、`Orderly-0.1.0-full-app.zip` 完整应用归档，以及 `Orderly-0.1.0-offline-source.zip` 离线源码包；每个资产都有同名 `.sha256`。完整版和源码包必须来自同一个干净 Git 提交和同一源码树摘要。发布预检、冻结、Dry Run、安装验收和止损规则见 `docs/agents/release-runbook.md`。

离线源码包生成需要 JDK 21、Maven 3.9+ 以及 Windows x64 CPython 3.14 和 pip。打包会下载并登记 `ai[dev]` 所需的 wheel，包括构建所需的 `setuptools`；不需要 Node 环境。完整版构建需要 WiX Toolset 3.x；普通用户不需要安装 WiX。构建物应放在仓库外：

```powershell
.\scripts\package-full.ps1 -OutputDirectory D:\Orderly-artifacts\0.1.0
.\scripts\verify-full.ps1 D:\Orderly-artifacts\0.1.0\staging\Orderly
```

仅验证应用目录和 ZIP、暂不生成 `setup.exe` 时可使用 `-SkipInstaller`；只用于本地脏工作树验收时可加 `-AllowDirtySnapshot`，该清单会记录 `gitDirty=true`，不属于正式发布。

轻量 `Orderly-0.1.0-runtime.zip` 打包脚本仍保留用于内部兼容和运行包回归，但它要求外部 JDK 21 与 Python 3.14，不再是普通用户的主发布资产：

```powershell
.\scripts\package-runtime.ps1
.\scripts\verify-runtime.ps1 .\target\orderly-runtime\Orderly-0.1.0-runtime.zip
.\scripts\verify-full-release-pair.ps1 `
  D:\Orderly-artifacts\0.1.0\staging\Orderly `
  .\target\orderly-offline\Orderly-0.1.0-offline-source.zip
.\scripts\verify-release-pair.ps1 <runtime.zip> <offline-source.zip>
```

离线源码包默认要求 Git 工作树干净，源码路径只来自 Git 索引，新增文件必须先显式加入索引：

```powershell
.\scripts\package-offline.ps1
.\scripts\verify-offline.ps1 .\target\orderly-offline\Orderly-0.1.0-offline-source.zip
```

`sourceTreeSha256` 是对排序后的源码路径、文件大小和 SHA-256 组成规范文本计算的稳定摘要，`sourceFiles` 同时记录每个源码文件的大小和哈希；验证脚本双向核对源码、POM、Maven 仓库、Python wheelhouse 和第三方制品集合，最后在包内运行 `build.ps1 -Offline`，并用新虚拟环境执行 `pip install --no-index` 和 Python 测试。Python wheelhouse 固定面向 Windows x64 CPython 3.14；Linux、macOS 或 32 位 Windows 不能复用这组二进制 wheel。正式 ZIP 必须由维护者上传到对应 Git Tag 的 GitHub Release。第三方清单中的许可状态固定为 `NOT_DETERMINED`，不是法律或许可兼容性结论。

解压正式离线包后直接运行根目录的 `启动归序.cmd`。该入口发现同目录存在 `maven-repository` 时，会无参数调用 `start.ps1 -MavenOffline -BackgroundModules`，因此 Maven 依赖、构建插件和 Python wheel 只从包内仓库读取，并先打开框架、再逐个准备业务模块。需要自定义端口时可显式执行：

```powershell
.\scripts\start.ps1 -MavenOffline -BackgroundModules -Port 8081
```

## 架构与接口速查

目录职责见 `docs/repo-map.md`；框架与模块边界、模块加载与信任边界、契约与 AI 边界、主题加载和最低界面基线见 `docs/agents/architecture-baseline.md`；模块开发规范与示例见 `Module/AGENTS.md`；主题制作见 `themes/README.md`。AI 低 token 读取使用 `docs/repo-map.md` 与 `scripts/context.ps1`。

`GET /api/modules` 只返回业务模块并附带 `enabled`，`GET /api/system-modules` 返回系统模块且恒为启用。模块治理 API：

```text
PATCH /api/modules/{moduleId}/activation
GET   /api/system/module-preferences
PUT   /api/system/module-preferences/sidebar-order
PUT   /api/system/module-preferences/management-order
GET   /api/system/module-interfaces
PATCH /api/modules/{moduleId}/interfaces/{kind}/{interfaceId}/ai-callable
GET   /api/modules/{moduleId}/ai-risk-level
PATCH /api/modules/{moduleId}/ai-risk-level
PUT   /api/modules/{moduleId}/settings
POST  /api/modules/{moduleId}/settings/reset
POST  /api/system/modules/refresh
POST  /api/system/module-folder/open
GET   /api/system/module-catalog
POST  /api/system/module-catalog/install
GET   /api/system/module-catalog/install/{jobId}
GET   /api/system/module-removals
POST  /api/system/module-removals
POST  /api/system/module-removals/undo
```

`GET /api/system/build-settings` 返回后台模块构建并发和允许范围。`PUT /api/system/build-settings` 只接受带 `X-Orderly-Action: update-build-settings` 的请求，`maxParallel` 必须是 1-4 的整数；改变只影响后续 worker 调度，不终止已经在构建的模块。

`POST /api/system/shutdown` 只接受 `X-Orderly-Action: shutdown`。存在执行中的 Action 或计划时返回 `HOST_EXECUTION_IN_PROGRESS`；接受后返回 `202` 和 `STOPPING`，随后由启动脚本清理相关子进程。

宿主功能与直执 API：

```text
GET  /api/system/features
PUT  /api/system/features/planning
POST /api/ai/actions/execute
GET  /api/ai/settings
PUT  /api/ai/settings
DELETE /api/ai/settings
POST /api/ai/settings/test
POST /api/ai/turns
POST /api/ai/plans/{planId}/confirm
GET  /api/executions
GET  /api/executions/{executionId}
POST /api/executions/{executionId}/rollback
```

`GET /api/executions` 返回宿主生成的执行历史摘要，包含可展示目标、来源、状态、步骤数及 `canRollback`/`rollbackDisabledReason`。前端不得自行按来源或状态推断回滚资格，实际回滚仍由 `/api/executions/{executionId}/rollback` 重新校验。

学习相关只读数据由 `contracts/study-data.schema.json` 约束，并通过 `scripts/validate-study-data.mjs` 校验。公共字段声明 `ownerModule`、`readOnly: true`、来源和计数，负载按 `assistant`、`materials`、`knowledge-map`、`review` 四类校验引用完整性。数据分别位于模块自身 JAR 的模块唯一资源名下，不建立集中数据目录；模块只能调用自身声明的查询。

## 首版边界

这是可运行的受控工作流切片，不是 V7 的最终发行版。真实模型需要用户临时输入 API Key；没有可用 Key 时 DeepSeek 实际连通性属于未验证项。完整版已经支持 Windows 当前用户安装和显式授权本地文件根，但尚未支持重复文件哈希清理、提醒调度、云备份、自动更新和代码签名。学习相关模块是界面参考扩展，不代表 V7 已承诺通用 AI 学习业务；其中上传、AI 整理、任务记录、自动出题和自动阅卷仍未接入。计划定义与 AI 会话保存在进程内存中；执行记录、步骤快照、输出和事件会持久化，已完成执行可跨重启查询和回滚。目录边界、离线行为和功能完成度必须在界面中如实展示，不能把规则匹配或演示数据描述为完整 AI 能力。

模块注册完全由 `Module/module_*` 源码扫描和 `target/orderly-modules/` 中的 JAR 发现完成，不维护单独的模块索引文件，也不会把模块变成 Maven reactor 成员。当前模块分发风险仍位于可执行代码信任模型：仓库没有发布者签名或权限隔离，不支持覆盖更新、替换或卸载；运行中只允许通过受控下载与本地构建追加全新业务模块。
