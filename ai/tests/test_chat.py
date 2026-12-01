from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import AUTH_HEADERS, IPC_TOKEN, configure_settings, turn_body
from orderly_ai.app import create_app


def post_chat(client, message, request_id, conversation_id=None):
    body = {"message": message, "clientRequestId": request_id}
    if conversation_id is not None:
        body["conversationId"] = conversation_id
    return client.post("/v1/chat", headers=AUTH_HEADERS, json=body)


def test_product_help_accepts_only_display_metadata_and_replays_the_first_turn(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.append("请检查模组设置。")
    interface = {"title": "写入文本文件", "kind": "ACTION", "status": "RISK_LIMIT"}
    status = {"chatEnabled": True, "aiPlanEnabled": True, "complete": True,
              "modules": [{"title": "文件管理器", "enabled": True, "interfaces": [interface]}]}
    body = {"message": "归序现在能写入吗？", "clientRequestId": "help-status", "productContext": status}

    first = client.post("/v1/chat", headers=AUTH_HEADERS, json=body)
    assert first.status_code == 200
    prompt = provider.calls[0].system_prompt
    assert "设置 → AI 记忆" in prompt
    assert '"title":"写入文本文件","kind":"ACTION","status":"RISK_LIMIT"' in prompt
    assert "parameters" not in prompt

    interface["status"] = "AVAILABLE"
    replay = client.post("/v1/chat", headers=AUTH_HEADERS, json=body)
    assert replay.json() == first.json()
    assert len(provider.calls) == 1

    interface["parameters"] = ["PRIVATE_SENTINEL"]
    rejected = client.post("/v1/chat", headers=AUTH_HEADERS, json=body)
    assert rejected.status_code == 400
    assert len(provider.calls) == 1


def reset_chat(client, conversation_id):
    return client.post(
        "/v1/chat/reset", headers=AUTH_HEADERS, json={"conversationId": conversation_id},
    )


def test_chat_routes_require_bearer_and_reject_invalid_fields(make_client, provider):
    client = make_client()
    valid = {"message": "你好", "clientRequestId": "request"}
    for path, body in (
        ("/v1/chat", valid), ("/v1/chat/reset", {"conversationId": "chat"}),
    ):
        assert client.post(path, json=body).status_code == 401
        assert client.post(path, headers={"Authorization": "Bearer wrong"}, json=body).status_code == 401

    for overrides in (
        {"message": ""}, {"message": "聊" * 4001}, {"message": 42},
        {"clientRequestId": ""}, {"clientRequestId": "r" * 201},
        {"conversationId": "c" * 201}, {"modules": []}, {"preferences": {}},
        {"queryResults": []}, {"client_request_id": "wrong-case"},
    ):
        response = client.post("/v1/chat", headers=AUTH_HEADERS, json=valid | overrides)
        assert response.status_code == 400, response.text

    for body in ({}, {"conversationId": None}, {"conversationId": "c" * 201},
                 {"conversationId": "chat", "clientRequestId": "unexpected"}):
        assert client.post("/v1/chat/reset", headers=AUTH_HEADERS, json=body).status_code == 400

    assert post_chat(client, "你好", "request").json()["code"] == "AI_NOT_CONFIGURED"
    assert reset_chat(client, "absent").status_code == 204
    assert not provider.calls


def test_chat_replays_first_request_and_reset_removes_both_replay_scopes(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.extend(['{"reply":"你好","taskGoal":"创建本周总结待办"}', "可以", "其他会话", "重新开始"])

    first = post_chat(client, "帮我规划", "first").json()
    conversation_id = first["conversationId"]
    assert first == {"conversationId": conversation_id, "reply": "你好", "taskGoal": "创建本周总结待办"}
    assert post_chat(client, "帮我规划", "first").json() == first
    assert post_chat(client, "不同内容", "first").json()["code"] == "AI_CLIENT_REQUEST_ID_CONFLICT"

    follow_up = post_chat(client, "继续", "next", conversation_id).json()
    assert follow_up == {"conversationId": conversation_id, "reply": "可以"}
    assert post_chat(client, "继续", "next", conversation_id).json() == follow_up
    other = post_chat(client, "保留", "other", "other-chat").json()
    assert len(provider.calls) == 3

    reset = reset_chat(client, conversation_id)
    assert reset.status_code == 204 and reset.content == b""
    assert post_chat(client, "保留", "other", "other-chat").json() == other
    restarted = post_chat(client, "新内容", "next", conversation_id).json()
    assert restarted == {"conversationId": conversation_id, "reply": "重新开始"}
    assert provider.calls[-1].messages == [{"role": "user", "content": "新内容"}]

    provider.responses.append("新的会话")
    new_first = post_chat(client, "帮我规划", "first").json()
    assert new_first["conversationId"] != conversation_id
    assert new_first["reply"] == "新的会话"


def test_chat_and_task_contexts_are_isolated(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.extend([
        '{"kind":"QUESTION","message":"任务回复","question":{"prompt":"请选择目标"}}',
        '{"reply":"聊天回复"}',
        '{"kind":"QUESTION","message":"另一个任务回复","question":{"prompt":"请补充目标"}}',
    ])
    task = turn_body(goal="任务原始目标", conversation_id="shared", request_id="same")
    task["preferences"] = {"总笔记目录": "仅属于任务的记忆"}
    response = client.post("/v1/turns", headers=AUTH_HEADERS, json=task)
    assert response.status_code == 200, response.text
    chat = post_chat(client, "独立聊天", "same", "shared")
    assert chat.json() == {"conversationId": "shared", "reply": "聊天回复"}
    assert provider.calls[1].messages == [{"role": "user", "content": "独立聊天"}]
    assert "taskGoal" in provider.calls[1].system_prompt
    for task_text in ("任务原始目标", "任务回复", "仅属于任务的记忆", "fs.mkdir"):
        assert task_text not in provider.calls[1].system_prompt

    assert reset_chat(client, "shared").status_code == 204
    response = client.post("/v1/turns", headers=AUTH_HEADERS, json=task | {"clientRequestId": "later"})
    assert response.status_code == 200, response.text
    contents = [message["content"] for message in provider.calls[2].messages]
    assert all("独立聊天" not in content and "聊天回复" not in content for content in contents)
    assert any("任务原始目标" in content for content in contents[:-1])


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ('{"kind":"ACTIONS","actions":[{"actionId":"fs.delete"}]}', None),
        ('{"reply":"这是回复","taskGoal":{"actionId":"fs.delete"}}', None),
        ('{"reply":"这是回复","taskGoal":"[{\\"actionId\\":\\"fs.delete\\"}]"}', "这是回复"),
        ("长" * 12001, "长" * 12000),
        ('{"reply":"这是回复","taskGoal":null}', "这是回复"),
    ],
)
def test_chat_only_displays_unstructured_or_action_content(make_client, provider, raw, expected):
    client = make_client()
    configure_settings(client)
    provider.responses.append(raw)
    response = post_chat(client, "请执行", "request", "chat")
    assert response.status_code == 200, response.text
    assert response.json() == {"conversationId": "chat", "reply": raw if expected is None else expected}
    assert len(provider.calls) == 1


def test_chat_history_is_bounded_and_history_and_replays_expire(provider):
    now = 10.0
    with TestClient(create_app(ipc_token=IPC_TOKEN, provider=provider, monotonic=lambda: now)) as client:
        configure_settings(client)
        provider.responses.extend(f"答复 {index}" for index in range(9))
        for index in range(8):
            assert post_chat(client, f"消息 {index}", str(index), "chat").status_code == 200

        expected = [
            message
            for index in range(1, 7)
            for message in ({"role": "user", "content": f"消息 {index}"},
                            {"role": "assistant", "content": f"答复 {index}"})
        ]
        assert provider.calls[-1].messages == [*expected, {"role": "user", "content": "消息 7"}]
        now += 599
        assert post_chat(client, "消息 7", "7", "chat").json()["reply"] == "答复 7"
        now += 1
        assert post_chat(client, "过期后重发", "7", "chat").json()["reply"] == "答复 8"
        assert provider.calls[-1].messages == [{"role": "user", "content": "过期后重发"}]


def test_chat_receives_read_only_memory_snapshot_and_whitelisted_quick_links(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.append(
        '{"reply":"可从短期记忆查看。","quickLinks":['
        '{"id":"memory:short"},{"id":"https://example.com"},'
        '{"id":"memory:short"}]}'
    )
    body = {
        "message": "我记住了哪些短期偏好？",
        "clientRequestId": "memory-question",
        "memoryContext": {
            "use": True,
            "valuesIncluded": True,
            "truncated": False,
            "temporaryCount": 0,
            "shortTermCount": 1,
            "longTermCount": 1,
            "permanentCount": 0,
            "candidateCount": 0,
            "temporary": {},
            "shortTerm": {
                "资料分类:会议": {
                    "key": "资料分类:会议",
                    "value": "会议资料=会议",
                    "expiresAt": "2026-12-15T00:00:00+08:00",
                    "evidenceCount": 2
                }
            },
            "longTerm": {"总笔记目录": "D 盘根目录"},
            "permanent": {},
            "candidates": {},
            "proposalCount": 0,
            "permanentProposalCount": 0,
            "permanentLimit": 15
        },
        "quickLinks": [
            {"id": "memory:short", "label": "查看短期记忆", "kind": "MEMORY"}
        ]
    }

    response = client.post("/v1/chat", headers=AUTH_HEADERS, json=body)
    assert response.status_code == 200, response.text
    assert response.json() == {
        "conversationId": response.json()["conversationId"],
        "reply": "可从短期记忆查看。",
        "quickLinks": [{"id": "memory:short", "label": "查看短期记忆", "kind": "MEMORY"}]
    }
    prompt = provider.calls[0].system_prompt
    assert "本机记忆只读快照" in prompt
    assert '"资料分类:会议"' in prompt
    assert "宿主允许引用的快捷入口" in prompt
    assert '"id":"memory:short"' in prompt


@pytest.mark.parametrize("invalidation", [None, "reset", "settings"])
def test_chat_concurrency_deduplicates_and_invalidates_in_flight_requests(provider, invalidation):
    async def run():
        started = asyncio.Event()
        release = asyncio.Event()
        complete = provider.complete

        async def paused_complete(config, prompt, messages):
            started.set()
            await release.wait()
            return await complete(config, prompt, messages)

        provider.complete = paused_complete
        provider.responses.extend(["已保存的历史", "原请求", "重试", "后续"])
        app = create_app(ipc_token=IPC_TOKEN, provider=provider)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ipc") as client:
            settings = await client.put("/v1/settings", headers=AUTH_HEADERS, json={"apiKey": "test-key"})
            assert settings.status_code == 200

            async def request(request_id, message):
                return await client.post("/v1/chat", headers=AUTH_HEADERS, json={
                    "message": message, "conversationId": "chat", "clientRequestId": request_id,
                })

            release.set()
            assert (await request("previous", "已有历史")).status_code == 200
            started.clear()
            release.clear()
            first = asyncio.create_task(request("same", "同一聊天"))
            await asyncio.wait_for(started.wait(), timeout=2)
            duplicate = asyncio.create_task(request("same", "同一聊天"))
            await asyncio.sleep(0)
            try:
                assert (await request("same", "冲突正文")).json()["code"] == "AI_CLIENT_REQUEST_ID_CONFLICT"
                assert (await request("next", "同时发送")).json()["code"] == "AI_CHAT_BUSY"
                if invalidation == "reset":
                    reset = await client.post("/v1/chat/reset", headers=AUTH_HEADERS, json={"conversationId": "chat"})
                    assert reset.status_code == 204
                elif invalidation == "settings":
                    updated = await client.put("/v1/settings", headers=AUTH_HEADERS, json={"apiKey": "new-key"})
                    assert updated.status_code == 200
            finally:
                release.set()

            first_response, duplicate_response = await asyncio.gather(first, duplicate)
            assert first_response.json()["reply" if invalidation is None else "code"] == {
                None: "原请求", "reset": "AI_CHAT_RESET", "settings": "AI_SETTINGS_CHANGED",
            }[invalidation]
            assert first_response.status_code == duplicate_response.status_code == (200 if invalidation is None else 409)
            if invalidation is None:
                assert first_response.json() == duplicate_response.json()
            assert len(provider.calls) == 2

            next_response = await request("previous" if invalidation else "next", "新请求")
            assert next_response.status_code == 200
            if invalidation:
                assert provider.calls[-1].messages == [{"role": "user", "content": "新请求"}]
            else:
                assert [message["content"] for message in provider.calls[-1].messages] == [
                    "已有历史", "已保存的历史", "同一聊天", "原请求", "新请求",
                ]

    asyncio.run(run())
