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

    def begin(self, stage: str) -> None:
        self.stage = stage
        self.phase_started = monotonic()

    def end(self) -> None:
        self.phases[self.stage] = round((monotonic() - self.phase_started) * 1000)

    def log(self, outcome: str, error_type: str | None = None) -> None:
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
            "errorType": error_type,
        }
        LOGGER.log(logging.INFO if outcome == "success" else logging.WARNING,
                   "model_completion %s", json.dumps(record, separators=(",", ":")))
