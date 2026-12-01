"""归序代码生成工作室的模块内 AI 提案构建器。

本脚本负责代码生成提示词和输出结构归一化。它接收 Java 系统服务提供的当前文本
文件，向本机回环的归序 AI 服务发送一次通用补全请求，并返回声明式文件提案。
脚本不会写入文件，也不会直接读取仓库。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any
from urllib import error, request


MAX_INPUT_FILES = 80
MAX_MODEL_MESSAGE_CHARS = 200_000
MAX_OUTPUT_STEPS = 48
MAX_OUTPUT_BYTES = 900_000
MAX_STEP_BYTES = 400 * 1024
NO_CANDIDATE_REASONS = {"TARGET_UNCLEAR", "OUT_OF_SCOPE", "INSUFFICIENT_CONTEXT"}
MODEL_STAGES = {
    "transport", "tcp_connect", "proxy_tunnel", "tls", "request_headers",
    "request_body", "response_headers", "response_body", "response_validation",
    "first_output_timeout", "output_idle_timeout",
}
MAX_IPC_EVENT_BYTES = 12 * 1024 * 1024
PROMPTS_ROOT = Path(__file__).resolve().parent / "prompts"


class ModelRequestFailure(RuntimeError):
    """Carries a fixed diagnostic stage through the child-process error channel."""


class ProposalFailure(ValueError):
    """Identifies one rejected proposal field without echoing its value."""


def main() -> int:
    """从标准输入读取一个 JSON 请求，并向标准输出写入一个 JSON 提案。"""
    try:
        raw = sys.stdin.read()
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError("标准输入不是有效的 JSON 请求") from exc
        result = build_proposal(payload)
    except (ModelRequestFailure, ProposalFailure) as exc:
        print(f"ORDERLY_CODEGEN_STAGE={exc}", file=sys.stderr)
        return 1
    except Exception:  # 模型提案或异常正文可能包含源码及请求内容。
        print("ORDERLY_CODEGEN_STAGE=proposal", file=sys.stderr)
        return 1
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))
    return 0


def build_proposal(payload: dict[str, Any]) -> dict[str, Any]:
    """校验请求结构，调用通用模型端点，并归一化输出。"""
    mode = _text(payload.get("mode"))
    if mode not in {"module", "motion"}:
        raise ValueError("mode 必须是 module 或 motion")
    prompt = _text(payload.get("prompt"))
    if not prompt:
        raise ValueError("必须提供 prompt")
    if len(prompt) > 8_000:
        raise ValueError("prompt 过大")

    target_module = _text(payload.get("targetModuleId"))
    motion_target = _text(payload.get("motionTarget"))
    theme_id = _text(payload.get("themeId"))
    files = _reference_files(payload.get("files"))
    catalog = payload.get("catalog")
    module_schema = payload.get("moduleSchema")
    module_spi = payload.get("moduleSpi")
    motion_variables = payload.get("motionVariables")
    motion_scopes = payload.get("motionScopes")
    motion_nodes = _motion_nodes(payload.get("motionNodes"))
    motion_annotations = _motion_annotations(payload.get("motionAnnotations"))

    system_prompt = _system_prompt(
        mode=mode,
        target_module=target_module,
        motion_target=motion_target,
        theme_id=theme_id,
    )
    user_prompt = {
        "request": {
            "mode": mode,
            "prompt": prompt,
            "targetModuleId": target_module,
            "motionTarget": motion_target,
            "themeId": theme_id,
        },
        "existingFiles": {},
        "motionVariables": motion_variables if isinstance(motion_variables, list) else [],
        "moduleCatalog": catalog if isinstance(catalog, list) else [],
        "motionScopes": motion_scopes if isinstance(motion_scopes, list) else [],
        "motionNodes": motion_nodes,
        "motionAnnotations": motion_annotations,
    }
    proposal_schema = payload.get("proposalSchema")
    if isinstance(proposal_schema, dict):
        user_prompt["proposalSchema"] = proposal_schema
    if mode == "module":
        if isinstance(module_schema, dict):
            user_prompt["moduleSchema"] = module_schema
        if isinstance(module_spi, list):
            user_prompt["moduleSpi"] = module_spi
    attachments = _reference_attachments(payload.get("attachments"))
    if attachments:
        user_prompt["referenceAttachments"] = attachments
    omitted = payload.get("omittedReferenceFiles")
    user_content = _fit_user_message(user_prompt, files, mode, target_module,
                                    omitted if isinstance(omitted, list) else [])
    model = _text(payload.get("model"))
    reasoning_effort = _text(payload.get("reasoningEffort"))
    settings_version = payload.get("modelSettingsVersion")
    completion = _complete(
        system_prompt=system_prompt,
        user_content=user_content,
        **({"model": model} if model else {}),
        **({"settings_version": settings_version} if type(settings_version) is int else {}),
        **({"reasoning_effort": reasoning_effort} if reasoning_effort else {}),
    )
    proposal = _parse_json_object(completion)
    return _normalize_proposal(proposal, mode=mode, target_module=target_module)


def _system_prompt(
    *,
    mode: str,
    target_module: str,
    motion_target: str,
    theme_id: str,
) -> str:
    common = _prompt("生成器通用提示词.md")
    if mode == "module":
        return common + "\n\n" + _prompt("模块生成提示词.md")
    framework = motion_target == "framework"
    scope_rule = (
        "只能复用现有框架动效挂点，不得新增框架挂点。"
        if framework
        else "只能在所选模块 UI 内新增 data-motion-scope 挂点。"
    )
    target_rule = (
        f"框架目标主题为 {theme_id or '当前主题'}。"
        if framework
        else f"所选模块为 {target_module}。"
    )
    motion = _prompt("动效生成提示词.md")
    return (
        common
        + "\n\n"
        + motion.replace("{{TARGET_RULE}}", target_rule).replace(
            "{{SCOPE_RULE}}",
            scope_rule,
        )
    )


def _prompt(name: str) -> str:
    path = PROMPTS_ROOT / name
    try:
        content = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise ValueError(f"缺少或无法读取生成器提示词：{name}") from exc
    if not content.strip():
        raise ValueError(f"生成器提示词不能为空：{name}")
    return content.strip()


def _complete(
    *, system_prompt: str, user_content: str, model: str = "", reasoning_effort: str = "",
    settings_version: int | None = None,
) -> str:
    base_url = _text(os.environ.get("ORDERLY_AI_SERVICE_URL"))
    token = _text(os.environ.get("ORDERLY_AI_IPC_TOKEN"))
    diagnostic_id = _text(os.environ.get("ORDERLY_CODEGEN_DIAGNOSTIC_ID"))
    if not base_url.startswith("http://127.0.0.1:") or not token:
        raise ModelRequestFailure("ipc_connect")
    endpoint = base_url.rstrip("/") + "/v1/model/complete/stream"
    body = json.dumps(
        {
            "systemPrompt": system_prompt,
            "messages": [{"role": "user", "content": user_content}],
            "timeoutSeconds": 90,
            "includeUsage": True,
            **({"model": model} if model else {}),
            **({"reasoningEffort": reasoning_effort} if reasoning_effort else {}),
            **({"settingsVersion": settings_version} if settings_version is not None else {}),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    req = request.Request(
        endpoint,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/x-ndjson",
            **({"X-Orderly-Diagnostic-Id": diagnostic_id} if diagnostic_id else {}),
        },
    )
    try:
        with request.urlopen(req, timeout=15) as response:
            return _read_completion(response)
    except error.HTTPError as exc:
        stage = {
            400: "ipc_validation",
            401: "ipc_auth",
            403: "ipc_auth",
        }.get(exc.code, "ipc_response")
        try:
            details = json.loads(exc.read(8192)).get("details")
            reported = details.get("modelStage") if isinstance(details, dict) else None
            if isinstance(reported, str) and reported in MODEL_STAGES:
                stage = reported
        except (OSError, ValueError, AttributeError):
            pass
        finally:
            exc.close()
        raise ModelRequestFailure(stage) from exc
    except TimeoutError as exc:
        raise ModelRequestFailure("ipc_timeout") from exc
    except error.URLError as exc:
        stage = "ipc_timeout" if isinstance(exc.reason, TimeoutError) else "ipc_connect"
        raise ModelRequestFailure(stage) from exc


def _read_completion(response) -> str:
    while line := response.readline(MAX_IPC_EVENT_BYTES + 1):
        if len(line) > MAX_IPC_EVENT_BYTES or not line.endswith(b"\n"):
            break
        try:
            event = json.loads(line)
        except (ValueError, UnicodeError) as exc:
            raise ModelRequestFailure("ipc_response") from exc
        if not isinstance(event, dict):
            break
        event_type = event.get("type")
        if event_type == "output":
            print("ORDERLY_CODEGEN_OUTPUT", file=sys.stderr, flush=True)
        elif event_type == "heartbeat":
            print("ORDERLY_CODEGEN_HEARTBEAT", file=sys.stderr, flush=True)
        elif event_type == "result":
            content = event.get("content")
            if isinstance(content, str) and content.strip():
                tokens = event.get("completionTokens")
                duration = event.get("generationDurationMs")
                if type(tokens) is int and 0 <= tokens < 2**53 and type(duration) is int and 0 < duration < 2**53:
                    print(f"ORDERLY_CODEGEN_USAGE={tokens},{duration}", file=sys.stderr, flush=True)
                return content
            break
        elif event_type == "error":
            stage = event.get("stage")
            if isinstance(stage, str) and stage in MODEL_STAGES:
                raise ModelRequestFailure(stage)
            break
        else:
            break
    raise ModelRequestFailure("ipc_response")


def _parse_json_object(content: str) -> dict[str, Any]:
    text = content.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    try:
        value = json.loads(text)
    except json.JSONDecodeError as exc:
        start = text.find("{")
        end = text.rfind("}")
        if start < 0 or end <= start:
            raise ProposalFailure("proposal_json_invalid") from exc
        try:
            value = json.loads(text[start : end + 1])
        except json.JSONDecodeError as nested:
            raise ProposalFailure("proposal_json_invalid") from nested
    if not isinstance(value, dict):
        raise ProposalFailure("proposal_json_invalid")
    return value


def _normalize_proposal(
    proposal: dict[str, Any],
    *,
    mode: str,
    target_module: str,
) -> dict[str, Any]:
    kind = proposal.get("kind", "CANDIDATE")
    if kind == "NO_CANDIDATE":
        reason = proposal.get("reason")
        if set(proposal) != {"kind", "reason"} or not isinstance(reason, str) or reason not in NO_CANDIDATE_REASONS:
            raise ProposalFailure("proposal_kind_invalid")
        return {"kind": kind, "reason": reason}
    if kind != "CANDIDATE":
        raise ProposalFailure("proposal_kind_invalid")
    summary = _text(proposal.get("summary"))
    if not summary:
        raise ProposalFailure("proposal_summary_missing")
    module_id = _text(proposal.get("moduleId")) or target_module
    if mode == "module" and not module_id:
        raise ProposalFailure("proposal_module_id_missing")
    steps = proposal.get("steps")
    if "steps" not in proposal:
        raise ProposalFailure("proposal_steps_missing")
    if not isinstance(steps, list):
        raise ProposalFailure("proposal_steps_type")
    if not steps:
        raise ProposalFailure("proposal_steps_empty")
    if len(steps) > MAX_OUTPUT_STEPS:
        raise ProposalFailure("proposal_steps_limit")
    normalized = []
    total = 0
    seen: set[str] = set()
    for index, raw_step in enumerate(steps):
        if not isinstance(raw_step, dict):
            raise ValueError(f"第 {index + 1} 步必须是对象")
        title = _text(raw_step.get("title")) or f"文件变更 {index + 1}"
        path = _safe_relative_path(_text(raw_step.get("path")))
        content = raw_step.get("content")
        if not isinstance(content, str):
            raise ValueError(f"第 {index + 1} 步的 content 必须是文本")
        if path in seen:
            raise ValueError(f"文件路径重复：{path}")
        seen.add(path)
        size = len(content.encode("utf-8"))
        if size > MAX_STEP_BYTES:
            raise ProposalFailure("proposal_step_size")
        total += size
        normalized.append(
            {
                "title": title[:200],
                "path": path,
                "content": content,
            }
        )
    if total > MAX_OUTPUT_BYTES:
        raise ProposalFailure("proposal_total_size")
    return {
        "kind": "CANDIDATE",
        "moduleId": module_id,
        "summary": summary[:2000],
        "steps": normalized,
    }


def _reference_attachments(raw: Any) -> list[dict[str, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_INPUT_FILES:
        raise ProposalFailure("attachments")
    attachments = []
    size = 0
    for attachment in raw:
        if not isinstance(attachment, dict):
            raise ProposalFailure("attachments")
        name, content = attachment.get("name"), attachment.get("content")
        if not isinstance(name, str) or not name.strip() or not isinstance(content, str):
            raise ProposalFailure("attachments")
        size += len(name) + len(content)
        if size > MAX_MODEL_MESSAGE_CHARS:
            raise ProposalFailure("attachments")
        attachments.append({"name": name, "content": content})
    return attachments


def _reference_files(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    files = {}
    for path, content in raw.items():
        if isinstance(path, str) and isinstance(content, str):
            files[_safe_relative_path(path)] = content
    return files


def _fit_user_message(
    context: dict[str, Any], files: dict[str, str],
    mode: str, target_module: str, omitted: list[str],
) -> str:
    """Apply the limit to the exact JSON text sent to the model."""
    def encode() -> str:
        return json.dumps(context, ensure_ascii=False, separators=(",", ":"))

    resources = "src/main/resources/"
    spi = resources + "META-INF/services/com.orderly.kernel.OrderlyModule"
    essential = {"pom.xml", spi, "motion.css", "tokens.css"}
    essential.update(resources + "orderly-ui/" + name for name in ("module.json", "module.js", "module.css"))
    if mode == "module" and target_module:
        essential.add(resources + f"orderly-modules/{target_module}.json")
        for implementation in files.get(spi, "").splitlines():
            implementation = implementation.split("#", 1)[0].strip()
            if implementation:
                essential.add("src/main/java/" + implementation.replace(".", "/") + ".java")

    selected = context["existingFiles"]
    host_omitted = {path for path in omitted if isinstance(path, str)}
    if essential & host_omitted:
        raise ProposalFailure("context_budget")
    skipped = sorted(set(files) | host_omitted)
    context["omittedReferenceFiles"] = skipped
    for path in sorted(essential & files.keys()):
        selected[path] = files[path]
        skipped.remove(path)
    message = encode()
    if len(message) > MAX_MODEL_MESSAGE_CHARS:
        raise ProposalFailure("context_budget")
    for path in sorted(files.keys() - essential):
        if len(selected) >= MAX_INPUT_FILES:
            break
        selected[path] = files[path]
        skipped.remove(path)
        candidate = encode()
        if len(candidate) <= MAX_MODEL_MESSAGE_CHARS:
            message = candidate
        else:
            selected.pop(path)
            skipped.append(path)
            skipped.sort()
    return message


def _motion_nodes(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    result: list[dict[str, Any]] = []
    for item in raw[:120]:
        if not isinstance(item, dict):
            continue
        node = _text(item.get("node"))
        tag = _text(item.get("tag"))
        if not node or not tag:
            continue
        normalized: dict[str, Any] = {
            "node": node[:80],
            "tag": tag[:32]
        }
        for key, limit in (
            ("selector", 300),
            ("role", 40),
            ("classes", 240),
            ("text", 160),
            ("sourceHint", 300),
        ):
            value = _text(item.get(key))
            if value:
                normalized[key] = value[:limit]
        overlap = item.get("overlap")
        if isinstance(overlap, (int, float)) and 0 <= overlap <= 1:
            normalized["overlap"] = float(overlap)
        result.append(normalized)
    return result


def _motion_annotations(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    result: list[dict[str, Any]] = []
    for item in raw[:16]:
        if not isinstance(item, dict):
            continue
        annotation_id = _text(item.get("annotationId"))
        kind = _text(item.get("kind"))
        points = item.get("points")
        if not annotation_id.startswith("annotation-") or kind not in {
            "rect",
            "arrow",
            "pen",
            "text",
        }:
            continue
        normalized_points: list[list[float]] = []
        if isinstance(points, list):
            for point in points[:128]:
                if (
                    isinstance(point, list)
                    and len(point) == 2
                    and all(isinstance(value, (int, float)) for value in point)
                ):
                    x = min(1.0, max(0.0, float(point[0])))
                    y = min(1.0, max(0.0, float(point[1])))
                    normalized_points.append([x, y])
        if not normalized_points:
            continue
        normalized = {
            "annotationId": annotation_id[:80],
            "kind": kind,
            "points": normalized_points,
        }
        note = _text(item.get("text"))
        if note:
            normalized["text"] = note[:200]
        for key, limit in (
            ("targetNode", 80),
            ("selector", 300),
            ("sourceHint", 300),
        ):
            value = _text(item.get(key))
            if value:
                normalized[key] = value[:limit]
        nodes = _motion_nodes(item.get("nodes"))
        if nodes:
            normalized["nodes"] = nodes[:8]
        result.append(normalized)
    return result


def _safe_relative_path(value: str) -> str:
    normalized = value.strip().replace("\\", "/")
    if not normalized or normalized.startswith("/") or ":" in normalized:
        raise ValueError("文件路径必须是相对路径")
    parts = normalized.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValueError("文件路径未规范化")
    if "\x00" in normalized:
        raise ValueError("文件路径包含 NUL 字符")
    return normalized


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


if __name__ == "__main__":
    raise SystemExit(main())
