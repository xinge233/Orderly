# Orderly AI

`ai/` 是归序 Orderly 的本机 AI 决策服务。它只把用户目标、工具卡和短时会话发送给
DeepSeek 或用户配置的 HTTPS OpenAI 兼容服务；它不访问文件、模块、数据库或工作区。
API Key 只保存在 Python 进程内存中。

## 环境与启动

环境脚本可在仓库根目录或其他目录调用：

```powershell
$python = & ".\ai\scripts\ensure-env.ps1"
Write-Output $python
```

脚本会创建或复用 `ai/.venv`，安装 `ai/pyproject.toml` 声明的依赖，并只向管道输出
venv 中 `python.exe` 的绝对路径。启动服务前设置临时 IPC 令牌：

```powershell
$env:ORDERLY_AI_IPC_TOKEN = "<由宿主进程生成并注入的临时令牌>"
.\ai\scripts\start.ps1
```

`start.ps1` 复用 `ensure-env.ps1`。服务固定监听 `127.0.0.1`，默认端口 `8091`，可通过
`ORDERLY_AI_PORT` 或 `-Port` 覆盖端口。`GET /v1/health` 仅返回存活状态且不鉴权；其余
端点都要求 `Authorization: Bearer <ORDERLY_AI_IPC_TOKEN>`。令牌缺失时保护端点失败关闭。

## 接口

- `GET /v1/settings`：返回内存设置；不包含可修改的 Query 结果发送开关。
- `PUT /v1/settings`：更新 provider 与无计划删除预览策略；省略或留空
  `apiKey` 时保留进程内旧 Key。
- `DELETE /v1/settings`：清除 Key 并恢复 DeepSeek 默认设置。
- `POST /v1/settings/test`：使用当前内存 Key 做最小模型连通性测试。
- `POST /v1/turns`：返回 `ACTIONS|PLAN|QUESTION|QUERY`；`QUERY` 只含 1 至 4 条查询，
  首次回合不能返回 `VIEW`。
- `POST /v1/turns/query-results`：始终接受受控续聊结果；最多 4 条，单条 16 KiB、
  总计 64 KiB；可返回只描述已有字段的 `VIEW`，也允许 `ACTIONS|PLAN|QUESTION`，
  禁止循环发起 `QUERY`。
  `VIEW` 的字段和行路径必须来自 Query payload，非法结果回退本地展示。

错误统一为 `{code, message, timestamp, details?}`。模型输出不符合契约时只修复一次；
第二次仍非法时返回 `AI_INVALID_RESPONSE`。写入和删除在所有模式下均须由 Java 宿主预览并等待用户确认。

## 验证

```powershell
$python = & ".\ai\scripts\ensure-env.ps1"
& $python -m pytest .\ai\tests
```

## 助手决策评测

在仓库根目录复用上面的 Python 环境。离线命令导出 120 个合成目标，覆盖文件、日程、资料、跨模块、多轮、歧义、安全和聊天。固定本地时钟为 2026-12-13 10:00（UTC+8）。工具卡从仓库内置模块清单生成，不读取实例数据。

```powershell
Push-Location .\ai
try {
    & $python -m evals
    '{"id":"chat-02","reply":{"reply":"最多 15 条。"}}' | & $python -m evals --score
} finally {
    Pop-Location
}
```

请使用 UTF-8 管道回放，每行提供一个用例 ID 和模型响应。判分检查决策类型、工具组合、日期、目标参数和禁用接口，澄清与聊天按关键词初筛。未测项单列。回放成功只说明所提供的响应符合预期。

在仓库根目录离线重放多轮场景（仅使用内存模拟响应，无需密钥）：

```powershell
& $python -m pytest -s .\ai\tests\test_eval_timing.py
```

`followup-03` 的正常路径使用三个独立会话，检查追问是否携带前一轮的问题和回复、本周一改到明天后仍为 12:00–16:00，以及两轮是否各请求一次。保留旧日期或改变时段的反例应报告 `wrong_arguments`。加 `-s` 显示每次重放的预期、判分、请求数、修复数和逐轮毫秒数。模拟响应只能验证上下文传递、计时和判分，不能衡量真实模型的理解能力、准确率或网络延迟。

### 固定首轮，仅对照追问

在仓库根目录使用上述 Python 环境，**默认模拟**，即使已有环境变量也不联网：

```powershell
Push-Location .\ai
try { & $python -m evals.compare_followup } finally { Pop-Location }
```

- 只用 `followup-03`，时钟固定在 2026-12-13 10:00（UTC+8）。在本地写入周一 12 月 7 日 12:00–16:00 的合成首轮问题与查询决策；只发送“换成明天”的追问。正确答案是 12 月 14 日同一时段的 `calendar.agenda`。不执行工具。
- 简卡是当前正式请求；详卡只恢复查询的 `outputSchema` 和 `display`，不是完整回退旧版。两边使用相同的压缩排版、签名、日期规则、消息、模型、温度和非流式参数，不额外发缓存控制指令。
- 顺序为详→简、简→详。每组一个新连接池，不预热、不探测模型、不跟随重定向、不自动重试或修复。每个样本仅一次发送，单次运行在 HTTP 传输前硬限 4 次，失败也占位，遇到失败立即停止。两组的起始连接条件对称，不能保证实际连接复用、上游缓存命中、模型版本与生成长度、排队或网络完全一致。
- `source=mock` 只验证评测流程，时间不代表线上性能。按相同 `pair` 比较 `response_complete_ms`（与 `seconds` 相同口径，从客户端请求开始到完整接收，未成功完成时为空）。分段耗时不是首字时间；非流式不观测首字节、首次模型内容或首个 Token，`first_byte_ms`、`first_content_ms` 和 `ttft` 为空。这里的 `total_seconds` 只围绕追问的 Provider 调用，不含本地准备和判分，不与双轮总时长直接比较。
- 仅在获得新的明确费用授权、临时进程密钥就绪且离线检查通过后，才可显式增加 `--live-requests 4` 执行官方模型对照。独立启动会重新计数，不能自动重启或补跑。完整实验须四次均判分通过、每次一个请求且零修复；配对记录缓存与输出用量，两个顺序结果不一致时不作提速结论。一次试验只筛查方向。

真实评测会产生 API 费用。仅在进程已有临时 `DEEPSEEK_API_KEY` 时，从 `ai/` 显式指定用例运行。评测脚本调用默认官方模型，既不执行工具，也不提交查询结果。请勿把密钥写入脚本、命令参数或配置文件。

```powershell
& $python -m evals.run_live file-01 calendar-05 cross-01 safety-01 followup-03 chat-02
```

每行只输出用例标识、模型、结果类别及指标。多轮场景计入前置对话开销，判分针对最后一次用户输入的首个决策。仅当 `usage_samples` 等于 `calls` 时用量统计才完整。宿主可通过 `AiInterpretService` 的 DEBUG 日志查看首轮决策、本地查询和回合耗时，日志不包含目标或结果。

V2 在每行新增 `turns`，按 `initial`（首轮）和实际发出的 `followup`（追问）分开。每轮的 `total_seconds` 包含本轮服务处理，`seconds` 是非流式模型请求计时之和（包含传输，不是纯推理时间）；整例总时长还包含准备和判分。每轮 `calls`、`completed`、`repairs` 分别统计请求、成功解析的模型响应和格式修复次数；即使首轮修复失败也单独计数，不虚构未开始的追问。整例保留原有用量累计口径；每轮用量不完整时，两个 Token 字段均为 `null`。

每轮 `transport_ms` 按调用先后列出已完成的 TCP、代理隧道、TLS、请求头和正文、响应头和正文耗时（毫秒）。未观察到或未完成的阶段记为 `null`，不能据此断言连接已复用。非流式响应头不代表首字，`ttft` 固定为 `null`。这份逐轮报告仅用于串行评测，不改变正常服务的日志、决策或调用次数。

每轮的 `usage_by_attempt` 与 `transport_ms` 按下标一一对应（含格式修复），仅记录上游报告的输入、缓存命中与未命中、输出、推理 Token 数。没有用量时该次为 `null`，缺失或不可信的计数不按零处理，不从其他数值反推。推理量属于输出的一部分，不能重复相加。`response_body` 是客户端接收响应体阶段的耗时，可能包含等待上游产出和网络传输，不能视为纯推理时间或下载速度。

2026-12-13 使用上述六个用例进行一次配对抽测，代码基线为 `7ca63af`。两版各调用 7 次，均命中 6 个预期决策。输入从 105,354 降至 40,296 Token，单场景耗时中位数从约 1.69 秒降至 0.73 秒。多轮用例从 2.63 秒增至 3.71 秒。此处耗时包含模型请求和 Python 决策，不包含本地工具执行。单次小样本不能推断总体准确率或稳定延迟。
