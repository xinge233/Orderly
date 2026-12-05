"""Bounded parsing of OpenAI-compatible chat completion streams."""

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass

import httpx

from .errors import ProviderError
from .model_diagnostics import ModelDiagnostics

MAX_COMPLETION_BYTES = 2 * 1024 * 1024


@dataclass(slots=True)
class ModelStreamMetrics:
    completion_tokens: int | None = None
    reasoning_tokens: int | None = None

    def observe(self, root: dict) -> None:
        usage = root.get("usage")
        tokens = usage.get("completion_tokens") if isinstance(usage, dict) else None
        if type(tokens) is int and 0 <= tokens <= 999_999_999:
            self.completion_tokens = tokens
            details = usage.get("completion_tokens_details")
            reasoning = details.get("reasoning_tokens") if isinstance(details, dict) else None
            if reasoning is None:
                reasoning = usage.get("reasoning_tokens")
            self.reasoning_tokens = reasoning if type(reasoning) is int and 0 <= reasoning <= tokens else None


async def completion_events(response: httpx.Response) -> AsyncIterator[bytes]:
    """Yield SSE data payloads while ignoring heartbeats and bounding memory."""
    remainder = bytearray()
    data: list[bytes] = []
    size = 0
    async for chunk in response.aiter_bytes():
        for index, part in enumerate(chunk.split(b"\n")):
            if index:
                line = bytes(remainder).rstrip(b"\r")
                remainder.clear()
                if not line and data:
                    yield b"\n".join(data)
                    data.clear()
                    size = 0
                elif line.startswith(b"data:"):
                    value = line[5:].removeprefix(b" ")
                    size += len(value) + 1
                    if size > MAX_COMPLETION_BYTES:
                        raise ProviderError("模型流事件超过大小限制。")
                    data.append(value)
            remainder.extend(part)
            if len(remainder) > MAX_COMPLETION_BYTES:
                raise ProviderError("模型流事件超过大小限制。")


def completion_delta(
    payload: bytes, diagnostics: ModelDiagnostics | None, metrics: ModelStreamMetrics | None,
) -> tuple[str, bool, str | None]:
    root = json.loads(payload)
    if diagnostics and isinstance(root, dict):
        diagnostics.observe_completion(root)
    if not isinstance(root, dict) or root.get("error"):
        raise ProviderError("模型流返回错误或无效结果。")
    if metrics is not None:
        metrics.observe(root)
    choices = root.get("choices")
    if choices == []:
        return "", False, None
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise ProviderError("模型流返回错误或无效结果。")
    choice = choices[0]
    delta = choice.get("delta") or {}
    if not isinstance(delta, dict):
        raise ProviderError("模型流返回错误或无效结果。")
    content = delta.get("content") or ""
    reasoning = delta.get("reasoning_content") or ""
    if not isinstance(content, str) or not isinstance(reasoning, str):
        raise ProviderError("模型流返回错误或无效结果。")
    return content, bool(content.strip() or reasoning.strip()), choice.get("finish_reason")
