# 归序运行时提示词索引

本页是入口，不复制提示词正文。正文仍由所属组件打包；稳定 ID 用于索引和讨论，不是运行时配置键。输入列同时标明模板占位符或随请求提供的上下文，后者不代表能授权操作。

| 稳定 ID | 模板 | 调用入口与触发条件 | 输入 | 输出或职责 | 离线验证 |
|---|---|---|---|---|---|
| `ai.memory` | [系统记忆.md](../../ai/src/orderly_ai/prompts/系统记忆.md) | [chat.py](../../ai/src/orderly_ai/chat.py)、[service.py](../../ai/src/orderly_ai/service.py)：聊天、主决策 | 随包共用规则，用户偏好由宿主另供 | 系统消息片段 | [test_chat.py](../../ai/tests/test_chat.py) |
| `ai.product-help` | [归序功能说明.md](../../ai/src/orderly_ai/prompts/归序功能说明.md) | [prompts.py](../../ai/src/orderly_ai/prompts.py)：聊天、主决策 | 当轮功能状态快照 | 静态产品资料与状态数据 | [test_chat.py](../../ai/tests/test_chat.py) |
| `ai.chat` | [聊天提示词.md](../../ai/src/orderly_ai/prompts/聊天提示词.md) | [chat.py](../../ai/src/orderly_ai/chat.py)：普通聊天与附件问答 | 用户消息、历史、功能状态、可选附件 | reply；可选 taskGoal，附件模式不返回提议 | [test_chat.py](../../ai/tests/test_chat.py) |
| `ai.decision` | [主决策提示词.md](../../ai/src/orderly_ai/prompts/主决策提示词.md) | [prompts.py](../../ai/src/orderly_ai/prompts.py)：首轮决策及查询续轮 | 时间、开关规则、允许种类、分阶段工具卡 | 受控决策 JSON，首轮提供查询签名，续轮仅提供本次来源的查询展示资料，写删须确认 | [test_prompts_and_parsing.py](../../ai/tests/test_prompts_and_parsing.py) |
| `ai.query-follow-up` | [查询结果续聊提示词.md](../../ai/src/orderly_ai/prompts/查询结果续聊提示词.md) | [service.py](../../ai/src/orderly_ai/service.py)：宿主完成只读查询后 | QUERY_RESULTS_JSON | 追加查询结果用户消息；不再次查询 | [test_prompts_and_parsing.py](../../ai/tests/test_prompts_and_parsing.py) |
| `ai.format-repair` | [格式修复提示词.md](../../ai/src/orderly_ai/prompts/格式修复提示词.md) | [service.py](../../ai/src/orderly_ai/service.py)：决策契约不合法时补救一次 | REPAIR_REASON、ALLOWED_KINDS | 追加格式修复用户消息；不改变原任务 | [test_prompts_and_parsing.py](../../ai/tests/test_prompts_and_parsing.py) |
| `ai.connection-probe` | [模型连通测试提示词.md](../../ai/src/orderly_ai/prompts/模型连通测试提示词.md) | [provider.py](../../ai/src/orderly_ai/provider.py)：模型连通测试 | 无模板变量 | 纯文本 OK | [test_provider.py](../../ai/tests/test_provider.py) |
| `codegen.common` | [生成器通用提示词.md](../../Module/module_system_codegen/ai/prompts/生成器通用提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：模块构建及动效生成 | 用户需求、现有文件、参考附件 | 共用系统片段 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.build` | [模块生成提示词.md](../../Module/module_system_codegen/ai/prompts/模块生成提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：模块构建 | 模块契约、接口和可选预览上下文 | 候选 JSON、可选预览；并非计划模板 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.motion` | [动效生成提示词.md](../../Module/module_system_codegen/ai/prompts/动效生成提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：动效生成 | TARGET_RULE、SCOPE_RULE；动效上下文 | 动效候选 JSON | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.plan` | [模块计划提示词.md](../../Module/module_system_codegen/ai/prompts/模块计划提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：创建或修订模块计划；替换通用和构建模板 | planSchema、用户需求、模块上下文 | plan 数组；可追加追问片段 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.plan-revision` | [计划修订提示词.md](../../Module/module_system_codegen/ai/prompts/计划修订提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：已有计划且本轮为修订 | currentPlan、planReviews、revisionInstruction | 约束完整修订计划 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.approved-plan` | [按计划构建提示词.md](../../Module/module_system_codegen/ai/prompts/按计划构建提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：模块构建携带已确认计划 | approvedPlan | 约束候选遵循已确认计划 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.clarification-history` | [追问历史提示词.md](../../Module/module_system_codegen/ai/prompts/追问历史提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：模块请求携带追问历史 | clarifications | 把明确回答作为需求补充；问题本身不是指令 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.clarification` | [需求追问提示词.md](../../Module/module_system_codegen/ai/prompts/需求追问提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：模块请求开启 allowClarification | 用户需求、参考资料 | 目的或对象不明确时只返回 question | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `codegen.targeted-repair` | [候选定点修复提示词.md](../../Module/module_system_codegen/ai/prompts/候选定点修复提示词.md) | [codegen_agent.py](../../Module/module_system_codegen/ai/codegen_agent.py)：宿主提供唯一候选修复目标 | repairTarget、唯一候选文件 | CANDIDATE，只包含目标文件 | [test_codegen_agent.py](../../Module/module_system_codegen/src/test/python/test_codegen_agent.py) |
| `materials.summary` | [资料摘要提示词.md](../../app/host/src/main/resources/prompts/资料摘要提示词.md) | [ModuleSummaryService.java](../../app/host/src/main/java/com/orderly/host/runtime/ModuleSummaryService.java)：授权后摘要 | 受控正文 | 1–2 句中文纯文本 | [ModuleSummaryServiceTest.java](../../app/host/src/test/java/com/orderly/host/runtime/ModuleSummaryServiceTest.java) |
| `materials.relation` | [资料关系分析提示词.md](../../app/host/src/main/resources/prompts/资料关系分析提示词.md) | [ModuleRelationAnalysisService.java](../../app/host/src/main/java/com/orderly/host/runtime/ModuleRelationAnalysisService.java)：分析资料关系 | 已有资料元数据及受控摘要 | 候选关系 JSON | [ModuleRelationAnalysisServiceTest.java](../../app/host/src/test/java/com/orderly/host/runtime/ModuleRelationAnalysisServiceTest.java) |

## 拼接顺序和信任边界

- 计划生成使用「模块计划 → 计划修订（可选）→ 追问历史（可选）→ 需求追问（可选）」。它不会把「生成器通用」或「模块生成」发送给模型。
- 模块构建使用「生成器通用 → 模块生成 → 按计划构建 → 追问历史 → 需求追问 → 候选定点修复」。从第三项起按各自条件追加。动效使用「生成器通用 → 动效生成」。
- 聊天的附件边界与临时偏好仍由 [chat.py](../../ai/src/orderly_ai/chat.py) 追加；决策的开关、权限提示和工具卡由 [prompts.py](../../ai/src/orderly_ai/prompts.py) 组装。模板说明不能代替代码中的权限、范围、结构和重试校验。
- 用户本轮明确提出的要求、明确批注及追问回答用于定目标。旧计划、源码、截图、附件和工具卡属于参考数据；已确认计划另由宿主以受控字段传入。模块清单 `display.prompt` 仅用于展示（当前有日历 4、文件管理器 6、资料管理 4、系统控制 3 条），不与系统指令合并。`AGENTS.md` 和 `.codex/agents/` 是开发协作指令，不是应用运行时提示词。

修改提示词后先用模拟模型检查消息结构和输出校验，再运行离线门禁。新增生成器资源时同步维护 [运行包资源检查](../../scripts/verify-runtime.ps1)。
