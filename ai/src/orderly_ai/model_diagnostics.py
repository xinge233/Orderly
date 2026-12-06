"""Allowlisted transport diagnostics for correlated model completions."""

import hashlib
import json
import logging
from time import monotonic

LOGGER = logging.getLogger("uvicorn.error")
HTTP_PHASES = {
    "send_request_headers": "request_headers",
    "send_request_body": "request_body",
    "receive_response_headers": "response_headers",
    "receive_response_body": "response_body",
}
FINISH_REASONS = {
    "stop", "length", "content_filter", "tool_calls", "function_call",
    "insufficient_system_resource", "aborted",
}
USAGE_FIELDS = (
    "prompt_tokens", "completion_tokens", "total_tokens",
    "prompt_cache_hit_tokens", "prompt_cache_miss_tokens",
)


class ModelDiagnostics:
    def __init__(self, diagnostic_id: str) -> None:
        self.diagnostic_id = diagnostic_id
        self.started = monotonic()
        self.phase_started = self.started
        self.stage = "transport"
        self.phases: dict[str, int] = {}
        self.proxy_tunnel = False
        self.proxy_status: int | None = None
        self.upstream_status: int | None = None
        self.upstream_request_id_hash: str | None = None
        self.upstream_completion_id_hash: str | None = None
        self.content_chars = 0
        self.reasoning_chars = 0
        self.finish_reason: str | None = None
        self.error_type: str | None = None
        self.usage: dict[str, int] | None = None

    async def trace(self, event, info) -> None:
        protocol, _, suffix = event.rpartition(".")
        component, _, action = protocol.rpartition(".")
        if component in {"connection", "proxy"} and action == "connect_tcp":
            stage = "tcp_connect"
        elif component in {"connection", "proxy"} and action == "start_tls":
            stage = "tls"
        elif component == "http11" and action in HTTP_PHASES:
            if action == "send_request_headers" and suffix == "started":
                self.proxy_tunnel = info["request"].method == b"CONNECT"
            if self.proxy_tunnel:
                if action == "send_request_headers" and suffix == "started":
                    self.begin("proxy_tunnel")
                if action == "receive_response_headers" and suffix == "complete":
                    self.proxy_status = info["return_value"][1]
                    if 200 <= self.proxy_status < 300:
                        self.end()
                return
            stage = HTTP_PHASES[action]
            if stage == "response_headers" and suffix == "complete":
                self._response_headers(info["return_value"])
        else:
            return
        if suffix == "started":
            self.begin(stage)
        elif suffix == "complete":
            self.end()

    def _response_headers(self, result) -> None:
        status, headers = result[1], result[3]
        self.upstream_status = status
        for name, value in headers:
            if name.lower() in {b"x-request-id", b"request-id", b"x-ds-request-id"} and 0 < len(value) <= 256:
                # Custom providers can echo arbitrary values in headers.
                self.upstream_request_id_hash = hashlib.sha256(value).hexdigest()
                break

    def observe_completion(self, event: dict) -> None:
        """Collect counts and fixed states while keeping model text out of the log."""
        completion_id = event.get("id")
        if self.upstream_completion_id_hash is None and isinstance(completion_id, str) and 0 < len(completion_id) <= 256:
            self.upstream_completion_id_hash = hashlib.sha256(completion_id.encode("utf-8", errors="replace")).hexdigest()
        usage = event.get("usage")
        if isinstance(usage, dict):
            fields = {key: usage.get(key) for key in USAGE_FIELDS}
            completion_details = usage.get("completion_tokens_details")
            if isinstance(completion_details, dict):
                fields["reasoning_tokens"] = completion_details.get("reasoning_tokens")
            counts = {key: val for key, val in fields.items() if type(val) is int and 0 <= val < 2**53}
            if counts:
                self.usage = counts

        choices = event.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            choice = choices[0]
            reason = choice.get("finish_reason")
            if reason is not None and self.finish_reason is None:
                self.finish_reason = reason if isinstance(reason, str) and reason in FINISH_REASONS else "unknown"
            delta = choice.get("delta") or choice.get("message")
            if isinstance(delta, dict):
                content = delta.get("content")
                reasoning = delta.get("reasoning_content")
                self.content_chars += len(content) if isinstance(content, str) else 0
                self.reasoning_chars += len(reasoning) if isinstance(reasoning, str) else 0
        if event.get("error") and self.finish_reason in {None, "stop"}:
            self.finish_reason = "upstream_error"

    def begin(self, stage: str) -> None:
        self.stage = stage
        self.phase_started = monotonic()

    def end(self) -> None:
        self.phases[self.stage] = round((monotonic() - self.phase_started) * 1000)

    def log(self, outcome: str, error_type: str | None = None) -> None:
        self.error_type = error_type
        finished = monotonic()
        record = {
            "diagnosticId": self.diagnostic_id,
            "outcome": outcome,
            "stage": self.stage,
            "elapsedMs": round((finished - self.started) * 1000),
            "stageElapsedMs": round((finished - self.phase_started) * 1000),
            "completedStagesMs": self.phases,
            "proxyStatus": self.proxy_status,
            "upstreamStatus": self.upstream_status,
            "upstreamRequestIdSha256": self.upstream_request_id_hash,
            "upstreamCompletionIdSha256": self.upstream_completion_id_hash,
            "contentChars": self.content_chars,
            "reasoningChars": self.reasoning_chars,
            "finishReason": self.finish_reason,
            "usage": self.usage,
            "errorType": error_type,
        }
        LOGGER.log(logging.INFO if outcome == "success" else logging.WARNING,
                   "model_completion %s", json.dumps(record, separators=(",", ":")))
