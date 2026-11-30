from __future__ import annotations

import asyncio
import json
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from time import sleep
from uuid import uuid4

import httpx
import pytest

from orderly_ai.errors import ProviderError
from orderly_ai.model_diagnostics import ModelDiagnostics
from orderly_ai.models import ProviderConfig
from orderly_ai.provider import OpenAICompatibleProvider, chat_completions_endpoint


def provider_config(
    *,
    base_url: str = "https://example.com/v1",
    api_key: str = "provider-secret",
) -> ProviderConfig:
    return ProviderConfig(
        mode="CUSTOM",
        base_url=base_url,
        model="custom-model",
        api_key=api_key,
        allow_delete_direct=False,
        version=1,
    )


def test_provider_sends_openai_compatible_request_and_parses_content():
    observed: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        observed["url"] = str(request.url)
        observed["authorization"] = request.headers["authorization"]
        observed["payload"] = json.loads(request.content)
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"kind":"QUESTION"}'}}]},
        )

    provider = OpenAICompatibleProvider(
        transport=httpx.MockTransport(handler)
    )
    result = asyncio.run(
        provider.complete(
            provider_config(),
            "system rules",
            [{"role": "user", "content": "目标"}],
        )
    )

    assert result == '{"kind":"QUESTION"}'
    assert observed["url"] == "https://example.com/v1/chat/completions"
    assert observed["authorization"] == "Bearer provider-secret"
    payload = observed["payload"]
    assert payload["model"] == "custom-model"
    assert payload["messages"][0] == {
        "role": "system",
        "content": "system rules",
    }
    assert payload["temperature"] == 0.1
    assert payload["stream"] is False


def test_provider_accepts_structured_content_and_preserves_existing_endpoint():
    def handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "https://example.com/v1/chat/completions"
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": {"kind": "QUESTION"}}}]},
        )

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(handler))
    result = asyncio.run(
        provider.complete(
            provider_config(base_url="https://example.com/v1/chat/completions"),
            "system",
            [{"role": "user", "content": "目标"}],
        )
    )
    assert json.loads(result) == {"kind": "QUESTION"}


def test_provider_error_does_not_echo_key_or_response_body():
    secret = "secret-that-must-not-leak"

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            500,
            json={"message": f"upstream echoed {secret}"},
        )

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(handler))
    try:
        asyncio.run(
            provider.complete(
                provider_config(api_key=secret),
                "system",
                [{"role": "user", "content": "目标"}],
            )
        )
    except ProviderError as exc:
        assert str(exc) == "模型服务返回 HTTP 500。"
        assert secret not in str(exc)
    else:
        raise AssertionError("ProviderError expected")


def test_provider_network_error_is_sanitized():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection failed with provider-secret", request=request)

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(handler))
    try:
        asyncio.run(
            provider.complete(
                provider_config(),
                "system",
                [{"role": "user", "content": "目标"}],
            )
        )
    except ProviderError as exc:
        assert str(exc) == "无法连接模型服务。"
        assert "provider-secret" not in str(exc)
    else:
        raise AssertionError("ProviderError expected")


def test_endpoint_builder_appends_chat_completions_once():
    assert (
        chat_completions_endpoint("https://api.deepseek.com/")
        == "https://api.deepseek.com/chat/completions"
    )
    assert (
        chat_completions_endpoint("https://host.example/v1/chat/completions")
        == "https://host.example/v1/chat/completions"
    )


def test_connection_test_prompt_is_loaded_from_markdown_resource():
    observed: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        observed["payload"] = json.loads(request.content)
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "OK"}}]},
        )

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(handler))
    asyncio.run(provider.test(provider_config()))

    payload = observed["payload"]
    assert payload["messages"][0] == {
        "role": "system",
        "content": "这是连接测试。只返回 OK。",
    }


@pytest.fixture
def serve_http(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    servers = []

    def start(handler):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        servers.append(server)
        Thread(target=server.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{server.server_port}"

    yield start
    for server in servers:
        server.shutdown()
        server.server_close()


def diagnostic_record(caplog):
    records = [
        json.loads(record.getMessage().removeprefix("model_completion "))
        for record in caplog.records
        if record.getMessage().startswith("model_completion ")
    ]
    assert len(records) == 1
    return records[0]


@pytest.mark.parametrize(("proxy_status", "stage"), [(407, "proxy_tunnel"), (200, "tls")])
def test_model_diagnostics_distinguishes_proxy_rejection_from_tls_failure(
    proxy_status, stage, caplog, monkeypatch, serve_http,
):
    class Proxy(BaseHTTPRequestHandler):
        def do_CONNECT(self):
            self.send_response_only(proxy_status)
            self.send_header("X-Request-Id", "proxy-internal-id")
            self.end_headers()
            self.close_connection = True

    monkeypatch.setenv("HTTPS_PROXY", serve_http(Proxy))
    diagnostics = ModelDiagnostics(str(uuid4()))
    with pytest.raises(ProviderError), caplog.at_level("INFO", logger="uvicorn.error"):
        asyncio.run(OpenAICompatibleProvider().complete(
            provider_config(), "private system prompt", [], diagnostics=diagnostics,
        ))
    record = diagnostic_record(caplog)
    assert record["diagnosticId"] == diagnostics.diagnostic_id
    assert record["stage"] == stage
    assert record["proxyStatus"] == proxy_status
    assert record["upstreamStatus"] is None
    assert record["upstreamRequestIdSha256"] is None
    assert ("proxy_tunnel" in record["completedStagesMs"]) == (proxy_status == 200)
    assert "proxy-internal-id" not in caplog.text


def test_model_diagnostics_identifies_upload_failure_without_raw_metadata(caplog):
    async def fail_upload(request):
        trace = request.extensions["trace"]
        await trace("http11.send_request_body.started", {})
        raise httpx.WriteError("provider-secret and private system prompt", request=request)

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(fail_upload))
    with pytest.raises(ProviderError):
        asyncio.run(provider.complete(
            provider_config(), "private system prompt", [], diagnostics=ModelDiagnostics(str(uuid4())),
        ))
    record = diagnostic_record(caplog)
    assert record["stage"] == "request_body"
    assert record["errorType"] == "WriteError"
    assert record["upstreamStatus"] is None
    assert "request_body" not in record["completedStagesMs"]
    assert "provider-secret" not in caplog.text
    assert "private system prompt" not in caplog.text


@pytest.mark.parametrize("keepalive", [False, True])
def test_model_diagnostics_records_real_http_response_and_bounds_keepalive(
    keepalive, caplog, serve_http,
):
    output = b'{"choices":[{"message":{"content":"private model output"}}]}'

    class Upstream(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            assert self.headers.get("X-Orderly-Diagnostic-Id") is None
            self.send_response_only(200)
            self.send_header("Content-Length", str(len(output) + (50 if keepalive else 0)))
            self.send_header("X-Request-Id", "provider-secret")
            self.end_headers()
            try:
                if keepalive:
                    for _ in range(50):
                        self.wfile.write(b"\n")
                        self.wfile.flush()
                        sleep(0.05)
                self.wfile.write(output)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    config = provider_config(base_url=serve_http(Upstream))
    diagnostics = ModelDiagnostics(str(uuid4()))
    completion = OpenAICompatibleProvider().complete(
        config, "private system prompt", [], timeout_seconds=0.8, diagnostics=diagnostics,
    )
    with caplog.at_level("INFO", logger="uvicorn.error"):
        if keepalive:
            with pytest.raises(ProviderError):
                asyncio.run(completion)
        else:
            assert asyncio.run(completion) == "private model output"
    record = diagnostic_record(caplog)
    assert record["upstreamStatus"] == 200
    assert record["proxyStatus"] is None
    assert record["upstreamRequestIdSha256"] == sha256(b"provider-secret").hexdigest()
    assert {"tcp_connect", "request_body", "response_headers"} <= record["completedStagesMs"].keys()
    assert record["stage"] == ("response_body" if keepalive else "response_validation")
    assert record["outcome"] == ("failure" if keepalive else "success")
    assert record["errorType"] == ("TimeoutError" if keepalive else None)
    assert ("response_body" in record["completedStagesMs"]) != keepalive
    for private in ("provider-secret", "private system prompt", "private model output"):
        assert private not in caplog.text
