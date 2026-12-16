from __future__ import annotations

import json
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator

from conftest import (
    AUTH_HEADERS,
    IPC_TOKEN,
    configure_settings,
    turn_body,
)
from orderly_ai.errors import ProviderError
from orderly_ai.app import create_app
from orderly_ai.models import Decision
from orderly_ai.provider import OpenAICompatibleProvider


def test_health_is_public_and_other_endpoints_fail_closed(make_client):
    client = make_client()

    health = client.get("/v1/health")
    assert health.status_code == 200
    assert health.json() == {"status": "UP"}

    missing = client.get("/v1/settings")
    assert missing.status_code == 401
    assert missing.headers["www-authenticate"] == "Bearer"
    assert missing.json()["code"] == "UNAUTHORIZED"
    assert missing.json()["timestamp"].endswith("Z")

    wrong = client.get(
        "/v1/settings",
        headers={"Authorization": "Bearer wrong-token"},
    )
    assert wrong.status_code == 401

    authorized = client.get("/v1/settings", headers=AUTH_HEADERS)
    assert authorized.status_code == 200
    assert "allowSendQueryResultsToModel" not in authorized.json()


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("GET", "/v1/settings", None),
        ("GET", "/v1/models", None),
        (
            "PUT",
            "/v1/settings",
            {"mode": "DEEPSEEK", "apiKey": "temporary"},
        ),
        ("DELETE", "/v1/settings", None),
        ("POST", "/v1/settings/test", None),
        ("GET", "/v1/configuration/module/settings", None),
        ("PUT", "/v1/configuration/module/settings", {"apiKey": "temporary"}),
        ("DELETE", "/v1/configuration/module/settings", None),
        ("GET", "/v1/configuration/module/models", None),
        (
            "POST",
            "/v1/model/complete",
            {
                "systemPrompt": "只返回 JSON。",
                "messages": [{"role": "user", "content": "生成候选"}],
            },
        ),
        ("POST", "/v1/model/complete/stream", {
            "systemPrompt": "只返回 JSON。",
            "messages": [{"role": "user", "content": "生成候选"}],
        }),
        ("POST", "/v1/turns", turn_body()),
        (
            "POST",
            "/v1/turns/query-results",
            {
                **turn_body(request_id="query-request"),
                "queryResults": [
                    {
                        "moduleId": "module_fs",
                        "queryId": "fs.summary",
                        "status": "TRUNCATED",
                        "message": "too large",
                    }
                ],
            },
        ),
    ],
)
def test_every_protected_endpoint_requires_bearer_token(
    make_client,
    method,
    path,
    body,
):
    client = make_client()

    response = client.request(method, path, json=body)

    assert response.status_code == 401
    assert response.json()["code"] == "UNAUTHORIZED"


def test_missing_configured_ipc_token_returns_service_unavailable(make_client):
    client = make_client(token="")

    response = client.get("/v1/settings")

    assert response.status_code == 503
    assert response.json()["code"] == "AI_IPC_TOKEN_NOT_CONFIGURED"


def test_settings_fix_deepseek_endpoint_and_never_return_key(make_client):
    from orderly_ai.settings import INITIAL_SETTINGS_VERSION
    client = make_client()
    secret = "sk-must-never-leak"

    configured = configure_settings(client, api_key=secret)

    assert configured["mode"] == "DEEPSEEK"
    assert configured["baseUrl"] == "https://api.deepseek.com"
    assert configured["model"] == "deepseek-flash"
    assert configured["configured"] is True
    assert "allowSendQueryResultsToModel" not in configured
    assert configured["settingsVersion"] == INITIAL_SETTINGS_VERSION + 1
    assert "apiKey" not in configured
    assert secret not in str(configured)

    fetched = client.get("/v1/settings", headers=AUTH_HEADERS)
    assert secret not in fetched.text

    retained = client.put(
        "/v1/settings",
        headers=AUTH_HEADERS,
        json={
            "mode": "DEEPSEEK",
            "allowDeleteDirect": True,
        },
    )
    assert retained.status_code == 200
    assert retained.json()["configured"] is True
    assert retained.json()["allowDeleteDirect"] is True
    assert retained.json()["settingsVersion"] == configured["settingsVersion"] + 1


def test_custom_url_requires_https_and_normalizes_path(make_client):
    client = make_client()
    configure_settings(client)

    rejected = client.put(
        "/v1/settings",
        headers=AUTH_HEADERS,
        json={
            "mode": "CUSTOM",
            "baseUrl": "http://example.com/v1",
            "model": "custom-model",
        },
    )
    assert rejected.status_code == 400
    assert rejected.json()["code"] == "AI_INVALID_BASE_URL"

    changed = {"mode": "CUSTOM", "baseUrl": "https://example.com/openai/v1/", "model": "custom-model"}
    missing_key = client.put("/v1/settings", headers=AUTH_HEADERS, json=changed)
    assert missing_key.status_code == 400
    assert missing_key.json()["code"] == "AI_API_KEY_REQUIRED"
    assert client.get("/v1/settings", headers=AUTH_HEADERS).json()["baseUrl"] == "https://api.deepseek.com"
    accepted = client.put("/v1/settings", headers=AUTH_HEADERS, json=changed | {"apiKey": "new-endpoint-key"})
    assert accepted.status_code == 200
    assert accepted.json()["baseUrl"] == "https://example.com/openai/v1"
    assert accepted.json()["model"] == "custom-model"


def test_custom_localhost_http_requires_explicit_development_flag(
    make_client,
    monkeypatch,
):
    monkeypatch.delenv("ORDERLY_AI_ALLOW_LOCAL_PROVIDER", raising=False)
    strict_client = make_client()
    rejected = strict_client.put(
        "/v1/settings",
        headers=AUTH_HEADERS,
        json={
            "mode": "CUSTOM",
            "apiKey": "temporary-secret-key",
            "baseUrl": "http://127.0.0.1:18080/v1",
            "model": "local-model",
        },
    )
    assert rejected.status_code == 400
    assert rejected.json()["code"] == "AI_INVALID_BASE_URL"

    monkeypatch.setenv("ORDERLY_AI_ALLOW_LOCAL_PROVIDER", "true")
    local_client = make_client()
    accepted = local_client.put(
        "/v1/settings",
        headers=AUTH_HEADERS,
        json={
            "mode": "CUSTOM",
            "apiKey": "temporary-secret-key",
            "baseUrl": "http://127.0.0.1:18080/v1",
            "model": "local-model",
        },
    )
    assert accepted.status_code == 200
    assert accepted.json()["allowLocalProvider"] is True


def test_query_result_sharing_setting_cannot_be_overridden(make_client):
    client = make_client()

    response = client.put(
        "/v1/settings",
        headers=AUTH_HEADERS,
        json={
            "mode": "DEEPSEEK",
            "apiKey": "temporary-secret-key",
            "allowDeleteDirect": False,
            "allowSendQueryResultsToModel": False,
        },
    )

    assert response.status_code == 400
    assert response.json()["code"] == "INVALID_REQUEST"


def test_delete_resets_settings_without_returning_key(make_client):
    client = make_client()
    before = configure_settings(client, api_key="delete-me")

    response = client.delete("/v1/settings", headers=AUTH_HEADERS)

    assert response.status_code == 200
    payload = response.json()
    assert payload["configured"] is False
    assert payload["allowDeleteDirect"] is False
    assert "allowSendQueryResultsToModel" not in payload
    assert payload["settingsVersion"] == before["settingsVersion"] + 1
    assert "delete-me" not in response.text


def test_request_and_provider_reprs_redact_api_key():
    from orderly_ai.models import ProviderConfig, SettingsPutRequest

    secret = "repr-secret"
    request = SettingsPutRequest.model_validate(
        {"mode": "DEEPSEEK", "apiKey": secret}
    )
    config = ProviderConfig(
        mode="DEEPSEEK",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        api_key=secret,
        allow_delete_direct=False,
        version=1,
    )

    assert secret not in repr(request)
    assert secret not in repr(config)
    assert "[redacted]" in repr(config)


def test_provider_and_validation_errors_have_stable_shape(make_client, provider):
    client = make_client()

    invalid = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json={
            "goal": "",
            "conversationId": "conversation-1",
            "clientRequestId": "request-1",
            "aiPlanEnabled": True,
            "modules": [],
        },
    )
    assert invalid.status_code == 400
    assert set(invalid.json()) >= {"code", "message", "timestamp", "details"}
    assert invalid.json()["code"] == "INVALID_REQUEST"
    assert "input" not in str(invalid.json()).lower()

    configure_settings(client, api_key="provider-secret")
    provider.responses.append(ProviderError("upstream included provider-secret"))
    unavailable = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(),
    )
    assert unavailable.status_code == 502
    assert unavailable.json() == {
        "code": "AI_PROVIDER_UNAVAILABLE",
        "message": "模型服务暂时不可用，请稍后重试。",
        "timestamp": unavailable.json()["timestamp"],
    }
    assert "provider-secret" not in unavailable.text


def test_provider_http_status_is_preserved_without_echoing_secret(
    make_client,
    provider,
):
    client = make_client()
    configure_settings(client, api_key="provider-secret")
    provider.responses.append(ProviderError("模型服务返回 HTTP 401。"))

    unavailable = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(),
    )

    assert unavailable.status_code == 502
    assert unavailable.json()["code"] == "AI_PROVIDER_UNAVAILABLE"
    assert unavailable.json()["message"] == "模型服务返回 HTTP 401。"
    assert "provider-secret" not in unavailable.text


def test_settings_connection_test_uses_current_memory_key(make_client, provider):
    client = make_client()
    configure_settings(client, api_key="connection-secret")
    provider.responses.append("OK")

    response = client.post("/v1/settings/test", headers=AUTH_HEADERS)

    assert response.status_code == 200
    assert response.json() == {"ok": True, "message": "模型连接成功"}
    assert provider.test_calls == 1
    assert "connection-secret" not in response.text


def test_generic_model_completion_uses_memory_config_without_secret_echo(
    make_client,
    provider,
):
    client = make_client()
    secret = "module-codegen-secret"
    configure_settings(client, api_key=secret)
    provider.responses.append('{"steps":[]}')

    response = client.post(
        "/v1/model/complete",
        headers=AUTH_HEADERS,
        json={
            "systemPrompt": "只输出 JSON 对象。",
            "messages": [{"role": "user", "content": "生成一个候选"}],
            "timeoutSeconds": 80,
        },
    )

    assert response.status_code == 200
    assert response.json() == {"content": '{"steps":[]}'}
    assert len(provider.calls) == 1
    assert provider.calls[0].messages == [
        {"role": "user", "content": "生成一个候选"}
    ]
    assert provider.calls[0].timeout_seconds == 80
    assert secret not in response.text


def test_model_completion_diagnostic_header_propagates_only_safe_failure_stage(caplog):
    async def timeout(request):
        trace = request.extensions.get("trace")
        assert request.headers.get("X-Orderly-Diagnostic-Id") is None
        if trace:
            await trace("http11.receive_response_headers.started", {})
        raise httpx.ReadTimeout("private upstream exception", request=request)

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(timeout))
    diagnostic_id = str(uuid4())
    headers = {**AUTH_HEADERS, "X-Orderly-Diagnostic-Id": diagnostic_id}
    body = {"systemPrompt": "private prompt", "messages": [{"role": "user", "content": "private text"}]}
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider)) as client:
        configure_settings(client)
        response = client.post("/v1/model/complete", headers=headers, json=body)
        assert response.status_code == 502
        assert response.json()["details"] == {"modelStage": "response_headers"}
        assert diagnostic_id in caplog.text
        response = client.post(
            "/v1/model/complete",
            headers={**headers, "X-Orderly-Diagnostic-Id": "private-invalid-id"},
            json=body,
        )
        assert response.json().get("details") is None
    for private in ("private upstream exception", "private prompt", "private text", "private-invalid-id"):
        assert private not in caplog.text
        assert private not in response.text


def test_model_stream_ipc_reports_only_safe_events_and_complete_result():
    requests = []

    def completion(request):
        body = json.loads(request.content)
        requests.append(body)
        assert body["stream"] is True
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
            b'data: {"choices":[{"delta":{"reasoning_content":"private reasoning"}}]}\n\n'
            b'data: {"choices":[{"delta":{"content":"result"},"finish_reason":"stop"}]}\n\n'
            b'data: {"choices":[],"usage":{"completion_tokens":21}}\n\n'
            b'data: [DONE]\n\n'
        ))

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(completion))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider)) as client:
        settings = client.put("/v1/settings", headers=AUTH_HEADERS, json={
            "mode": "CUSTOM", "apiKey": "test-secret", "baseUrl": "https://example.com/v1", "model": "default-model",
        })
        version = settings.json()["settingsVersion"]
        body = {
            "systemPrompt": "private prompt",
            "messages": [{"role": "user", "content": "private text"}],
            "includeUsage": True, "model": "registered-model", "reasoningEffort": "high",
            "settingsVersion": version,
        }
        stale = client.post("/v1/model/complete/stream", headers=AUTH_HEADERS,
                            json={**body, "settingsVersion": version + 1})
        assert json.loads(stale.text.splitlines()[-1])["type"] == "error"
        assert not requests
        response = client.post(
            "/v1/model/complete/stream", headers=AUTH_HEADERS,
            json=body,
        )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/x-ndjson")
    schema_file = Path(__file__).resolve().parents[2] / "contracts/ai-service-model-stream-event.schema.json"
    validator = Draft202012Validator(json.loads(schema_file.read_text(encoding="utf-8")))
    events = [json.loads(line) for line in response.iter_lines()]
    for event in events:
        validator.validate(event)
    assert events[0] == {"type": "heartbeat"}
    assert events[1] == {"type": "output"}
    assert events[-1]["content"] == "result"
    assert events[-1]["completionTokens"] == 21
    assert events[-1]["generationDurationMs"] > 0
    assert requests[0]["model"] == "registered-model"
    assert requests[0]["reasoning_effort"] == "high"
    assert "stream_options" not in requests[0]
    assert "private reasoning" not in response.text


@pytest.mark.parametrize("response_kind", ["sse", "json", "rejected"])
def test_codegen_output_limit_and_truncated_result(response_kind):
    requests = []

    def completion(request):
        requests.append(json.loads(request.content))
        if response_kind == "rejected":
            return httpx.Response(400, json={"message": "private upstream error"})
        if response_kind == "json":
            return httpx.Response(200, json={"choices": [
                {"message": {"content": "partial"}, "finish_reason": "length"}
            ], "usage": {"completion_tokens": 1024, "completion_tokens_details": {"reasoning_tokens": 1000}}})
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
            b'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\n'
            b'data: {"choices":[],"usage":{"completion_tokens":1024,"reasoning_tokens":1000}}\n\n'
            b'data: [DONE]\n\n'
        ))

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(completion))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider)) as client:
        budget = client.put("/v1/settings", headers=AUTH_HEADERS, json={"codegenMaxOutputTokens": 1024})
        assert budget.status_code == 200
        assert budget.json()["configured"] is False
        assert budget.json()["codegenMaxOutputTokens"] == 1024
        settings = client.put("/v1/settings", headers=AUTH_HEADERS, json={
            "mode": "CUSTOM", "apiKey": "test-secret", "baseUrl": "https://example.com/v1", "model": "default",
        })
        assert settings.status_code == 200
        assert settings.json()["codegenMaxOutputTokens"] == 1024
        for invalid in (True, -1, 1.5, 2_147_483_648):
            assert client.put("/v1/settings", headers=AUTH_HEADERS, json={
                "codegenMaxOutputTokens": invalid,
            }).status_code == 400

        module_settings = client.put("/v1/configuration/module/settings", headers=AUTH_HEADERS, json={
            "mode": "CUSTOM", "apiKey": "module-secret", "baseUrl": "https://api.openai.com/v1",
            "model": "module-model",
        })
        assert module_settings.status_code == 200
        body = {"systemPrompt": "prompt", "messages": [{"role": "user", "content": "test"}], "includeUsage": True}
        path = "/v1/model/complete/stream"
        response = client.post(path, headers=AUTH_HEADERS, json=body)
        module_response = client.post(path, headers=AUTH_HEADERS, json={
            **body, "modelSource": "module", "settingsVersion": module_settings.json()["settingsVersion"],
        })
        assert requests[0]["max_tokens"] == requests[1]["max_completion_tokens"] == 1024
        for result in (response, module_response):
            stage = "output_limit_rejected" if response_kind == "rejected" else "output_truncated"
            terminal = json.loads(result.text.splitlines()[-1])
            schema_file = Path(__file__).resolve().parents[2] / "contracts/ai-service-model-stream-event.schema.json"
            Draft202012Validator(json.loads(schema_file.read_text(encoding="utf-8"))).validate(terminal)
            assert terminal["type"] == "error"
            assert terminal["stage"] == stage
            if response_kind != "rejected":
                assert terminal["completionTokens"] == 1024
                assert terminal["reasoningTokens"] == 1000
                assert terminal["generationDurationMs"] > 0
            assert '"type":"result"' not in result.text
            assert "private upstream error" not in result.text

        assert client.put("/v1/settings", headers=AUTH_HEADERS, json={
            "codegenMaxOutputTokens": 0,
        }).json()["codegenMaxOutputTokens"] == 0
        client.post(path, headers=AUTH_HEADERS, json=body)
        assert "max_tokens" not in requests[-1]


def test_deepseek_model_catalog_and_stream_use_current_selection():
    requests = []
    now = [0.0]
    available = [
        {"id": "deepseek-flash", "effort": {"supported_levels": ["low", "high"]}},
        {"id": "deepseek-v4-pro", "effort": {"supported_levels": ["low", "high", "max", "max", 9]}},
        {"id": "other-model"},
        {"id": "test-secret"},
    ]

    def upstream(request):
        assert request.headers["authorization"].startswith("Bearer test-secret")
        if request.method == "GET":
            assert str(request.url) == "https://api.deepseek.com/models"
            return httpx.Response(200, json={"data": available, "secret": "test-secret"})
        assert str(request.url) == "https://api.deepseek.com/chat/completions"
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "result"}}]})

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider, monotonic=lambda: now[0])) as client:
        settings = configure_settings(client, api_key="test-secret")
        version = settings["settingsVersion"]
        catalog = client.get("/v1/models", headers=AUTH_HEADERS)
        assert catalog.status_code == 200
        assert catalog.headers["cache-control"] == "no-store"
        assert catalog.json() == {"settingsVersion": version, "models": [
            {"id": "deepseek-flash", "reasoningEfforts": ["low", "high"]},
            {"id": "deepseek-v4-pro", "reasoningEfforts": ["low", "high", "max"]},
            {"id": "other-model", "reasoningEfforts": []},
        ]}
        schema_path = Path(__file__).resolve().parents[2] / "contracts/ai-model-catalog.schema.json"
        Draft202012Validator(json.loads(schema_path.read_text(encoding="utf-8"))).validate(catalog.json())

        body = {
            "systemPrompt": "system",
            "messages": [{"role": "user", "content": "request"}],
            "model": "deepseek-v4-pro",
            "settingsVersion": version,
        }

        def generate(**overrides):
            response = client.post("/v1/model/complete/stream", headers=AUTH_HEADERS, json={**body, **overrides})
            return json.loads(response.text.splitlines()[-1])

        assert generate(reasoningEffort="max")["type"] == "result"
        assert requests[-1]["model"] == "deepseek-v4-pro"
        assert requests[-1]["reasoning_effort"] == "max"
        assert requests[-1]["max_tokens"] == 262_144
        assert client.put("/v1/settings", headers=AUTH_HEADERS, json={"codegenMaxOutputTokens": 98_304}).status_code == 200
        assert generate()["type"] == "result"
        assert requests[-1]["max_tokens"] == 98_304
        assert client.put("/v1/settings", headers=AUTH_HEADERS, json={"codegenMaxOutputTokens": 0}).status_code == 200
        assert generate()["type"] == "result"
        assert requests[-1]["max_tokens"] == 262_144
        assert requests[-1]["model"] == "deepseek-v4-pro"
        assert "reasoning_effort" not in requests[-1]
        assert generate(model="missing")["stage"] == "model_selection_invalid"
        assert generate(model="other-model", reasoningEffort="high")["stage"] == "model_selection_invalid"
        assert generate(settingsVersion=None)["stage"] == "model_selection_invalid"

        available.pop(1)
        now[0] += 61
        assert generate()["stage"] == "model_selection_invalid"
        updated = configure_settings(client, api_key="test-secret-new")
        assert updated["settingsVersion"] != version
        assert generate()["stage"] == "settings_changed"
        assert len(requests) == 3


def test_response_decision_has_no_internal_null_fields():
    decision = Decision(kind="QUESTION", message="", question={
        "prompt": "选择目标？",
        "options": [],
    })
    dumped = decision.model_dump(by_alias=True, exclude_none=True)
    assert dumped["kind"] == "QUESTION"
    assert "actions" not in dumped
    assert "queries" not in dumped



@pytest.mark.parametrize("upstream_json", [False, True])
def test_model_stream_content_deltas_require_internal_opt_in(upstream_json):
    parts = ['{"data": "', *list("0123456789"), '"}']
    content = "".join(parts)

    def completion(request):
        assert "includeContentDeltas" not in json.loads(request.content)
        if upstream_json:
            return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})
        frames = [{"choices": [{"delta": {"reasoning_content": "private reasoning"}}]}]
        frames.extend({"choices": [{"delta": {"content": part}}]} for part in parts)
        frames.append({"choices": [{"delta": {}, "finish_reason": "stop"}]})
        data = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=data)

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(completion))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider)) as client:
        client.put("/v1/settings", headers=AUTH_HEADERS, json={
            "mode": "CUSTOM", "apiKey": "test-secret", "baseUrl": "https://example.com/v1", "model": "model",
        }).raise_for_status()
        body = {
            "systemPrompt": "Return JSON",
            "messages": [{"role": "user", "content": "demo"}],
            "includeContentDeltas": True,
        }
        response = client.post("/v1/model/complete/stream", headers=AUTH_HEADERS, json=body)
        assert response.status_code == 200
    events = [json.loads(line) for line in response.iter_lines()]
    assert events[:2] == [{"type": "heartbeat"}, {"type": "output"}]
    assert events[2:-1] == [{"type": "content_delta", "content": part}
                           for part in ([content] if upstream_json else parts)]
    assert events[-1] == {"type": "result", "content": content}


def test_model_stream_error_reports_type_without_upstream_message():
    async def aborted(request):
        await request.extensions["trace"]("http11.receive_response_body.started", {})
        raise httpx.RemoteProtocolError("private upstream details", request=request)

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(aborted))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider)) as client:
        settings = client.put("/v1/settings", headers=AUTH_HEADERS, json={
            "mode": "CUSTOM", "apiKey": "test-secret", "baseUrl": "https://example.com/v1", "model": "test",
        })
        assert settings.status_code == 200
        result = client.post("/v1/model/complete/stream", headers={
            **AUTH_HEADERS, "X-Orderly-Diagnostic-Id": "b1baf158-97af-4430-a996-ff3eafab56c1",
        }, json={"systemPrompt": "prompt", "messages": [{"role": "user", "content": "test"}]})
    assert json.loads(result.text.splitlines()[-1]) == {
        "type": "error", "stage": "response_body", "errorType": "RemoteProtocolError",
    }
    assert "private upstream details" not in result.text


def test_file_module_context_accepts_500k_only_on_generator_stream():
    import importlib.util

    repo = Path(__file__).resolve().parents[2]
    source = repo / "Module/module_system_codegen/ai/codegen_agent.py"
    spec = importlib.util.spec_from_file_location("generator_input_budget_test", source)
    assert spec is not None and spec.loader is not None
    agent = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(agent)

    received = []

    def upstream(request):
        assert request.url.host == "example.com"
        received.append(json.loads(request.content)["messages"][-1]["content"])
        return httpx.Response(200, json={"choices": [
            {"message": {"content": "offline-ok"}, "finish_reason": "stop"}
        ]})

    root = repo / "Module/module_fs"
    resources = "src/main/resources/"
    spi = resources + "META-INF/services/com.orderly.kernel.OrderlyModule"
    impl = (root / spi).read_text(encoding="utf-8").strip().replace(".", "/")
    paths = ["pom.xml", spi, resources + "orderly-modules/module_fs.json", "src/main/java/" + impl + ".java"]
    paths.extend(resources + "orderly-ui/" + name for name in ("module.json", "module.js", "module.css"))
    files = {key: (root / key).read_bytes().decode("utf-8") for key in paths}

    def context(prompt):
        schemas = {
            "proposalSchema": "codegen-proposal-result.schema.json",
            "moduleSchema": "module.schema.json",
            "moduleUiSchema": "module-ui.schema.json",
        }
        return {
            "request": {"mode": "module", "prompt": prompt, "targetModuleId": "module_fs",
                        "motionTarget": "module", "themeId": ""},
            "existingFiles": {}, "moduleCatalog": [],
            **{key: json.loads((repo / "contracts" / name).read_text(encoding="utf-8"))
               for key, name in schemas.items()},
        }

    def fit(prompt):
        return agent._fit_user_message(context(prompt), files, "module", "module_fs", [])

    prompt = "\u8c03\u6574\u6587\u4ef6\u7ba1\u7406\u5668"
    payload = fit(prompt)
    # Keep the regression above the old cap on both LF and CRLF checkouts.
    if len(payload) <= 200_000:
        prompt += "x" * (200_001 - len(payload))
        payload = fit(prompt)
    assert 200_000 < len(payload) < 500_000
    assert json.loads(payload)["existingFiles"] == files
    for ch in ("x", "\u6d4b"):
        boundary = fit(prompt + ch * (500_000 - len(payload)))
        assert len(boundary) == 500_000
        with pytest.raises(agent.ProposalFailure, match="context_budget"):
            fit(prompt + ch * (500_001 - len(payload)))

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider)) as client:
        settings = client.put("/v1/settings", headers=AUTH_HEADERS, json={
            "mode": "CUSTOM", "apiKey": "test-only", "baseUrl": "https://example.com/v1", "model": "offline",
        })
        assert settings.status_code == 200
        def send(endpoint, content):
            return client.post(endpoint, headers=AUTH_HEADERS, json={
                "systemPrompt": "offline only", "messages": [{"role": "user", "content": content}],
            })
        stream = "/v1/model/complete/stream"
        for value in (payload, boundary):
            response = send(stream, value)
            assert response.status_code == 200
            assert json.loads(response.text.splitlines()[-1])["content"] == "offline-ok"
        assert received == [payload, boundary]
        assert send(stream, boundary + "x").status_code == 400
        assert send("/v1/model/complete", payload).status_code == 400
        assert len(received) == 2
