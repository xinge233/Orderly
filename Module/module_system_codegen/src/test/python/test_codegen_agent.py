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

    def complete(*, system_prompt, user_content):
        context = json.loads(user_content)
        assert context["moduleSchema"] == schema
        assert context["moduleSpi"] == spi
        assert context["motionVariables"] == variables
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
