"""OpenAI Chat Completions 兼容 Provider。

Provider 只发送系统规则、短时会话和工具卡生成的目标上下文，并把响应文本
交由决策层校验。它不执行 Action、不访问文件，也不把请求头或上游响应正文
写入日志。每次调用都设置硬超时且禁止重定向，网络重试不属于本模块。
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass
from collections.abc import Awaitable, Callable
from typing import Any, Sequence
from urllib.parse import urlsplit

import httpx

from .errors import ModelOutputLimitRejected, ModelOutputTruncated, ProviderError
from .model_diagnostics import ModelDiagnostics
from .model_stream import MAX_COMPLETION_BYTES, ModelStreamMetrics, completion_delta, completion_events
from .models import AvailableModel, ProviderConfig
from .prompts import load_prompt_template


@dataclass(slots=True)
class CompletionMetrics:
    """仅在内存中累计非流式请求的数值，缺少用量的请求不按零 Token 计。"""

    calls: int = 0
    completed: int = 0
    seconds: float = 0.0
    usage_samples: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0

    def observe(self, root: dict) -> None:
        usage = root.get("usage")
        if not isinstance(usage, dict):
            return
        sent, received = usage.get("prompt_tokens"), usage.get("completion_tokens")
        if all(type(value) is int and 0 <= value <= 999_999_999 for value in (sent, received)):
            self.usage_samples += 1
            self.prompt_tokens += sent
            self.completion_tokens += received


class OpenAICompatibleProvider:
    """通过 HTTPS 调用 DeepSeek 或用户配置的兼容端点。

    模型响应在这里仍是不受信任的原始文本；结构化解析、工具引用校验和
    唯一一次“格式修复”由 ``AIService`` 负责。
    """

    def __init__(
        self,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout_seconds: float = 45.0,
    ) -> None:
        self._transport = transport
        self._timeout_seconds = timeout_seconds
        self._client: httpx.AsyncClient | None = None
        self.metrics = CompletionMetrics()

    def _new_client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=self._transport, follow_redirects=False)

    @asynccontextmanager
    async def connection_pool(self):
        """在同一服务生命周期内复用连接，独立调用仍自动释放资源。"""
        if self._client is not None:
            raise RuntimeError("模型连接池已启动")
        async with self._new_client() as client:
            self._client = client
            try:
                yield
            finally:
                self._client = None

    async def list_models(self, config: ProviderConfig) -> list[AvailableModel]:
        """读取官方模型目录，只保留可用于生成请求的字段。"""
        timeout = min(self._timeout_seconds, 8)
        try:
            async with asyncio.timeout(timeout), httpx.AsyncClient(
                timeout=timeout, follow_redirects=False, transport=self._transport,
            ) as client:
                async with client.stream(
                    "GET", f"{config.base_url.rstrip('/')}/models",
                    headers={"Authorization": f"Bearer {config.api_key}", "Accept": "application/json"},
                ) as response:
                    if not response.is_success:
                        raise ProviderError(f"模型服务返回 HTTP {response.status_code}。")
                    body = bytearray()
                    async for chunk in response.aiter_bytes(chunk_size=8192):
                        body.extend(chunk)
                        if len(body) > 256 * 1024:
                            raise ValueError("model catalog exceeds size limit")
            entries = json.loads(body)["data"]
            if not isinstance(entries, list) or len(entries) > 256:
                raise ValueError("invalid model catalog")
        except (KeyError, TypeError, ValueError) as exc:
            raise ProviderError("模型服务返回无法解析的响应。") from exc
        except (httpx.HTTPError, TimeoutError) as exc:
            raise ProviderError("无法连接模型服务。") from exc

        models: dict[str, AvailableModel] = {}
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            model_id = entry.get("id")
            if not isinstance(model_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}", model_id):
                continue
            if config.api_key and config.api_key in model_id:
                continue
            effort = entry.get("effort")
            levels = effort.get("supported_levels") if isinstance(effort, dict) else None
            supported = []
            if isinstance(levels, list):
                for level in levels:
                    if level in ("low", "medium", "high", "max") and level not in supported:
                        supported.append(level)
            models[model_id] = AvailableModel(id=model_id, reasoning_efforts=supported)
        return list(models.values())

    async def complete(
        self,
        config: ProviderConfig,
        system_prompt: str,
        messages: Sequence[dict[str, str]],
        timeout_seconds: float | None = None,
        *,
        diagnostics: ModelDiagnostics | None = None,
    ) -> str:
        """完成一次非流式模型调用并提取文本内容。

        超时和所有网络/HTTP/响应结构异常都会映射为不带上游正文的
        ``ProviderError``。这里不重试请求，避免重复计费或与上层格式修复
        的重试语义混淆。
        """
        if not config.configured or config.api_key is None:
            raise ProviderError("AI 尚未配置 API Key。")

        payload, headers = self._completion_request(config, system_prompt, messages, stream=False)

        timeout = timeout_seconds or self._timeout_seconds
        started = time.monotonic()
        metrics = self.metrics
        metrics.calls += 1
        try:
            pool = nullcontext(self._client) if self._client is not None else self._new_client()
            async with pool as client, asyncio.timeout(timeout):
                # 只复用传输连接，任何响应 Cookie 都不得进入下一次模型请求。
                request = client.build_request(
                    "POST", chat_completions_endpoint(config.base_url),
                    headers=headers, json=payload, timeout=timeout,
                    extensions={"trace": diagnostics.trace} if diagnostics else {},
                )
                request.headers.pop("cookie", None)
                try:
                    response = await client.send(request)
                finally:
                    client.cookies.clear()
        except (httpx.HTTPError, ValueError, TimeoutError) as exc:
            if diagnostics:
                diagnostics.log("failure", type(exc).__name__)
            raise ProviderError("无法连接模型服务。") from exc
        finally:
            metrics.seconds += time.monotonic() - started

        if diagnostics:
            diagnostics.upstream_status = response.status_code
            diagnostics.begin("response_validation")
        try:
            content = self._response_content(response, metrics=metrics)
            metrics.completed += 1
        except ProviderError:
            if diagnostics:
                diagnostics.log("failure", "InvalidModelResponse" if response.is_success else "HTTPStatus")
            raise
        if diagnostics:
            diagnostics.end()
            diagnostics.log("success")
        return content

    async def complete_stream(
        self, config: ProviderConfig, system_prompt: str, messages: Sequence[dict[str, str]],
        idle_seconds: float, on_output: Callable[[], None], diagnostics: ModelDiagnostics | None,
        *, reasoning_effort: str | None = None, max_output_tokens: int | None = None,
        metrics: ModelStreamMetrics | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
    ) -> str:
        """Read until completion while enforcing first-output and output-idle deadlines."""
        payload, headers = self._completion_request(config, system_prompt, messages, stream=True)
        if max_output_tokens is not None:
            parameter = "max_completion_tokens" if urlsplit(config.base_url).hostname == "api.openai.com" else "max_tokens"
            payload[parameter] = max_output_tokens
        if reasoning_effort is not None:
            payload["reasoning_effort"] = reasoning_effort
        if metrics is not None and config.mode == "DEEPSEEK":
            payload["stream_options"] = {"include_usage": True}
        options = {"extensions": {"trace": diagnostics.trace}} if diagnostics else {}
        started = False
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(idle_seconds, read=None),
                follow_redirects=False, transport=self._transport,
            ) as client:
                async with asyncio.timeout(idle_seconds) as budget:
                    async with client.stream(
                        "POST", chat_completions_endpoint(config.base_url),
                        headers=headers, json=payload, **options,
                    ) as response:
                        if diagnostics:
                            diagnostics.upstream_status = response.status_code
                        if not response.is_success:
                            if diagnostics:
                                diagnostics.begin("response_validation")
                            if max_output_tokens is not None and response.status_code in {400, 422}:
                                raise ModelOutputLimitRejected("模型服务拒绝了带有输出上限的请求。")
                            raise ProviderError(f"模型服务返回 HTTP {response.status_code}。")
                        content_type = response.headers.get("content-type", "").lower()
                        if "application/json" in content_type:
                            # Some compatible providers deliver a complete response despite stream=true.
                            parts = bytearray()
                            async for part in response.aiter_bytes():
                                parts.extend(part)
                                if len(parts) > MAX_COMPLETION_BYTES:
                                    raise ProviderError("模型输出超过大小限制。")
                            finished = self._response_content(
                                httpx.Response(200, content=bytes(parts)), diagnostics, metrics,
                            )
                            on_output()
                            if on_content_delta is not None:
                                await on_content_delta(finished)
                        else:
                            output = bytearray()
                            finished_reason = None
                            async for data in completion_events(response):
                                if data == b"[DONE]":
                                    break
                                content, active, reason = completion_delta(data, diagnostics, metrics)
                                if active:
                                    budget.reschedule(asyncio.get_running_loop().time() + idle_seconds)
                                    if not started:
                                        started = True
                                        on_output()
                                output.extend(content.encode("utf-8"))
                                if len(output) > MAX_COMPLETION_BYTES:
                                    raise ProviderError("模型输出超过大小限制。")
                                if content and on_content_delta is not None:
                                    await on_content_delta(content)
                                if reason is not None and finished_reason is None:
                                    finished_reason = reason
                            if finished_reason == "length":
                                raise ModelOutputTruncated("模型达到输出长度或上下文限制。")
                            if finished_reason is not None and finished_reason != "stop":
                                raise ProviderError("模型未能完整生成结果。")
                            if finished_reason != "stop" or not output.strip():
                                raise ProviderError("模型流未返回完整结果。")
                            finished = output.decode("utf-8")
        except asyncio.CancelledError:
            if diagnostics:
                diagnostics.log("cancelled")
            raise
        except TimeoutError as exc:
            if diagnostics:
                diagnostics.log("failure", "TimeoutError")
            raise ModelStreamTimeout(started) from exc
        except (httpx.HTTPError, ValueError, ProviderError) as exc:
            if diagnostics:
                diagnostics.log("failure", type(exc).__name__)
            if isinstance(exc, ProviderError):
                raise
            raise ProviderError("模型流传输中断或响应无效。") from exc
        if diagnostics:
            diagnostics.log("success")
        return finished

    @staticmethod
    def _completion_request(config, system_prompt, messages, *, stream):
        return {
            "model": config.model,
            "messages": [{"role": "system", "content": system_prompt}, *messages],
            "temperature": 0.1,
            "stream": stream,
        }, {
            "Authorization": f"Bearer {config.api_key}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream, application/json" if stream else "application/json",
        }

    @staticmethod
    def _response_content(
        response: httpx.Response, diagnostics: ModelDiagnostics | None = None,
        metrics: ModelStreamMetrics | CompletionMetrics | None = None,
    ) -> str:
        if not 200 <= response.status_code < 300:
            # 只保留状态码；上游正文可能回显请求内容或秘密。
            raise ProviderError(f"模型服务返回 HTTP {response.status_code}。")

        try:
            root: Any = response.json()
            if diagnostics and isinstance(root, dict):
                diagnostics.observe_completion(root)
            if metrics is not None and isinstance(root, dict):
                metrics.observe(root)
            if not isinstance(root, dict) or root.get("error") is not None:
                raise ProviderError("模型服务返回错误或无效结果。")
            choice = root["choices"][0]
            if not isinstance(choice, dict):
                raise ProviderError("模型服务返回无法解析的响应。")
            # 兼容未提供结束标记的旧端点。显式失败或截断不能因残留正文仍能解析而被采纳。
            reason = choice.get("finish_reason", "stop")
            if reason == "length":
                raise ModelOutputTruncated("模型达到输出长度或上下文限制。")
            if reason != "stop":
                raise ProviderError("模型未能完整生成结果。")
            content = choice["message"]["content"]
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise ProviderError("模型服务返回无法解析的响应。") from exc

        if isinstance(content, str) and content.strip():
            return content
        if isinstance(content, (dict, list)):
            return json.dumps(content, ensure_ascii=False)
        raise ProviderError("模型服务返回空内容。")

    async def test(self, config: ProviderConfig) -> None:
        await self.complete(
            config,
            load_prompt_template("模型连通测试提示词.md"),
            [{"role": "user", "content": "连接测试"}],
        )


class ModelStreamTimeout(ProviderError):
    def __init__(self, started: bool) -> None:
        super().__init__("模型输出等待超时。")
        self.stage = "output_idle_timeout" if started else "first_output_timeout"


def chat_completions_endpoint(base_url: str) -> str:
    """规范化 Base URL，并确保只追加一次 chat completions 路径。"""
    normalized = base_url.strip().rstrip("/")
    if not normalized.endswith("/chat/completions"):
        normalized += "/chat/completions"
    return normalized
