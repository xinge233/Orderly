from __future__ import annotations

import asyncio
import hmac
import json
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from conftest import AUTH_HEADERS, IPC_TOKEN, configure_settings
from orderly_ai.app import create_app
from orderly_ai.provider import OpenAICompatibleProvider
from orderly_ai.settings import INITIAL_SETTINGS_VERSION


MODULE_SETTINGS = "/v1/configuration/module/settings"
MODULE_MODELS = "/v1/configuration/module/models"
MODEL_STREAM = "/v1/model/complete/stream"
PROMPT = {"systemPrompt": "system", "messages": [{"role": "user", "content": "request"}]}
GLOBAL_KEY = "global-test-key"
MODULE_KEY = "module-test-key"


def stream_events(response):
    assert response.status_code == 200
    return [json.loads(line) for line in response.text.splitlines()]


def test_module_stream_ipc_token_cannot_manage_credentials():
    diagnostic = str(uuid4())
    payload = PROMPT | {"settingsVersion": INITIAL_SETTINGS_VERSION}
    scope = f"orderly:model-stream\n{diagnostic}\nglobal\n{INITIAL_SETTINGS_VERSION}"
    token = hmac.new(IPC_TOKEN.encode(), scope.encode(), "sha256").hexdigest()
    scoped_headers = {"Authorization": f"Bearer {token}", "X-Orderly-Diagnostic-Id": diagnostic}
    with TestClient(create_app(ipc_token=IPC_TOKEN), headers=AUTH_HEADERS) as client:
        for path in ("/v1/settings", MODULE_SETTINGS):
            assert client.get(path, headers=scoped_headers).status_code == 401
            assert client.put(path, headers=scoped_headers, json={"apiKey": "test-key"}).status_code == 401
            assert client.delete(path, headers=scoped_headers).status_code == 401
        assert client.post(
            MODEL_STREAM, headers=scoped_headers, json=payload,
        ).status_code == 200
        for changed in ({"modelSource": "module"}, {"settingsVersion": INITIAL_SETTINGS_VERSION + 1},
                        {"settingsVersion": None}):
            assert client.post(MODEL_STREAM, headers=scoped_headers, json=payload | changed).status_code == 401
        assert client.post(MODEL_STREAM, headers=scoped_headers | {
            "X-Orderly-Diagnostic-Id": str(uuid4()),
        }, json=payload).status_code == 401


def test_module_credentials_route_to_own_upstream_and_require_key_and_version(caplog):
    calls = []

    def upstream(request):
        key, result = {
            "global.example.test": (GLOBAL_KEY, "global result"),
            "module.example.test": (MODULE_KEY, "module result"),
        }[request.url.host]
        assert request.url.path == "/v1/chat/completions"
        assert request.headers["authorization"] == f"Bearer {key}"
        for secret in (GLOBAL_KEY, MODULE_KEY, IPC_TOKEN):
            assert secret.encode() not in request.content
        payload = json.loads(request.content)
        calls.append((request.url.host, payload["model"], payload["stream"]))
        if payload["messages"][-1]["content"] == "fail":
            return httpx.Response(401, json={"error": key})
        return httpx.Response(200, json={"choices": [{"message": {"content": result}}]})

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as client:
        global_update = client.put("/v1/settings", json={
            "mode": "CUSTOM", "apiKey": GLOBAL_KEY,
            "baseUrl": "https://global.example.test/v1", "model": "global-model",
        })
        assert global_update.status_code == 200
        global_settings = global_update.json()
        initial = client.get(MODULE_SETTINGS)
        assert initial.json()["configured"] is False
        assert initial.json()["settingsVersion"] == INITIAL_SETTINGS_VERSION
        missing_catalog = client.get(MODULE_MODELS)
        assert missing_catalog.json()["code"] == "AI_NOT_CONFIGURED"
        module_prompt = {**PROMPT, "modelSource": "module", "settingsVersion": INITIAL_SETTINGS_VERSION}
        assert stream_events(client.post(MODEL_STREAM, json=module_prompt))[-1]["type"] == "error"
        assert calls == []

        chat_body = {"clientRequestId": "chat-before-module-update", "message": "hello"}
        chat = client.post("/v1/chat", json=chat_body)
        assert chat.status_code == 200
        configured = client.put(MODULE_SETTINGS, json={
            "mode": "CUSTOM", "apiKey": MODULE_KEY,
            "baseUrl": "https://module.example.test/v1", "model": "module-model",
        })
        assert configured.status_code == 200
        module_version = configured.json()["settingsVersion"]
        assert module_version == global_settings["settingsVersion"]
        assert client.get(MODULE_SETTINGS).json() == configured.json()
        assert client.post("/v1/chat", json=chat_body).json() == chat.json()
        assert calls == [("global.example.test", "global-model", False)]

        for key_fields in ({}, {"apiKey": None}, {"apiKey": "  "}):
            incomplete = client.put(MODULE_SETTINGS, json={
                "baseUrl": "https://unintended.example.test/v1", **key_fields,
            })
            assert incomplete.status_code == 400
            assert incomplete.json()["code"] == "AI_API_KEY_REQUIRED"
        assert client.get(MODULE_SETTINGS).json() == configured.json()

        for fields, stage in [
            ({"settingsVersion": None}, "model_selection_invalid"),
            ({"settingsVersion": module_version + 1}, "settings_changed"),
        ]:
            assert stream_events(client.post(MODEL_STREAM, json=module_prompt | fields))[-1] == {
                "type": "error", "stage": stage,
            }
        omitted = client.post(MODEL_STREAM, json=PROMPT | {"modelSource": "module"})
        assert stream_events(omitted)[-1]["stage"] == "model_selection_invalid"
        for invalid_source in (None, "MODULE", "other"):
            assert client.post(MODEL_STREAM, json=PROMPT | {"modelSource": invalid_source}).status_code == 400
        assert len(calls) == 1

        global_stream = client.post(MODEL_STREAM, json=PROMPT)
        assert stream_events(global_stream)[-1] == {"type": "result", "content": "global result"}
        module_prompt["settingsVersion"] = module_version
        module_stream = client.post(MODEL_STREAM, json=module_prompt | {"includeContentDeltas": True})
        events = stream_events(module_stream)
        assert events[-1] == {"type": "result", "content": "module result"}
        assert "".join(event["content"] for event in events if event["type"] == "content_delta") == "module result"
        failed = client.post(
            MODEL_STREAM,
            headers={"X-Orderly-Diagnostic-Id": str(uuid4())},
            json=module_prompt | {"messages": [{"role": "user", "content": "fail"}]},
        )
        assert stream_events(failed)[-1]["type"] == "error"

        cleared = client.delete(MODULE_SETTINGS)
        assert cleared.status_code == 200
        assert cleared.json()["settingsVersion"] == module_version + 1
        assert cleared.json()["configured"] is False
        assert client.get("/v1/settings").json() == global_settings
        assert stream_events(client.post(MODEL_STREAM, json=module_prompt))[-1]["type"] == "error"
        assert calls == [
            ("global.example.test", "global-model", False),
            ("global.example.test", "global-model", True),
            ("module.example.test", "module-model", True),
            ("module.example.test", "module-model", True),
        ]
        for response in (initial, configured, cleared, chat, global_stream, module_stream, failed):
            assert "apiKey" not in response.text
            assert GLOBAL_KEY not in response.text
            assert MODULE_KEY not in response.text
        assert "model_completion" in caplog.text
        assert GLOBAL_KEY not in caplog.text
        assert MODULE_KEY not in caplog.text


def test_deepseek_catalog_cache_isolated_even_at_equal_versions():
    calls = []
    rotated_key = "rotated-module-test-key"
    models = {GLOBAL_KEY: "global-model", MODULE_KEY: "module-model", rotated_key: "rotated-model"}

    def upstream(request):
        assert request.url.host == "api.deepseek.com"
        key = request.headers["authorization"].removeprefix("Bearer ")
        calls.append((request.method, key))
        if request.method == "GET":
            assert request.url.path == "/models"
            return httpx.Response(200, json={"data": [{"id": models[key]}, {"id": key}]})
        assert request.url.path == "/chat/completions"
        assert json.loads(request.content)["model"] == models[key]
        return httpx.Response(200, json={"choices": [{"message": {"content": models[key]}}]})

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as client:
        configure_settings(client, api_key=GLOBAL_KEY)
        assert client.put(MODULE_SETTINGS, json={"apiKey": MODULE_KEY}).status_code == 200
        for path, model in (("/v1/models", "global-model"), (MODULE_MODELS, "module-model")):
            catalog = client.get(path)
            assert catalog.status_code == 200
            assert catalog.headers["cache-control"] == "no-store"
            assert catalog.json() == {
                "settingsVersion": INITIAL_SETTINGS_VERSION + 1, "models": [{"id": model, "reasoningEfforts": []}],
            }

        global_request = PROMPT | {"modelSource": "global", "model": "global-model", "settingsVersion": INITIAL_SETTINGS_VERSION + 1}
        module_request = PROMPT | {"modelSource": "module", "model": "module-model", "settingsVersion": INITIAL_SETTINGS_VERSION + 1}
        assert stream_events(client.post(MODEL_STREAM, json=module_request))[-1]["type"] == "result"
        assert stream_events(client.post(MODEL_STREAM, json=global_request))[-1]["type"] == "result"
        invalid = client.post(MODEL_STREAM, json=module_request | {"model": "global-model"})
        assert stream_events(invalid)[-1]["stage"] == "model_selection_invalid"
        assert calls == [("GET", GLOBAL_KEY), ("GET", MODULE_KEY), ("POST", MODULE_KEY), ("POST", GLOBAL_KEY)]

        rotated = client.put(MODULE_SETTINGS, json={"apiKey": rotated_key})
        assert rotated.json()["settingsVersion"] == INITIAL_SETTINGS_VERSION + 2
        assert stream_events(client.post(MODEL_STREAM, json=module_request))[-1]["stage"] == "settings_changed"
        assert stream_events(client.post(MODEL_STREAM, json=global_request))[-1]["type"] == "result"
        refreshed = client.post(MODEL_STREAM, json=module_request | {"settingsVersion": INITIAL_SETTINGS_VERSION + 2, "model": "rotated-model"})
        assert stream_events(refreshed)[-1]["content"] == "rotated-model"
        assert calls[4:] == [("POST", GLOBAL_KEY), ("GET", rotated_key), ("POST", rotated_key)]


def test_module_stream_suppresses_echoed_key_across_content_deltas():
    echoed = MODULE_KEY

    def upstream(request):
        assert request.headers["authorization"] == f"Bearer {MODULE_KEY}"
        events = [
            {"choices": [{"delta": {"content": text}, "finish_reason": None}]}
            for text in ('{"title":"', echoed[:5], echoed[5:13], echoed[13:], '"}')
        ]
        events.append({"choices": [{"delta": {}, "finish_reason": "stop"}]})
        body = "".join(f"data: {json.dumps(event)}\n\n" for event in events) + "data: [DONE]\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body)

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as client:
        assert client.put(MODULE_SETTINGS, json={"apiKey": MODULE_KEY}).status_code == 200
        escaped = "".join(f"\\u{ord(char):04x}" for char in MODULE_KEY)
        for echoed in (MODULE_KEY, escaped):
            for include_deltas in (False, True):
                response = client.post(MODEL_STREAM, json=PROMPT | {
                    "modelSource": "module", "settingsVersion": INITIAL_SETTINGS_VERSION + 1, "includeContentDeltas": include_deltas,
                })
                events = stream_events(response)
                assert events[-1]["type"] == "error"
                forwarded = "".join(event.get("content", "") for event in events)
                assert forwarded == ('{"title":"' if include_deltas else "")


def test_module_stream_rejects_json_file_with_escaped_key():
    encoded = "".join(f"\\u{ord(char):04x}" for char in MODULE_KEY)
    file_content = '{"view":{"caption":"' + encoded + '"}}'
    upstream_content = ""

    def upstream(request):
        return httpx.Response(200, json={"choices": [{"message": {"content": upstream_content}}]})

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as client:
        settings = client.put(MODULE_SETTINGS, json={"apiKey": MODULE_KEY})
        for suffix in ("", " trailing content"):
            upstream_content = json.dumps({"steps": [{"path": "module.json", "content": file_content + suffix}]})
            response = client.post(MODEL_STREAM, json=PROMPT | {
                "modelSource": "module", "settingsVersion": settings.json()["settingsVersion"],
            })
            assert stream_events(response)[-1]["type"] == "error"
            assert "content" not in stream_events(response)[-1]


def test_module_confirmation_version_expires_after_service_restart(monkeypatch):
    from orderly_ai import settings

    def upstream(request):
        raise AssertionError("A stale attachment confirmation must not reach the new endpoint")

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as previous:
        accepted = previous.put(MODULE_SETTINGS, json={"apiKey": MODULE_KEY}).json()

    monkeypatch.setattr(settings, "INITIAL_SETTINGS_VERSION", INITIAL_SETTINGS_VERSION ^ (1 << 10))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as restarted:
        updated = restarted.put(MODULE_SETTINGS, json={
            "mode": "CUSTOM", "apiKey": "replacement-key",
            "baseUrl": "https://new.example.test/v1", "model": "replacement-model",
        }).json()
        assert updated["settingsVersion"] != accepted["settingsVersion"]
        response = restarted.post(MODEL_STREAM, json=PROMPT | {
            "modelSource": "module", "settingsVersion": accepted["settingsVersion"],
        })
        assert stream_events(response)[-1] == {"type": "error", "stage": "settings_changed"}


def test_module_catalog_and_stream_recheck_version_after_upstream():
    async def run():
        started = asyncio.Event()
        release = asyncio.Event()

        async def upstream(request):
            started.set()
            await release.wait()
            if request.method == "GET":
                return httpx.Response(200, json={"data": [{"id": "module-model"}]})
            return httpx.Response(200, json={"choices": [{"message": {"content": "old result"}}]})

        provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
        app = create_app(ipc_token=IPC_TOKEN, provider=provider)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver", headers=AUTH_HEADERS,
        ) as client:
            assert (await client.put(MODULE_SETTINGS, json={"apiKey": MODULE_KEY})).status_code == 200
            for method, path, body in (
                ("GET", MODULE_MODELS, None),
                ("POST", MODEL_STREAM, PROMPT | {"modelSource": "module", "settingsVersion": INITIAL_SETTINGS_VERSION + 2}),
            ):
                started.clear()
                release.clear()
                request = asyncio.create_task(client.request(method, path, json=body))
                await started.wait()
                rotated = await client.put(MODULE_SETTINGS, json={"apiKey": f"new-{method}-key"})
                assert rotated.status_code == 200
                release.set()
                response = await request
                if method == "GET":
                    assert response.status_code == 409
                    assert response.json()["code"] == "AI_SETTINGS_CHANGED"
                else:
                    assert stream_events(response)[-1]["stage"] == "settings_changed"

    async def run_with_timeout():
        async with asyncio.timeout(5):
            await run()

    asyncio.run(run_with_timeout())


def test_verified_settings_use_new_key_and_preserve_previous_settings_on_rejection():
    attempts = []

    def upstream(request):
        credential = request.headers["authorization"]
        attempts.append(credential)
        if credential != "Bearer accepted-test-key":
            return httpx.Response(401, json={"error": "rejected-test-key"})
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    provider = OpenAICompatibleProvider(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider), headers=AUTH_HEADERS) as client:
        for path in ("/v1/settings", MODULE_SETTINGS):
            before = client.get(path).json()
            rejected = {"apiKey": "rejected-test-key", "verifyConnection": True}
            failure = client.put(path, json=rejected)
            assert failure.status_code == 502
            assert "HTTP 401" in failure.text
            assert rejected["apiKey"] not in failure.text
            assert client.get(path).json() == before

            success = client.put(path, json=rejected | {"apiKey": "accepted-test-key"})
            assert success.status_code == 200
            saved = success.json()
            assert saved["configured"] is True
            assert saved["settingsVersion"] == before["settingsVersion"] + 1

            assert client.put(path, json=rejected).status_code == 502
            assert client.get(path).json() == saved

    assert attempts == [
        "Bearer rejected-test-key", "Bearer accepted-test-key", "Bearer rejected-test-key",
    ] * 2
