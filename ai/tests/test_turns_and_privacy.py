from __future__ import annotations

from collections import deque
from copy import deepcopy

import pytest

from conftest import AUTH_HEADERS, configure_settings, turn_body


QUESTION = (
    '{"kind":"QUESTION","message":"需要补充",'
    '"question":{"prompt":"请选择目标？","options":["A","B"]}}'
)


def test_only_validated_preferences_enter_the_turn_prompt(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.append(QUESTION)
    payload = turn_body()
    payload["preferences"] = {"日程范围": "7", "总笔记目录": "D 盘根目录"}
    response = client.post("/v1/turns", headers=AUTH_HEADERS, json=payload)
    assert response.status_code == 200
    assert "D 盘根目录" in provider.calls[0].system_prompt
    assert "本次明确要求" in provider.calls[0].system_prompt

    payload["preferences"]["未授权字段"] = "任意数据"
    response = client.post("/v1/turns", headers=AUTH_HEADERS, json=payload)
    assert response.status_code == 400
    assert len(provider.calls) == 1


def test_plan_disabled_gets_one_repair_then_returns_question(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses = deque(
        [
            '{"kind":"PLAN","actions":[{"moduleId":"module_fs",'
            '"actionId":"fs.mkdir","arguments":{"path":"验收"}}]}',
            QUESTION,
        ]
    )

    response = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(ai_plan_enabled=False),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "QUESTION"
    assert len(provider.calls) == 2
    repair_prompt = provider.calls[1].messages[-1]["content"]
    assert "ACTIONS、QUESTION" in repair_prompt
    assert "PLAN" not in repair_prompt


def test_plan_disabled_second_plan_fails_with_invalid_response(make_client, provider):
    client = make_client()
    configure_settings(client)
    plan = (
        '{"kind":"PLAN","actions":[{"moduleId":"module_fs",'
        '"actionId":"fs.mkdir","arguments":{"path":"验收"}}]}'
    )
    provider.responses = deque([plan, plan])

    response = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(ai_plan_enabled=False),
    )

    assert response.status_code == 502
    assert response.json()["code"] == "AI_INVALID_RESPONSE"
    assert len(provider.calls) == 2


def test_query_is_available_by_default_and_limited_to_four(
    make_client,
    provider,
):
    client = make_client()
    configure_settings(client)
    four_queries = (
        '{"kind":"QUERY","message":"读取摘要","queries":['
        + ",".join(
            [
                '{"moduleId":"module_fs","queryId":"fs.summary","arguments":{}}'
            ]
            * 4
        )
        + "]}"
    )
    provider.responses.append(four_queries)

    response = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "QUERY"
    assert response.json()["conversationId"] == "conversation-1"
    assert set(response.json()) == {
        "kind",
        "conversationId",
        "message",
        "queries",
    }
    assert len(response.json()["queries"]) == 4
    assert set(response.json()["queries"][0]) == {
        "moduleId",
        "queryId",
        "arguments",
    }


def test_five_queries_trigger_one_repair_and_then_fail(make_client, provider):
    client = make_client()
    configure_settings(client)
    five_queries = (
        '{"kind":"QUERY","queries":['
        + ",".join(
            [
                '{"moduleId":"module_fs","queryId":"fs.summary","arguments":{}}'
            ]
            * 5
        )
        + "]}"
    )
    provider.responses = deque([five_queries, five_queries])

    response = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(),
    )

    assert response.status_code == 502
    assert response.json()["code"] == "AI_INVALID_RESPONSE"
    assert len(provider.calls) == 2


def query_results_body(*, payload: dict | None = None) -> dict:
    result = {
        "moduleId": "module_fs",
        "queryId": "fs.summary",
        "status": "OK",
        "payload": payload or {"files": 3},
        "message": "",
    }
    return {
        **turn_body(
            goal="根据摘要继续",
            request_id="query-results-1",
        ),
        "queryResults": [result],
    }


def test_query_results_are_always_sent_and_cannot_return_query(
    make_client,
    provider,
):
    client = make_client()
    configure_settings(client)
    provider.responses = deque(
        [
            '{"kind":"QUERY","queries":[{"moduleId":"module_fs",'
            '"queryId":"fs.summary","arguments":{}}]}',
            QUESTION,
        ]
    )

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=query_results_body(payload={"files": 3, "title": "摘要"}),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "QUESTION"
    result_message = provider.calls[0].messages[-1]["content"]
    assert '"files":3' in result_message
    assert "禁止再次 QUERY" in result_message
    assert "ACTIONS、PLAN、QUESTION" in provider.calls[1].messages[-1]["content"]


def test_query_results_can_return_a_validated_view(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.append(
        '{"kind":"VIEW","message":"已整理结果","view":{'
        '"sourceQuery":1,"layout":"keyValue","title":"文件摘要",'
        '"fields":[{"key":"files","label":"文件数","format":"number"}]}}'
    )

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=query_results_body(payload={"files": 3}),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "VIEW"
    assert response.json()["view"]["sourceQuery"] == 1
    assert response.json()["view"]["fields"][0]["key"] == "files"
    assert "display.prompt" in provider.calls[0].messages[-1]["content"]
    assert "以文件数摘要展示文件概况" in provider.calls[0].system_prompt


def test_view_is_forbidden_before_query_results(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses = deque(
        [
            '{"kind":"VIEW","view":{"sourceQuery":1,"layout":"table",'
            '"title":"非法视图","fields":[]}}',
            QUESTION,
        ]
    )

    response = client.post(
        "/v1/turns",
        headers=AUTH_HEADERS,
        json=turn_body(),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "QUESTION"
    assert "ACTIONS、PLAN、QUESTION、QUERY" in provider.calls[1].messages[-1]["content"]


def test_view_fields_must_exist_in_query_result(make_client, provider):
    client = make_client()
    configure_settings(client)
    invalid = (
        '{"kind":"VIEW","view":{"sourceQuery":1,"layout":"keyValue",'
        '"title":"非法字段","fields":[{"key":"missing","label":"不存在",'
        '"format":"text"}]}}'
    )
    provider.responses = deque([invalid, QUESTION])

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=query_results_body(payload={"files": 3}),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "QUESTION"
    repair = provider.calls[1].messages[-1]["content"]
    assert "不存在的字段" in repair


def test_view_fields_can_reference_null_values(make_client, provider):
    client = make_client()
    configure_settings(client)
    provider.responses.append(
        '{"kind":"VIEW","view":{"sourceQuery":1,"layout":"keyValue",'
        '"title":"文件摘要","fields":[{"key":"note","label":"备注",'
        '"format":"text"}]}}'
    )

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=query_results_body(payload={"note": None}),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "VIEW"
    assert response.json()["view"]["fields"][0]["key"] == "note"


def test_table_view_requires_an_array_row_path(make_client, provider):
    client = make_client()
    configure_settings(client)
    invalid = (
        '{"kind":"VIEW","view":{"sourceQuery":1,"layout":"table",'
        '"title":"非法路径","rowPath":"note","fields":[]}}'
    )
    provider.responses = deque([invalid, QUESTION])

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=query_results_body(payload={"note": "不是数组"}),
    )

    assert response.status_code == 200
    assert response.json()["kind"] == "QUESTION"
    repair = provider.calls[1].messages[-1]["content"]
    assert "rowPath 必须指向数组" in repair


def test_query_result_validation_rejects_payload_for_failed_status(make_client):
    client = make_client()
    configure_settings(client)
    body = query_results_body()
    body["queryResults"][0]["status"] = "FAILED"
    body["queryResults"][0]["payload"] = {"unexpected": True}

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=body,
    )

    assert response.status_code == 400
    assert response.json()["code"] == "INVALID_REQUEST"


def test_single_query_result_over_16_kib_is_rejected(make_client, provider):
    client = make_client()
    configure_settings(client)

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=query_results_body(payload={"text": "x" * (17 * 1024)}),
    )

    assert response.status_code == 422
    assert response.json()["code"] == "AI_QUERY_RESULT_TOO_LARGE"
    assert len(provider.calls) == 0


def test_total_query_results_over_64_kib_is_rejected(
    make_client,
    provider,
    monkeypatch,
):
    monkeypatch.setattr(
        "orderly_ai.service.QUERY_RESULT_ITEM_LIMIT_BYTES",
        100 * 1024,
    )
    client = make_client()
    configure_settings(client)
    body = query_results_body()
    body["queryResults"] = [
        {
            "moduleId": "module_fs",
            "queryId": "fs.summary",
            "status": "OK",
            "payload": {"text": "x" * (20 * 1024)},
            "message": "",
        }
        for _ in range(4)
    ]

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=body,
    )

    assert response.status_code == 422
    assert response.json()["code"] == "AI_QUERY_RESULT_TOO_LARGE"
    assert "总计" in response.json()["message"]
    assert len(provider.calls) == 0


def test_query_results_array_is_limited_to_four(make_client):
    client = make_client()
    configure_settings(client)
    body = query_results_body()
    body["queryResults"] = [
        {
            "moduleId": "module_fs",
            "queryId": "fs.summary",
            "status": "TRUNCATED",
            "message": "too large",
        }
    ] * 5

    response = client.post(
        "/v1/turns/query-results",
        headers=AUTH_HEADERS,
        json=body,
    )

    assert response.status_code == 400
    assert response.json()["code"] == "INVALID_REQUEST"


@pytest.mark.parametrize("endpoint", ["/v1/turns", "/v1/turns/query-results"])
@pytest.mark.parametrize("change", ["plan", "module", "tool", "context"])
def test_plan_replay_requires_the_same_decision_inputs(make_client, provider, endpoint, change):
    client = make_client()
    configure_settings(client)
    provider.responses.append(
        '{"kind":"PLAN","actions":[{"moduleId":"module_fs",'
        '"actionId":"fs.mkdir","arguments":{"path":"验收"}}]}'
    )
    body = turn_body()
    if endpoint.endswith("query-results"):
        body["queryResults"] = [
            {"moduleId": "module_fs", "queryId": "fs.summary", "status": "OK", "payload": {"files": 2}},
        ]
    first = client.post(endpoint, headers=AUTH_HEADERS, json=body)
    assert first.status_code == 200 and first.json()["kind"] == "PLAN"
    changed = deepcopy(body)
    if change == "plan":
        changed["aiPlanEnabled"] = False
    elif change == "module":
        changed["modules"] = []
    elif change == "tool":
        changed["modules"][0]["actions"] = []
    else:
        changed["productContext"] = {"chatEnabled": False, "aiPlanEnabled": True, "complete": True, "modules": []}
    conflict = client.post(endpoint, headers=AUTH_HEADERS, json=changed)
    assert conflict.status_code == 409 and conflict.json()["code"] == "AI_CLIENT_REQUEST_ID_CONFLICT"
    assert "actions" not in conflict.json()
    replay = client.post(endpoint, headers=AUTH_HEADERS, json=dict(reversed(body.items())))
    assert replay.status_code == 200 and replay.json() == first.json()
    assert len(provider.calls) == 1
