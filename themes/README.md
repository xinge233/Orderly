# 目录主题包

归序在宿主启动时扫描 `themes/` 的直接子目录。添加、替换或移除主题目录后重启宿主生效，不需要重新构建 fat JAR，不支持运行中热加载或热卸载。当前内置 `paper`、`moss`、`night`、浅色 `study`（研习蓝）与 `empty`（空白）五个目录主题；`empty` 不覆盖任何语义变量或动效，只使用框架基础外观。

主题只提供语义取值和声明式 CSS，不改变页面结构、业务状态、授权规则或模块能力，也不得覆盖具体业务模块内部 DOM。完整字段与路径规则以 `contracts/theme.schema.json` 为准。

## 1. 目录结构与清单

```text
themes/
└─ paper/
   ├─ theme.json
   ├─ tokens.css
   ├─ motion.css
   ├─ assets/
   └─ README.md
```

- 目录名必须与 `theme.json` 的 `id` 完全一致；每个包必须包含 `theme.json`、`tokens.css` 和 `motion.css`。
- `theme.json` 必须声明 `schemaVersion: 1`，并通过 `styles` 登记 `tokens.css` 与 `motion.css`。
- 静态资源放在 `assets/`，每个文件都必须在清单 `assets` 数组中登记；允许的主动资源类型仅为 PNG、JPEG、WebP、GIF、AVIF、WOFF/WOFF2、TTF、OTF。SVG、JavaScript、远程脚本、远程样式和追踪资源不允许进入白名单。
- 主题包不能是符号链接，包内资源也不能经过链接。
- `_legacy-flat-json/` 只是迁移前的 JSON 归档，不会被宿主发现。
- 目录级只允许一个可用主题声明 `default: true`；重复 id 或多个默认主题会阻止宿主启动。

```json
{
  "schemaVersion": 1,
  "id": "paper",
  "label": "纸页",
  "note": "温暖明亮",
  "order": 10,
  "default": true,
  "colorScheme": "light",
  "browserColor": "#f3efe7",
  "styles": ["tokens.css", "motion.css"],
  "aiIconAssets": {
    "spark": "assets/ai/icons/spark.png",
    "route": "assets/ai/icons/route.png",
    "shield": "assets/ai/icons/shield.png",
    "modules": "assets/ai/icons/modules.png"
  },
  "assets": [
    "assets/paper-grain.webp",
    "assets/ai/icons/spark.png",
    "assets/ai/icons/route.png",
    "assets/ai/icons/shield.png",
    "assets/ai/icons/modules.png"
  ]
}
```

`aiIconAssets` 只接受 `spark`、`route`、`shield`、`modules` 四个固定 ID，路径必须同时登记在 `assets`。PNG 应为透明单色 alpha mask，前端以 `currentColor` 着色，不直接显示像素颜色；用户选择的是图标 ID，切换主题后保持同一 ID 只替换贴图。字段缺失、某个 ID 未登记或加载失败时，AI Dock 回退框架通用图形。AI 身份图标只用于收起态入口、展开后的生成按钮和设置页图标预览，其余通用图标仍属框架。

文件职责：`theme.json` 登记元数据与资源；`tokens.css` 负责颜色、字体、圆角、间距、时长和缓动等语义变量；`motion.css` 负责公开动效挂点的关键帧、过渡和组合动画。主题 CSS 必须写入 `@layer orderly.theme { ... }`，并使用 `html[data-theme="<主题 id>"]` 限定作用范围。

## 2. 可调整的外观变量

未声明的变量继承框架基础值，基础值定义在 `app/frontend/styles/tokens.css`。主题按实际设计需要覆写，不必复制完整令牌表。

| 变量组 | 用途 |
|---|---|
| `--color-canvas`、`--color-canvas-deep` | 应用画布与深层衬底 |
| `--color-sidebar` | 左侧导航背景 |
| `--color-surface`、`--color-surface-raised`、`--color-surface-muted`、`--color-surface-strong` | 卡片、浮层、次要分区和选中表面 |
| `--color-text`、`--color-text-soft`、`--color-text-faint` | 正文、次级说明和最低层级文本 |
| `--color-line`、`--color-line-strong` | 分隔线、边框和聚焦边界 |
| `--color-accent`、`--color-accent-strong`、`--color-accent-soft`、`--color-accent-contrast` | 主操作与强调 |
| `--color-secondary`、`--color-secondary-soft` | 辅助分类与次强调 |
| `--color-safe`、`--color-warning`、`--color-danger` 及各自 `-soft` | 成功、等待、失败语义色 |
| `--color-focus`、`--color-overlay` | 键盘焦点环、遮罩与投影底色 |
| `--font-ui`、`--font-display`、`--font-mono` | 界面、展示标题和等宽字体 |
| `--font-size-caption` 至 `--font-size-panel-title` | 辅助文字到面板标题的字号梯度 |
| `--radius-xs` 至 `--radius-xl`、`--space-1` 至 `--space-12` | 圆角与统一间距 |
| `--shadow-soft`、`--shadow-card`、`--grid-line` | 阴影与背景网格线 |

约束：

- `--color-text-faint` 仍应保持可读；主操作文字与背景、正文与卡片背景、焦点与相邻背景应达到可辨识对比度。状态色不能只作装饰替换，成功、警告和失败必须在文字、图标或状态标签之外保持一致语义。
- 不要把间距改成页面专用像素组合，也不要为某个模块增加独立间距。修改圆角或间距后必须重新检查卡片、弹窗、按钮、表格和窄屏布局。
- 本地字体必须放入 `assets/` 并登记，不得引用远程字体服务。

以下令牌属于运行时安全或结构性约束，普通主题不应覆写；确需修改时作为框架布局任务单独评估：

| 保留项 | 原因 |
|---|---|
| `--duration-fast`、`--duration-normal`、`--duration-slow`、`--duration-sidebar`、`--duration-ai-call` | 由程序三档动效统一控制，主题写死会让关闭动效失效 |
| `--sidebar-width`、`--sidebar-expanded-width`、`--sidebar-row-height`、`--sidebar-icon-size` | 维持桌面 72px 轨道、272px 覆盖层和移动抽屉几何 |
| `--ai-*` 面板与入口尺寸 | 维持 AI Dock 的拖动、吸附、展开和窄屏边界 |
| `--mobile-toolbar-height`、`--content-max` | 维持移动工具栏和主内容宽度约束 |

## 3. 动效挂点与限制

主题只能选择框架公开挂点：

| 挂点 | 常用状态 | 适合的动效 |
|---|---|---|
| `app-shell` | `ready`、`busy` | 全局忙碌提示、低强度状态反馈 |
| `sidebar` | `collapsed`、`expanded`、`open`、`attention` | 桌面 `clip-path` 展开、移动 `transform`、短暂注意提示 |
| `main` | `loading`、`view-change`、`error` | 加载指示、视图切换、错误出现 |
| `history-view` | `data-view="timeline"`、`data-view="summary"` | 切换器选中底板滑动和文字颜色过渡 |
| `overview` | `entering` | 总览内容首次进入 |
| `module-card` | `entering`、`reordering` | 卡片进入、拖动排序和落位反馈 |
| `settings-dialog` | `open`、`closing`、`closed` | 设置弹窗出现和退场 |
| `module-sidebar-notice` | `opening`、`open`、`closing` | 模块通知出现、停留和退场 |
| `ai-dialog` | `data-mode`、`data-composer`、`data-panel`、`data-popover` | AI 入口、输入区、计划面板和运行状态 |
| `feedback` | `idle`、`success`、`error`、`running` | 提示条出现、结果反馈和目标提示 |

```css
@layer orderly.theme {
    html[data-theme="my-theme"] [data-motion-scope="main"][data-motion-state="view-change"] {
        animation: my-view-enter var(--duration-normal) var(--ease-out) both;
    }

    html[data-theme="my-theme"] [data-motion-scope="sidebar"] {
        transition: clip-path var(--duration-sidebar) var(--ease-out);
    }

    @media (max-width: 820px) {
        html[data-theme="my-theme"] [data-motion-scope="sidebar"] {
            transition: transform var(--duration-normal) var(--ease-out);
        }
    }

    @keyframes my-view-enter {
        from { opacity: 0; transform: translateY(10px); }
        to { opacity: 1; transform: translateY(0); }
    }
}
```

- 动效必须使用框架时长与缓动变量，不得写死秒数或毫秒数；关键帧应使用主题前缀命名。
- 桌面 `sidebar` 是固定 272px 覆盖层，主内容网格始终只预留 72px；收起与展开只通过 `clip-path: inset(...)` 过渡，不再动画 `width`、内边距、文字或高度。72px 轨道边线由侧栏背景层绘制，展开态清除该背景线并保留覆盖层自身右边框，不得用覆盖内容的伪元素制造边线。移动抽屉使用 `clip-path: none` 和独立 `transform`。基础 `app.css` 不声明过渡。`attention` 是短暂覆盖状态，结束后必须回到真实的 `expanded` 或 `collapsed`。
- 动效只由程序内 `gentle`、`minimal`、`none` 三档控制，系统 `prefers-reduced-motion` 完全不参与；默认 `--duration-sidebar` 为 `200ms`，克制档 `110ms`，关闭档 `0ms`。根代码保留 `orderly.safety` 层，只在关闭档强制关闭动画、过渡和滚动行为，主题不得用 `!important` 绕过。
- 不得让进入、退出、加载或错误状态依赖动画结束才显示；关闭动效后内容必须立即可见。持续动画只用于真实的加载、运行或等待状态，不得用动画掩盖失败、空数据或未接入能力。
- 模块导航不常驻显示数量。AI 调用期间框架只在对应 `.nav-item--module` 内显示临时进度线与勾/叉结果，主题不得改写其内部结构。

## 4. 资源与选择器边界

- 主题 CSS 可直接引用已登记的相对资源。样式表经 `/api/themes/{id}/assets/tokens.css` 提供，因此 `tokens.css` 内的 `url("assets/paper-grain.webp")` 会解析为 `/api/themes/{id}/assets/assets/paper-grain.webp`：

```css
html[data-theme="paper"] body {
    background-image: url("assets/paper-grain.webp");
}
```

- 不要在自定义属性中保存 `url(...)` 后再由基础样式消费，例如 `--theme-texture: url("assets/...")`。浏览器会按实际消费该变量的基础样式表位置解析相对 URL，可能请求错误路径。相对资源 URL 应直接声明在主题自己的 `tokens.css` 或 `motion.css` 中。
- 不得选择 `module-view`、业务模块内部类名或宿主数据节点；不得通过 `display: none`、`visibility: hidden` 或 `content` 增删业务文案；不得修改授权、确认、删除、快照、回滚、模块发现或文件访问语义。

## 5. 局部错误与回退

清单损坏、版本不支持、缺少样式、路径越界、链接资源或不可读资源只会让对应主题不可用，并出现在设置页的局部错误区域，其他主题仍可加载。`GET /api/themes` 返回 `{items, issues, builtInFallbackActive}`。

前端应用顺序固定为：当前可用主题 → 可用默认主题 → 内置安全外观，不会自动选择排序后的第一项兜底。前端不得保存第二套静态主题列表。

## 6. 交付前检查

| 检查项 | 最低要求 |
|---|---|
| 主题清单 | `id` 与目录一致，样式和资源全部登记，最多一个可用默认主题 |
| 资源 | 无 SVG、JavaScript、外部 URL、路径逃逸或未登记文件 |
| 对比度 | 正文、辅助文字、主操作、状态和焦点在桌面与窄屏均可辨识 |
| 布局 | 常用桌面宽度和 390px 左右窄屏无横向溢出、遮挡或不可操作控件 |
| 动效三档 | “灵动”“克制”“关闭”均可切换；关闭后全部状态与内容仍可见 |
| 侧栏 | 桌面裁切、移动抽屉、键盘焦点和展开后的内部控件正常 |
| 模块隔离 | 主题不按模块写特判，不选择模块内部 DOM |
| 回退 | 主题 CSS 加载失败时不影响其他主题和内置安全外观 |

新增或替换主题后需要重启宿主，宿主运行中不支持热加载主题。
