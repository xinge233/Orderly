from __future__ import annotations

import importlib.util
import sys
import json
from pathlib import Path

import pytest


SCRIPT = Path(__file__).resolve().parents[3] / "ai" / "codegen_agent.py"
PROMPTS = SCRIPT.parent / "prompts"


def load_agent():
    spec = importlib.util.spec_from_file_location("codegen_agent", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module



def test_revision_sends_only_current_plan_and_review_fields(monkeypatch):
    agent = load_agent()
    captured = {}

    def complete(**request):
        captured.update(request)
        return '{"plan":[{"title":"Updated","detail":"Keep the approved behavior"}]}'

    monkeypatch.setattr(agent, "_complete", complete)
    planned = {"title": "Current", "detail": "Step before revision"}
    review = {"index": 0, "comment": "Check dependencies", "rejected": True}
    payload = {
        "mode": "module",
        "prompt": "Original request",
        "planSchema": {"type": "array"},
        "planRevision": {
            "instruction": "Replace the step",
            "plan": [{**planned, "history": "private plan archive"}],
            "reviews": [{**review, "history": "private review archive"}],
            "history": "private revision archive",
        },
        "planHistory": ["private draft archive"],
    }
    assert agent.build_proposal(payload)["plan"][0]["title"] == "Updated"
    request = json.loads(captured["user_content"])
    assert request["currentPlan"] == [planned]
    assert request["planReviews"] == [review]
    assert request["revisionInstruction"] == "Replace the step"
    assert "不得原样恢复" in captured["system_prompt"]
    assert "private" not in captured["user_content"]

    payload.pop("planRevision")
    agent.build_proposal(payload)
    assert "currentPlan" not in json.loads(captured["user_content"])
    assert "private" not in captured["user_content"]


def test_normalizes_steps_and_rejects_duplicate_paths():
    agent = load_agent()
    proposal = agent._normalize_proposal(
        {
            "moduleId": "module_demo",
            "summary": "candidate",
            "steps": [
                {
                    "title": "contract",
                    "path": "src/main/resources/orderly-modules/module_demo.json",
                    "content": "{}",
                }
            ],
        },
        mode="module",
        target_module="",
    )

    assert proposal["moduleId"] == "module_demo"
    assert (
        proposal["steps"][0]["path"]
        == "src/main/resources/orderly-modules/module_demo.json"
    )

    with pytest.raises(ValueError, match="重复"):
        agent._normalize_proposal(
            {
                "summary": "candidate",
                "steps": [
                    {"path": "a.txt", "content": "a"},
                    {"path": "a.txt", "content": "b"},
                ],
            },
            mode="module",
            target_module="module_demo",
        )


@pytest.mark.parametrize(
    "path",
    ["../escape.css", "/absolute.css", "C:/escape.css", "a/../b.css", ""],
)
def test_rejects_unsafe_relative_paths(path):
    agent = load_agent()

    with pytest.raises(ValueError):
        agent._safe_relative_path(path)


def test_prompts_use_packaged_maven_resource_paths():
    agent = load_agent()
    module_prompt = agent._system_prompt(
        mode="module",
        target_module="",
        motion_target="",
        theme_id="paper",
    )
    motion_prompt = agent._system_prompt(
        mode="motion",
        target_module="module_demo",
        motion_target="module",
        theme_id="paper",
    )

    assert "src/main/resources/orderly-ui/module.json" in module_prompt
    assert "不要使用根目录级的 orderly-modules" in module_prompt
    assert "export default async function mount" in module_prompt
    assert '"version":1' in module_prompt
    assert "不要使用 schemaVersion" in module_prompt
    assert "JSON Schema" in module_prompt
    assert "outputSchema" in module_prompt
    assert "src/main/resources/orderly-ui/module.js" in motion_prompt
    assert "src/main/resources/orderly-ui/module.json" in motion_prompt
    assert "motionAnnotations" in motion_prompt
    assert "sourceHint" in motion_prompt
    framework_motion_prompt = agent._system_prompt(
        mode="motion",
        target_module="",
        motion_target="framework",
        theme_id="paper",
    )
    assert '必须恰好是 "motion.css" 或 "tokens.css"' in framework_motion_prompt
    assert "themes/..." in framework_motion_prompt


def test_module_prompt_treats_sidebar_as_overlay_outside_module_layout():
    agent = load_agent()
    module_prompt = agent._system_prompt(
        mode="module",
        target_module="",
        motion_target="",
        theme_id="paper",
    )

    assert "模块 root 已位于宿主 #main-content 内" in module_prompt
    assert "真实左边界是 72px 侧栏轨道" in module_prompt
    assert "展开侧栏的 272px 是覆盖层" in module_prompt
    assert "--sidebar-width" in module_prompt
    assert "--sidebar-expanded-width" in module_prompt
    assert ".app-shell" in module_prompt
    assert ".app-main" in module_prompt
    assert ".sidebar" in module_prompt
    assert "#sidebar" in module_prompt
    assert "#main-content" in module_prompt
    assert "不得为侧栏预留固定左列" in module_prompt


def test_prompts_are_loaded_from_module_markdown_files():
    agent = load_agent()
    assert PROMPTS.joinpath("生成器通用提示词.md").is_file()
    assert PROMPTS.joinpath("模块生成提示词.md").is_file()
    assert PROMPTS.joinpath("动效生成提示词.md").is_file()

    common = agent._prompt("生成器通用提示词.md")
    module_prompt = agent._system_prompt(
        mode="module",
        target_module="",
        motion_target="module",
        theme_id="",
    )
    motion_prompt = agent._system_prompt(
        mode="motion",
        target_module="module_fs",
        motion_target="module",
        theme_id="",
    )

    assert common in module_prompt
    assert "{{TARGET_RULE}}" not in motion_prompt
    assert "所选模块为 module_fs。" in motion_prompt


def test_missing_module_prompt_fails_closed(monkeypatch, tmp_path):
    agent = load_agent()
    monkeypatch.setattr(agent, "PROMPTS_ROOT", tmp_path)

    with pytest.raises(ValueError, match="缺少或无法读取生成器提示词"):
        agent._system_prompt(
            mode="module",
            target_module="",
            motion_target="module",
            theme_id="",
        )


def test_normalizes_motion_nodes_and_annotations_with_bounds():
    agent = load_agent()
    nodes = agent._motion_nodes([
        {
            "node": "motion-node-1",
            "tag": "article",
            "selector": '[data-orderly-motion-node="motion-node-1"]',
            "classes": "study-card",
            "text": "复习第三章",
            "sourceHint": "module.js:182",
            "overlap": 0.82,
        },
        {"node": "", "tag": "section"},
    ])
    annotations = agent._motion_annotations([
        {
            "annotationId": "annotation-1",
            "kind": "rect",
            "points": [[-1, 0.4], [1.2, 0.8]],
            "text": "任务卡片",
            "nodes": nodes,
        }
    ])

    assert nodes[0]["node"] == "motion-node-1"
    assert nodes[0]["overlap"] == 0.82
    assert annotations[0]["annotationId"] == "annotation-1"
    assert annotations[0]["points"] == [[0.0, 0.4], [1.0, 0.8]]
    assert annotations[0]["nodes"][0]["sourceHint"] == "module.js:182"


def test_rejects_invalid_motion_annotation_without_points():
    agent = load_agent()
    assert agent._motion_annotations([
        {"annotationId": "bad", "kind": "rect", "points": []}
    ]) == []


def test_passes_host_references_to_model(monkeypatch):
    agent = load_agent()
    schema = {"required": ["plannerRules"], "properties": {"plannerRules": {"type": "array"}}}
    spi = ["com.orderly.kernel.ModuleResult execute(com.orderly.kernel.ModuleInvocation)"]
    variables = ["--duration-fast", "--ease-out"]
    theme_variables = ["--color-surface"]
    java_api = {"ModuleResult": ["ModuleResult(java.lang.String, java.util.Map)"]}
    ui_schema = {"required": ["version", "view"]}

    def complete(*, system_prompt, user_content):
        context = json.loads(user_content)
        assert context["moduleSchema"] == schema
        assert context["moduleSpi"] == spi
        assert context["motionVariables"] == variables
        assert context["themeVariables"] == theme_variables
        assert context["moduleJavaApi"] == java_api
        assert context["moduleUiSchema"] == ui_schema
        assert "不得读取系统 prefers-reduced-motion" in system_prompt
        assert "existingFiles、referenceAttachments" in system_prompt
        assert "禁止调用上下文和现有源码中均未证实存在" in system_prompt
        assert "Query 与 prepareSnapshot(...) 必须只读" in system_prompt
        assert "parameters: []" in system_prompt
        assert "参数类型和返回类型一致" in system_prompt
        return '{"moduleId":"module_demo","summary":"demo","steps":[{"path":"pom.xml","content":"body"}]}'

    monkeypatch.setattr(agent, "_complete", complete)
    assert agent.build_proposal({
        "mode": "module",
        "prompt": "create a module",
        "moduleSchema": schema,
        "moduleSpi": spi,
        "motionVariables": variables,
        "themeVariables": theme_variables,
        "moduleJavaApi": java_api,
        "moduleUiSchema": ui_schema,
    })["moduleId"] == "module_demo"


def test_no_candidate_requires_a_fixed_reason_and_no_file_steps():
    agent = load_agent()
    proposal = {"kind": "NO_CANDIDATE", "reason": "TARGET_UNCLEAR"}
    assert agent._normalize_proposal(proposal, mode="module", target_module="") == proposal
    for invalid in ({**proposal, "steps": []}, {**proposal, "reason": "private input"}):
        with pytest.raises(agent.ProposalFailure):
            agent._normalize_proposal(invalid, mode="module", target_module="")


def test_model_budget_counts_serialized_text_and_preserves_attachments(monkeypatch):
    agent = load_agent()
    monkeypatch.setattr(agent, "MAX_MODEL_MESSAGE_CHARS", 240)
    attachment = {"name": "需求.md", "content": '中文"\\内容'}
    context = {"existingFiles": {}, "referenceAttachments": [attachment]}
    files = {"pom.xml": "<project/>", "notes.txt": '"' * 200}
    message = agent._fit_user_message(context, files, "module", "", ["older.md"])
    assert len(message) <= 240
    payload = json.loads(message)
    assert payload["existingFiles"] == {"pom.xml": "<project/>"}
    assert payload["referenceAttachments"] == [attachment]
    assert payload["omittedReferenceFiles"] == ["notes.txt", "older.md"]
    for attachments in ([], [attachment]):
        with pytest.raises(agent.ProposalFailure, match="context_budget"):
            agent._fit_user_message(
                {"existingFiles": {}, "referenceAttachments": attachments},
                {"pom.xml": "中文" * 200}, "module", "", [],
            )



def test_interactive_preview_emits_ordered_frames_before_the_final_proposal(monkeypatch, capsys):
    import base64

    agent = load_agent()
    layout = {"title": '任务 "previewStyle": {待办}', "layout": "dashboard", "sections": [
        {"title": "今日", "kind": "list", "items": ["备份\\文件", "检查"]},
    ]}
    style = {"palette": "green", "density": "compact"}
    proposal = {"kind": "CANDIDATE", "moduleId": "module_demo", "summary": "candidate", "steps": [
        {"title": "script", "path": "src/main/resources/orderly-ui/module.js", "content": "private source"},
    ]}
    completion = json.dumps({"previewLayout": layout, "previewStyle": style, **proposal})

    def ndjson(event):
        return (json.dumps(event) + "\n").encode()

    def frames():
        lines = capsys.readouterr().err.splitlines()
        assert all(line.startswith("ORDERLY_CODEGEN_PREVIEW=") and len(line) + 2 <= 16384 for line in lines)
        return [json.loads(base64.b64decode(line.partition("=")[2], validate=True)) for line in lines]

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def readline(self, _limit):
            return next(stream, b"")

    def events():
        for char in '{"previewLayout":' + json.dumps(layout):
            yield ndjson({"type": "content_delta", "content": char})
        assert frames() == [{"stage": "LAYOUT", "layout": layout}]
        yield ndjson({"type": "content_delta", "content": ',"previewStyle":' + json.dumps(style)})
        assert frames() == [{"stage": "STYLE", "layout": layout, "style": style}]
        yield ndjson({"type": "result", "content": completion})

    stream = events()

    def urlopen(req, timeout):
        body = json.loads(req.data)
        assert body["includeContentDeltas"] is True
        assert json.loads(body["messages"][0]["content"])["request"]["interactivePreview"] is True
        return Response()

    monkeypatch.setenv("ORDERLY_AI_SERVICE_URL", "http://127.0.0.1:12345")
    monkeypatch.setenv("ORDERLY_AI_IPC_TOKEN", "ipc-token")
    monkeypatch.setattr(agent.request, "urlopen", urlopen)
    assert agent.build_proposal({"mode": "module", "prompt": "任务", "interactivePreview": True}) == proposal
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("case", ["nested", "invalid", "duplicate", "oversized", "no_candidate"])
def test_preview_ignores_unusable_leading_fields(case, capsys):
    agent = load_agent()
    layout = {"title": "Demo", "layout": "list", "sections": []}
    if case == "nested":
        content = json.dumps({"summary": json.dumps({"previewLayout": layout}), "previewLayout": layout})
    elif case == "invalid":
        content = json.dumps({"previewLayout": {**layout, "title": "x" * 81}})
    elif case == "duplicate":
        content = '{"previewLayout":{"title":"a","title":"b","layout":"list","sections":[]}}'
    elif case == "oversized":
        section = {"title": "🧪" * 80, "kind": "list", "items": ["🧪" * 100] * 6}
        content = json.dumps({"previewLayout": {**layout, "sections": [section] * 6}})
    else:
        content = json.dumps({"kind": "NO_CANDIDATE", "reason": "TARGET_UNCLEAR"})
    preview = agent._PreviewStream()
    preview.feed(content)
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("mode, enabled", [("module", False), ("module", "true"), ("motion", True)])
def test_preview_opts_in_only_for_interactive_module_requests(monkeypatch, mode, enabled):
    agent = load_agent()
    proposal = {"kind": "NO_CANDIDATE", "reason": "TARGET_UNCLEAR"}

    def complete(*, system_prompt, user_content):
        assert "interactivePreview" not in json.loads(user_content)["request"]
        return json.dumps(proposal)

    monkeypatch.setattr(agent, "_complete", complete)
    assert agent.build_proposal({"mode": mode, "prompt": "demo", "interactivePreview": enabled}) == proposal


def test_stream_reports_estimated_and_provider_token_samples(monkeypatch, capsys):
    import io

    agent = load_agent()
    ticks = iter([10.0, 11.0, 12.0])
    monkeypatch.setattr(agent, "time", type("Clock", (), {"monotonic": staticmethod(lambda: next(ticks))}))
    events = [
        {"type": "content_delta", "content": "1234"},
        {"type": "content_delta", "content": "中文"},
        {"type": "content_delta", "content": "abcd", "completionTokens": 12},
        {"type": "result", "content": "proposal", "completionTokens": 15, "generationDurationMs": 2500},
    ]
    response = io.BytesIO(b"".join(json.dumps(event).encode() + b"\n" for event in events))
    assert agent._read_completion(response, preview=agent._PreviewStream()) == "proposal"
    assert capsys.readouterr().err.splitlines() == [
        "ORDERLY_CODEGEN_USAGE=3,1000,estimated",
        "ORDERLY_CODEGEN_USAGE=12,2000,live",
        "ORDERLY_CODEGEN_USAGE=15,2500",
    ]


def test_oversized_module_catalog_preserves_target_source(monkeypatch):
    agent = load_agent()
    monkeypatch.setattr(agent, "MAX_MODEL_MESSAGE_CHARS", 500)
    source = {"src/main/resources/orderly-ui/module.js": "export default function mount() {}"}
    catalog = [{"moduleId": "module_other", "title": "Other", "actions": ["x" * 800]}]
    context = {"existingFiles": {}, "moduleCatalog": catalog}
    result = json.loads(agent._fit_user_message(context, source, "module", "module_demo", []))
    assert result["existingFiles"] == source
    assert result["moduleCatalog"] == [{"moduleId": "module_other", "title": "Other"}]


@pytest.mark.parametrize("kind, suffix", [("RemoteProtocolError", ":RemoteProtocolError"), ("untrusted", "")])
def test_model_response_failure_carries_only_known_error_types(kind, suffix):
    agent = load_agent()

    class FakeStream:
        def readline(self, _limit):
            return (json.dumps({"type": "error", "stage": "response_body", "errorType": kind}) + "\n").encode()

    with pytest.raises(agent.ModelRequestFailure) as exc:
        agent._read_completion(FakeStream(), preview=None)
    assert str(exc.value) == "response_body" + suffix


@pytest.mark.parametrize("planning", [False, True])
def test_module_clarification_uses_only_explicit_answer_and_returns_no_files(monkeypatch, planning):
    agent = load_agent()
    seen = {}

    def complete(**request):
        seen.update(request)
        return '{"question":"Which field should be searched?"}'

    monkeypatch.setattr(agent, "_complete", complete)
    clarifications = [{"question": "Which list?", "answer": "Downloads"}]
    payload = {"mode": "module", "prompt": "add search", "allowClarification": True,
               "clarifications": clarifications}
    if planning:
        payload["planSchema"] = {"type": "array"}
    assert agent.build_proposal(payload) == {"question": "Which field should be searched?"}
    assert json.loads(seen["user_content"])["clarifications"] == clarifications
    assert "不得同时返回计划、候选提案或代码" in seen["system_prompt"]


def test_plan_revision_and_clarification_templates_compose_in_order(monkeypatch):
    agent = load_agent()
    captured = []
    step = {"title": "搜索", "detail": "为目录列表增加搜索"}
    clarifications = [{"question": "搜索哪里？", "answer": "当前目录"}]

    def complete(**request):
        captured.append(request)
        return json.dumps({"plan": [step]})

    monkeypatch.setattr(agent, "_complete", complete)
    payload = {"mode": "module", "prompt": "加搜索", "planSchema": {"type": "array"}}
    assert agent.build_proposal(payload) == {"plan": [step]}
    assert captured[0]["system_prompt"] == agent._prompt("模块计划提示词.md")

    payload.update({
        "planRevision": {"plan": [step], "reviews": [], "instruction": "仅调整搜索范围"},
        "clarifications": clarifications,
        "allowClarification": True,
    })
    assert agent.build_proposal(payload) == {"plan": [step]}
    assert captured[1]["system_prompt"] == "\n".join(
        agent._prompt(name) for name in (
            "模块计划提示词.md", "计划修订提示词.md", "追问历史提示词.md", "需求追问提示词.md"
        )
    )
    assert json.loads(captured[1]["user_content"])["clarifications"] == clarifications


def test_preview_annotation_basis_reaches_both_plan_and_build(monkeypatch):
    agent = load_agent()
    captured = []
    annotation = (
        "界面批注：\n坐标基准：当前候选版本的模块预览 iframe 可视区。\n"
        "1. [33%, 40% 至 67%, 68%] 加红色长方形"
    )
    proposal = {"kind": "NO_CANDIDATE", "reason": "TARGET_UNCLEAR"}

    def complete(**request):
        captured.append(request)
        return json.dumps({"plan": [{"title": "定位", "detail": "按可视区定位"}]} if len(captured) == 1 else proposal)

    monkeypatch.setattr(agent, "_complete", complete)
    common = {"mode": "module", "prompt": annotation}
    assert agent.build_proposal({**common, "planSchema": {"type": "array"}})["plan"][0]["title"] == "定位"
    assert agent.build_proposal(common) == proposal
    for request in captured:
        assert json.loads(request["user_content"])["request"]["prompt"] == annotation
        assert "模块预览 iframe 可视区" in request["system_prompt"]
    assert "右下减左上" in captured[1]["system_prompt"]
    assert "getBoundingClientRect()" in captured[1]["system_prompt"]


def test_build_fragments_keep_confirmed_plan_and_repair_target(monkeypatch):
    agent = load_agent()
    captured = []
    step = {"title": "搜索", "detail": "为目录列表增加搜索"}
    target = {"path": "pom.xml", "location": "1:1", "advice": "Fix manifest"}
    proposal = {"kind": "NO_CANDIDATE", "reason": "TARGET_UNCLEAR"}

    def complete(**request):
        captured.append(request)
        return json.dumps(proposal)

    monkeypatch.setattr(agent, "_complete", complete)
    payload = {
        "mode": "module", "prompt": "按计划调整搜索", "plan": [step],
        "repairTarget": target, "files": {"pom.xml": "<project/>"},
    }
    assert agent.build_proposal(payload) == proposal
    assert captured[0]["system_prompt"] == (
        agent._prompt("生成器通用提示词.md") + "\n\n" + agent._prompt("模块生成提示词.md")
        + "\n" + agent._prompt("按计划构建提示词.md")
        + "\n" + agent._prompt("候选定点修复提示词.md")
    )
    context = json.loads(captured[0]["user_content"])
    assert context["approvedPlan"] == [step]
    assert context["repairTarget"] == target
    payload["files"]["extra.md"] = "out of scope"
    with pytest.raises(ValueError, match="唯一候选文件"):
        agent.build_proposal(payload)
    assert len(captured) == 1


def test_missing_clarification_template_stops_before_model_call(monkeypatch, tmp_path):
    agent = load_agent()
    for name in ("生成器通用提示词.md", "模块生成提示词.md", "模块计划提示词.md"):
        (tmp_path / name).write_bytes((PROMPTS / name).read_bytes())
    monkeypatch.setattr(agent, "PROMPTS_ROOT", tmp_path)
    monkeypatch.setattr(agent, "_complete", lambda **_: pytest.fail("unexpected model call"))
    with pytest.raises(ValueError, match="需求追问提示词"):
        agent.build_proposal({
            "mode": "module", "prompt": "加搜索",
            "planSchema": {"type": "array"}, "allowClarification": True,
        })
