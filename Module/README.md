# 归序 Orderly 模块添加指南

本文说明如何向归序添加一个自包含业务模块。目标是：新增或移除某个
`Module/module_*` 源码目录后，只需要重新构建并启动程序，不需要修改框架中的
固定模块列表、业务端点、侧边栏或总览卡片。

## 1. 自动发现概要

模块从源码到运行的路径如下：

1. [`scripts/build.ps1`](../scripts/build.ps1) 扫描 `Module/module_*` 目录。
2. 每个模块目录独立执行 Maven `clean verify`；默认一次构建一个模块，
   只有显式传入大于 1 的 `-MaxParallel` 才并行。默认运行模块测试，
   只有显式传入 `-SkipTests` 或使用快速启动/模块化验收路径时才跳过。
3. 构建脚本校验模块 JAR 包含 `orderly-ui/module.json`、`orderly-ui/module.js`
   和 `orderly-ui/module.css`；声明 `icons` 时还校验对应 `orderly-ui/icons/` 资源。
4. 全部模块成功后，构建脚本才把候选 JAR 发布到 `target/orderly-modules/`；
   因此删除模块源码并重新构建后不会继续加载陈旧 JAR，模块失败也不会破坏上一套暂存。
5. 宿主启动时扫描 `orderly.modules-dir` 指向的目录，通过 `ServiceLoader` 加载
   `OrderlyModule` 执行器，并读取 JAR 中的契约和 UI 资源。
6. 前端分别从 `/api/modules` 与 `/api/system-modules` 获取业务和系统模块目录，
   并按模块 ID 加载对应 UI。

因此，新增合规模块**不需要**修改根 `pom.xml`、宿主 Java 代码或前端模块列表。

当前构建流程不生成单独的模块索引文件，运行时也不读取此类文件。模块注册只依赖
`Module/module_*` 目录扫描、运行模块 JAR 和其中的 SPI/契约资源。

## 2. 必要结构

每个模块使用一个独立目录，推荐命名为 `module_<name>`：

```text
Module/
└─ module_example/
   ├─ pom.xml
   └─ src/main/
      ├─ java/
      │  └─ com/orderly/module/example/
      │     └─ ExampleModule.java
      └─ resources/
         ├─ META-INF/services/com.orderly.kernel.OrderlyModule
         ├─ orderly-modules/example.json
         ├─ orderly-data/<moduleId>.json
         └─ orderly-ui/
            ├─ module.json
            ├─ module.js
            ├─ module.css
            ├─ icons/              # 可选模块专属单色图标
            │  └─ example.svg
            └─ assets/             # 可选通知正文图片
               └─ example.png
```

以下内容是必需的：

- `pom.xml`：模块自己的 Maven 构建文件。
- `OrderlyModule` 实现类：模块执行器。
- `META-INF/services/com.orderly.kernel.OrderlyModule`：SPI 注册文件。
- `orderly-modules/*.json`：模块工具、查询和计划规则契约。
- `orderly-ui/module.json`：侧边栏、总览卡片和前端视图元数据。
- `orderly-ui/module.js`：模块自有前端逻辑。
- `orderly-ui/module.css`：模块自有样式。

模块专属图标可选存放在 `orderly-ui/icons/`，并在 `module.json` 中登记：

```json
{
  "icons": {
    "materials": "icons/materials.svg"
  },
  "view": {
    "icon": "materials"
  }
}
```

图标只允许单文件 SVG 或 PNG，单枚不超过 256 KiB。框架内置 `file`、`check`、
`calendar`、`spark`、`route`、`modules` 等通用图标仍可直接引用，不必复制进模块。

侧栏通知如需图片，必须放入 `orderly-ui/assets/` 并通过 `assets` 映射登记。首版只允许
PNG 和 JPEG，单个图片不超过 8 MiB；运行时通过 `context.moduleAssetUrl(assetId)` 获取
本地 URL，不接受远端地址或数据 URI。

模块如果使用 `contracts/study-data.schema.json`，还必须把只读数据本体放在
自己的 `src/main/resources/orderly-data/<moduleId>.json`，不得建立集中式学习数据目录，
也不得读取其他模块的数据文件。当前 `module_fs` 用自身声明的查询暴露 `materials`
只读负载。

一个 `module_*` 目录应只对应一个模块，并只产出一个可运行 JAR。普通用户模块使用
`module_<id>`；`module_system_*` 是宿主内置受保护模块的保留前缀，用户模块不得占用。

`module_system_control` 是唯一的控制模块：它是受保护的系统模块，必须存在于每个可运行
安装中，但不能作为业务模块出现在 `/api/modules`。系统模块契约使用：

```json
{
  "moduleId": "module_system_control",
  "system": {
    "role": "MODULE_CONTROL",
    "protected": true,
    "capabilities": ["MODULE_GOVERNANCE"]
  }
}
```

`MODULE_CONTROL` 在全运行集必须唯一，并且必须声明 `MODULE_GOVERNANCE`。
`SYSTEM_SERVICE` 可用于宿主登记的系统服务，但不得声明治理能力。系统模块还必须命中
宿主内置准入清单；仅使用保留前缀或自报 `protected` 不能取得系统身份。构建脚本要求且
仅允许一个 `Module/module_system_control`，宿主启动时也会复核；缺少控制模块或出现
第二个 `MODULE_CONTROL` 都必须失败。

## 3. 命名约束

- 模块源码目录必须位于 `Module/` 下，名称以 `module_` 开头。
- 推荐目录名、JAR 名和契约中的 `moduleId` 采用一致的命名，例如
  `module_example`。
- `module_system_` 只允许宿主内置受保护模块使用；普通用户模块的目录名、JAR 名和
  `moduleId` 都不得使用该前缀。该前缀是资源管理器中的可读标记，不替代宿主准入校验。
- `moduleId` 必须匹配 `^[a-z][a-z0-9_-]{0,63}$`。
- `OrderlyModule.moduleId()` 的返回值必须与契约中的 `moduleId` 完全一致。
- 视图 ID 必须匹配 `^[a-z][a-z0-9-]{0,63}$`，推荐使用简短名称，如 `example`。
- 视图 ID 不能使用框架保留的 `overview` 或 `history`，且必须在所有模块间唯一。
- 模块 ID、动作 ID、查询 ID 和计划规则 ID 在整个运行目录内必须全局唯一。
- 动作、查询和计划规则 ID 应带模块命名空间，例如 `example.read`、
  `example.list` 和 `example.rule.read`。

## 4. 创建模块工程

可先复制现有模块作为起点：

- [`module_calendar`](module_calendar)：包含只读查询、可撤销写操作和计划规则的完整示例。
- [`module_fs`](module_fs)：显式授权文件根浏览、文本/Office/PDF 读取、默认应用打开、可回滚写入、64 MiB 上传、移动和项目回收站。
- [`module_materials`](module_materials)：包含资料文件导入、元数据搜索、回收站与恢复动作的示例。
- [`module_calendar`](module_calendar)：包含日程查询和时间修改动作的示例。

模块的 `pom.xml` 应继承仓库父 POM，并依赖 `orderly-kernel`。例如：

```xml
<parent>
    <groupId>com.orderly</groupId>
    <artifactId>orderly-parent</artifactId>
    <version>0.1.0</version>
    <relativePath>../../pom.xml</relativePath>
</parent>

<artifactId>module-example</artifactId>

<dependencies>
    <dependency>
        <groupId>com.orderly</groupId>
        <artifactId>orderly-kernel</artifactId>
        <version>${project.version}</version>
    </dependency>
</dependencies>
```

模块不得自行判定授权、执行未经确认的写操作或绕过宿主访问文件系统。授权、确认、
执行顺序、失败处理和审计由框架统一担保。

## 5. 实现模块执行器

执行器必须实现
[`OrderlyModule`](../app/kernel/src/main/java/com/orderly/kernel/OrderlyModule.java)：

- `moduleId()`：返回稳定且唯一的模块 ID。
- `initialize(ModuleRuntime)`：可选；用于幂等初始化模块自有状态。
- `query(String, Map, ModuleRuntime)`：实现契约中声明的只读查询。
- `prepareSnapshot(...)`：正向操作前收集 JSON 可序列化快照，不得产生副作用。
- `execute(...)`：执行契约声明的正向动作。
- `rollback(...)`：根据快照和正向输出执行可逆回滚。

模块只能通过传入的 `ModuleRuntime` 访问宿主提供的能力和模块数据。不要直接打开
项目数据库、保存文件路径或建立绕过宿主的 IO 通道。

在模块 JAR 中提供以下 SPI 文件：

```text
src/main/resources/META-INF/services/com.orderly.kernel.OrderlyModule
```

文件内容为实现类的完整限定名，例如：

```text
com.orderly.module.example.ExampleModule
```

文件必须位于 JAR 内相同路径，否则宿主无法发现模块执行器。

## 6. 声明模块契约

在以下位置创建模块契约：

```text
src/main/resources/orderly-modules/example.json
```

契约至少包含：

- `moduleId`
- `title`
- `description`
- `order`
- `actions`，必须是数组
- `queries`，必须是数组
- `plannerRules`，必须是数组

只有查询、没有动作的模块可以令 `actions` 和 `plannerRules` 为空数组。可参考
[`contracts/samples/valid/module.json`](../contracts/samples/valid/module.json)。

契约注意事项：

- 写操作和删除操作必须设置 `confirmationRequired: true`。
- 删除操作不要求确认词，但必须经过用户勾选确认，并且只能进入项目回收站。
- 契约不得声明静态 `aiCallable`；业务 Action 默认允许 AI 调用，由宿主动态治理。
- `outputSchema` 应声明动作输出；首版只接受契约允许的 JSON Schema 子集。
- 参数类型目前支持 `string`、`boolean` 和 `integer`。
- Query 契约不得声明静态 `aiCallable`；宿主默认允许 AI Query，并可动态关闭。关闭
  只影响 AI Query，不影响模块自身使用 Query。
- Query 可声明根类型为 `object` 的 `outputSchema`，用于校验真实只读 payload。
- Query 可声明 `display.prompt`、`fallbackLayout`、`rowPath`、`fields` 和 `emptyText`，
  用于本地可读视图及用户允许结果外发后的受控 `VIEW` 整理。
- 展示字段路径必须真实存在；提示词只能描述展示，不得执行动作、修改数据或注入代码。
- 计划规则的 `actionId` 必须指向同一模块中的动作。
- `argumentGroups` 只能映射该动作已经声明的参数，捕获组编号必须有效。
- `pathArguments` 中的参数必须声明为字符串参数，并出现在 `argumentGroups` 中。

契约是动作、参数、风险等级、确认要求和计划规则的唯一真相源。不要在 Java 代码或
前端代码中维护第二套冲突定义。

总体 AI 通过宿主顺序执行 Action 数组。后一个 Action 可使用结构化引用读取此前已
完成 Action 的 `output`。模块不得直接导入或调用其他模块，详细规则见
[`AGENTS.md`](AGENTS.md)。

## 7. 添加模块 UI

模块必须在自己的 JAR 中提供以下固定资源：

```text
orderly-ui/module.json
orderly-ui/module.js
orderly-ui/module.css
```

`module.json` 至少需要合法的 `version` 和 `view.id`。完整示例参见
[`contracts/samples/valid/module-ui.json`](../contracts/samples/valid/module-ui.json)：

```json
{
  "version": 1,
  "view": {
    "id": "example",
    "caption": "示例模块",
    "icon": "modules"
  },
  "card": {
    "title": "示例模块",
    "description": "模块自有摘要。",
    "badge": "模块数据",
    "icon": "modules",
    "queryId": "example.list",
    "countKey": "count",
    "unit": "项"
  },
  "examples": [
    { "label": "读取示例", "text": "读取示例" }
  ],
  "script": "module.js",
  "style": "module.css"
}
```

UI 约束：

- `script` 和 `style` 只能是安全的单级资源名；当前模块应使用固定的
  `module.js` 和 `module.css`。
- `card.queryId` 应指向模块声明的无必填参数查询，或返回可用的计数结果。
- 前端只从模块 JAR 读取 UI，不会从宿主 fat JAR 或框架目录加载模块业务界面。
- UI 加载失败或清单无效只应影响该模块的局部显示，不能导致其他模块不可用。
- 模块样式必须使用主题语义变量，不得硬编码颜色值。
- 模块 root 已位于宿主主内容容器内。桌面主网格只预留 `72px` 侧栏轨道；展开后的
  `272px` 侧栏是覆盖层，不改变主内容几何。模块不得读取 `--sidebar-width`、
  `--sidebar-expanded-width`，不得选择 `.app-shell`、`.app-main`、`.sidebar`、
  `#sidebar`、`#main-content`，也不得为侧栏预留固定左列。

可选设置声明位于 `module.json` 的 `settings`，可以写成字段数组或
`{ "fields": [...] }`。字段支持：

- `boolean`：默认值必须是布尔值。
- `integer`：默认值为整数，可声明 `min`、`max`，默认值必须落在范围内。
- `select`：`options` 是非空 `{value,label}` 数组，value 不得重复，默认值必须命中 option。
- `text`：默认值为文本，可声明 `minLength`、`maxLength`、`placeholder`。

字段必须有唯一 `key`、`type`、`default`，以及 `label` 或 `title`。宿主会按同一套声明
校验设置写入；模块不能自行保存第二套设置定义。

`module.js` 使用默认导出挂载视图：

```js
export default async function mount(root, context) {
    // root：模块视图容器
    // context.module / context.ui：模块契约和 UI 清单
    // context.query(...)：调用模块声明的通用查询
    // context.element / context.icon：创建主题一致的界面元素和图标
    // context.moduleAssetUrl(assetId)：读取清单 assets 登记的本地图片 URL
    // context.sidebarNotice.show(...)：显示锚定到本模块侧栏行的通知
    // context.fileRoots：宿主本地文件根授权与短时读取令牌入口
    // context.settings / context.saveSettings(...)：宿主校验后的模块设置与持久化入口
    // context.toast / context.fillCommand / context.openAiWithText / context.formatDate：
    //   宿主交互辅助能力
}
```

不要在 `app/frontend/src/app.js` 中添加该模块的固定视图映射或业务加载函数。

### 运行时侧栏通知

通知只在模块 UI 已经加载后由模块主动显示，不是常驻入口。正文和按钮可以由模块自由组合
文字、登记图片和 CSS 动效：

```js
context.sidebarNotice.show({
    key: "refresh-result",
    title: "资料已刷新",
    mode: "transient",
    durationMs: 5000,
    width: 380,
    height: 260,
    renderBody(root) {
        const heading = context.element("strong", "", "已读取最新本地资料");
        const image = context.element("img", "my-notice-image");
        image.src = context.moduleAssetUrl("hero");
        image.alt = "资料预览";
        root.append(heading, image);
    },
    actions: [{
        id: "refresh",
        label: "再次刷新",
        closeOnSelect: true,
        async onSelect() {
            await context.query("example.list");
        }
    }]
});
```

点击正文进入模块主界面；按钮区域不会触发跳转。`mode: "persistent"` 表示保持到用户
关闭或模块撤销，`mode: "transient"` 使用模块提供的 `durationMs`（允许 300 毫秒至 24 小时，超出范围由框架夹取）。多个通知可以并存，
后创建的通知层级更高。按钮仍在当前模块上下文中调用 Query/Action，不能访问其他模块。

## 8. 构建与启动

新增源码目录后，运行仓库根目录的：

```powershell
.\启动归序.cmd
```

从 GitHub Release 解压的正式离线包会在根目录携带 `maven-repository`。无参数运行
`启动归序.cmd` 时，该入口会自动使用 `-MavenOffline -BackgroundModules`，让 Maven
依赖和插件只从包内仓库读取，并先构建全部 `module_system_*` 与宿主并打开界面，再并行
构建业务模块并由单线程发布。GitHub 源码 ZIP 不包含
这个发布目录，因此它仍使用开发构建的在线 Maven 解析路径。

后台入口在框架启动前把系统模块 JAR（当前为 `module_system_control.jar`）发布到
`target/orderly-modules/`；业务模块由默认两路、可调 1-4 的 Maven worker 并行构建，
候选 JAR 由单一发布线程逐个校验并原子发布，再由宿主刷新追加。首轮构建完成后，
`scripts/watch-module-downloads.ps1` 继续发现 `Module/module_*` 新目录并逐个构建。
模组设置的“模块下载”页面从固定 GitHub 分发分支读取经过宿主校验的源码包；新模块
构建成功后可免重启追加。不能在应用运行期间替换、更新或卸载已有模块，这些操作仍返回
`RESTART_REQUIRED`。

`build.ps1` 在整个构建期间持有按仓库根路径哈希命名的跨进程互斥锁；
`modularity.ps1` 从移动源码前到恢复、重建和清理结束持有同一把锁，并与嵌套
`build.ps1` 调用可重入。默认等待上限为 120 秒，超时或获取失败会报告
`repoRoot`、锁名和原因。

前台模块构建默认串行使用共享 `.m2-repository`；当显式 `-MaxParallel` 产生的有效并发
大于 1，或后台构建设置启用并发 worker 时，每个模块 worker 在 `target/build-parallel-*`
下拥有独立可写的 Maven 本地仓库，共享预热仓库只作为 Maven 3.9+ 的只读
`maven.repo.local.tail`。后台默认并发为 2，可在系统设置中调整为 1-4。
worker 原始 `stdout` 与 `stderr` 分别保存在同一运行目录的模块日志子目录。
kernel 安装、JAR 内容检查、候选暂存发布、宿主编译和宿主 JAR 检查仍由主进程串行执行：

```powershell
.\scripts\build.ps1 -MaxParallel 3
```

需要从已有本地仓库执行严格 Maven 离线构建时：

```powershell
.\scripts\build.ps1 -Offline -MavenRepository .\.m2-repository
.\scripts\build.ps1 -Offline -MavenRepository .\.m2-repository -MaxParallel 3
```

严格离线模式会给每次 Maven 调用添加 `-o` 和指定仓库；并行 worker 不会写入共享
tail，也不会联网补件。离线范围只覆盖 Maven 构建，不代表 Python、Node 或整个应用
可以离线安装。

正式离线包解压后，也可从包根目录直接执行 `scripts/start.ps1 -MavenOffline`；
该开关默认使用包内 `maven-repository`，但不会跳过 Python 环境的正常准备。

`package-offline.ps1` 的预热调用不传 `-MaxParallel`，因此保持默认串行并让所有模块
依赖进入同一个共享仓库，随后由打包脚本完整复制。只有包内验证显式使用
`-MaxParallel > 1` 时才创建临时 worker 隔离仓库。

`target/build-parallel-*` 中的日志与显式并行时的隔离仓库用于失败复现和依赖诊断，
因此构建不会自动删除当前及历史运行目录。受控清理必须确认同一仓库没有构建、
模块化验收或启动流程正在使用相关产物，再只按 `build-parallel-*` 专用前缀处理旧目录；
不得清理整个 `target/`、`target/orderly-modules/` 或宿主 target。

如只需要使用已经构建好的模块 JAR，可执行：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1 -SkipBuild
```

注意：正常启动入口会在构建成功后发布运行模块目录，因此不要把手工放入
`target/orderly-modules/` 的 JAR 当作长期模块来源。长期模块应保留完整的
`Module/module_*` 源码目录。应用运行期间不能重建、替换或删除其模块目录；源码增删后
必须停止服务、重新构建并重启。

## 9. 验证与排查

新增模块后至少检查：

- `gate.ps1` 通过，前端和模块 UI 语法有效。
- 模块 JAR 包含 SPI 文件、契约和三个必需 UI 资源；如声明 `icons`，还需包含对应图标。
- 宿主 fat JAR 不包含该模块的 JAR、契约或 UI。
- `/api/modules` 返回新模块。
- 新模块出现在侧边栏和总览，卡片排序、拖动和键盘移动正常。
- 声明学习数据的模块必须通过 `node scripts/validate-study-data.mjs`，并确认 JAR
  内含自己的 `orderly-data/<moduleId>.json`。资源名必须带模块 ID，因为宿主聚合
  类加载器不能让多个 JAR 共用同一个根资源路径。
- `/api/modules/{moduleId}/ui/module.json`、JS/CSS 与已登记图标可访问，未登记资源返回 404。
- 契约中声明的只读查询能够通过通用查询接口执行。
- 业务 Action/Query 的 AI 可调用状态由宿主统一保存并默认开启；Query 开关不得影响
  模块自身查询。系统模块不参与业务接口治理，其中 `module_system_control` 只提供受控治理接口。
- 写操作先进入计划确认，删除操作只进入项目回收站。
- 移除模块源码并重新启动后，旧侧边栏、卡片、API 和 UI 不再出现。
- 删除全部模块目录后，程序仍可启动，侧边栏和总览显示空状态。

建议执行：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\gate.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\modularity.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\test-build-parallel.ps1
```

正式离线源码包默认要求 Git 工作树干净，且源码只从 Git 索引收集。新增背景脚本或源码必须先显式加入索引；仅本地验收脏工作树时才使用 `-AllowDirtySnapshot`：

```powershell
.\scripts\package-offline.ps1
.\scripts\package-offline.ps1 -AllowDirtySnapshot
.\scripts\verify-offline.ps1 .\target\orderly-offline\Orderly-0.1.0-offline-source.zip
```

正式干净包的 manifest 必须记录 `gitDirty=false`。`sourceTreeSha256` 是排序后的源码路径、大小和 SHA-256 的稳定摘要，验证时还会双向核对 `sourceFiles`。包生成与验证只要求 JDK、Maven 和 Java 测试环境，不要求或运行 Node/Python 测试。离线承诺只覆盖包内 Maven 构建，不代表整个应用可以离线安装。

启动测试实例后，再在另一个终端执行：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke.ps1 -BaseUrl http://127.0.0.1:18082
```

常见失败原因：

- 目录不以 `module_` 开头：构建不会扫描它。
- `pom.xml` 缺失或构建出多个 JAR：构建失败。
- SPI 文件路径或类名错误：宿主找不到执行器。
- `moduleId()` 与契约 `moduleId` 不一致：宿主拒绝契约与执行器集合不一致。
- 两个模块声明相同 ID：宿主拒绝重复模块、动作、查询或计划规则。
- UI 三件资源缺失：构建失败。
- `orderly-ui/module.json` 的资源名或视图 ID 非法：前端拒绝该模块 UI。
- 模块 CSS 使用硬编码颜色：门禁失败。

## 10. 移除模块与零模块

移除模块时，从 `Module/` 中移走对应的 `module_*` 源码目录，然后重新构建并启动。
不需要修改框架代码。构建会清空 `target/orderly-modules/`，不会继续加载旧 JAR。

删除全部业务模块也是合法状态：`module_system_control` 必须保留，宿主应正常启动，
`/api/modules` 返回空目录，侧边栏和总览显示空状态，其他框架功能不得报错。

## 11. 安全与责任边界

- 模块 JAR 是本地受信任代码，不是安全沙箱。
- 当前只支持从固定官方 GitHub 分发分支下载源码 ZIP，并由宿主校验 SHA-256、路径、
  大小和普通业务模块契约；不提供发布者签名、证书链、权限隔离、覆盖更新或卸载。
- 模块负责自己的业务能力、契约、逆操作、界面和动效声明。
- 框架负责注册、授权、确认、调度、快照、回滚、事件记录和统一外观。
- 新增能力应先更新契约、样例和校验，再实现执行器和界面。
