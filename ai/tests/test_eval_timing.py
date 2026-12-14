"""评测时只用内存上游，不发真实请求，也不依赖本机的模型配置。"""

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from evals import CASES, NOW, run_live
from evals.timing import EvaluationProvider


BY_ID = {case.id: case for case in CASES}


def agenda(day, start="12:00"):
    return json.dumps({"kind": "QUERY", "queries": [{
        "moduleId": "module_calendar", "queryId": "calendar.agenda",
        "arguments": {"from": f"2026-12-{day:02}T{start}:00+08:00", "to": f"2026-12-{day:02}T16:00:00+08:00"},
    }]})


def response(content, tokens=None):
    body = {"choices": [{"message": {"content": content}}]}
    if tokens is not None:
        body["usage"] = {"prompt_tokens": tokens, "completion_tokens": 3}
    return httpx.Response(200, json=body)


def exercise(monkeypatch, capsys, handler, *ids, expected=0):
    provider = EvaluationProvider(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(run_live, "EvaluationProvider", lambda: provider)
    assert asyncio.run(run_live.run([BY_ID[key] for key in ids], "private-eval-key")) == expected
    captured = capsys.readouterr()
    assert not captured.err
    return [json.loads(line) for line in captured.out.splitlines()]


@pytest.mark.parametrize(("scenario", "day", "start", "expected"), [
    ("tomorrow", 14, "12:00", "pass"),
    ("stale-day", 7, "12:00", "wrong_arguments"),
    ("lost-time-window", 14, "09:00", "wrong_arguments"),
])
def test_followup_03_replay(monkeypatch, capsys, request, scenario, day, start, expected):
    """独立会话重复同一组输入，避免复用请求 ID 命中服务的幂等缓存。"""
    case = BY_ID["followup-03"]
    previous = {"role": "user", "content": case.previous}
    history = [previous, {"role": "assistant", "content": agenda(7)}, {"role": "user", "content": case.goal}]

    def handler(req):
        messages = json.loads(req.content)["messages"]
        assert messages[0]["role"] == "system"
        has_clock = NOW.isoformat() in messages[0]["content"]
        assert has_clock
        sent.append(messages[1:])
        return response(agenda(7) if len(sent) == 1 else agenda(day, start))

    samples = 3 if expected == "pass" else 1
    for sample in range(1, samples + 1):
        sent = []
        row, = exercise(monkeypatch, capsys, handler, case.id, expected=int(expected != "pass"))
        assert sent == [[previous], history]
        assert row["id"] == case.id and row["result"] == expected
        assert row["calls"] == row["completed"] == 2 and row["repairs"] == 0
        assert [t["turn"] for t in row["turns"]] == ["initial", "followup"]
        for turn in row["turns"]:
            assert turn["calls"] == turn["completed"] == 1 and turn["repairs"] == 0
            assert turn["total_seconds"] + 1e-6 >= turn["seconds"] >= 0
        if request.config.getoption("capture") == "no":
            with capsys.disabled():
                print("\n" + json.dumps({
                    "source": "mock", "id": case.id, "sample": sample,
                    "scenario": scenario, "expected": expected,
                    "result": row["result"], "calls": row["calls"], "repairs": row["repairs"],
                    "turn_ms": {t["turn"]: round(t["total_seconds"] * 1000, 3) for t in row["turns"]},
                }))


def test_timing_separates_request_and_followup_without_changing_payload_or_score(monkeypatch, capsys, caplog):
    sent = []

    async def handler(request):
        sent.append(json.loads(request.content))
        assert sent[-1]["stream"] is False
        trace = request.extensions["trace"]
        for event in ("connection.connect_tcp", "http11.send_request_headers", "http11.receive_response_headers"):
            await trace(event + ".started", {"request": SimpleNamespace(method=b"POST")})
            await trace(event + ".complete", {"return_value": (b"HTTP/1.1", 200, b"OK", [(b"x-request-id", b"private-id")])})
        return [response(agenda(7), 10), response(agenda(14), 12), response("最多十五条。", 7)][len(sent) - 1]

    case = BY_ID["followup-03"]
    with caplog.at_level("INFO", logger="uvicorn.error"):
        row, chat = exercise(monkeypatch, capsys, handler, case.id, "chat-02")
    assert len(sent) == 3
    assert sent[0]["messages"][-1]["content"] == case.previous
    assert sent[1]["messages"][-1]["content"] == case.goal
    assert row["result"] == chat["result"] == "pass"
    assert row["prompt_tokens"] == 22 and row["completion_tokens"] == 6
    assert row["calls"] == row["completed"] == 2 and row["repairs"] == 0
    first, second = row["turns"]
    assert [first["turn"], second["turn"]] == ["initial", "followup"]
    assert [first["prompt_tokens"], second["prompt_tokens"]] == [10, 12]
    assert first["seconds"] + second["seconds"] == pytest.approx(row["seconds"])
    for turn in row["turns"]:
        assert turn["calls"] == turn["completed"] == turn["usage_samples"] == 1
        assert turn["completion_tokens"] == 3 and turn["repairs"] == 0
        assert turn["total_seconds"] + 1e-6 >= turn["seconds"] >= 0
        phases, = turn["transport_ms"]
        assert phases["tcp_connect"] >= 0 and phases["response_headers"] >= 0
        assert phases["ttft"] is phases["tls"] is phases["response_body"] is None
    assert len(chat["turns"]) == 1 and chat["turns"][0]["prompt_tokens"] == 7
    assert "model_completion" not in caplog.text
    output = json.dumps([row, chat], ensure_ascii=False) + caplog.text
    for private in (case.goal, case.previous, "private-eval-key", "private-id", "最多十五条。", "calendar.agenda"):
        assert private not in output


def test_timing_first_turn_failed_repair_does_not_count_unstarted_followup(monkeypatch, capsys):
    replies = iter([response("invalid private model text", 15), response("still invalid")])
    row, = exercise(monkeypatch, capsys, lambda request: next(replies), "followup-03", expected=1)
    assert row["result"] == "AI_INVALID_RESPONSE"
    first, = row["turns"]
    assert first["turn"] == "initial" and first["calls"] == first["completed"] == 2
    assert first["repairs"] == row["repairs"] == 1
    assert len(first["transport_ms"]) == 2 and first["usage_samples"] == 1
    assert first["prompt_tokens"] is first["completion_tokens"] is None
    assert first["usage_by_attempt"][1] is None
    assert "invalid private" not in json.dumps(row)


def test_timing_failed_followup_keeps_first_turn_and_stops_at_provider_error(monkeypatch, capsys):
    calls = []

    async def handler(request):
        calls.append(1)
        if len(calls) == 1:
            return response(agenda(7), 19)
        await request.extensions["trace"]("connection.connect_tcp.started", {})
        raise httpx.ConnectError("private connection error")

    row, = exercise(monkeypatch, capsys, handler, "followup-03", "chat-02", expected=1)
    assert row["result"] == "AI_PROVIDER_UNAVAILABLE" and len(calls) == 2
    first, second = row["turns"]
    assert first["prompt_tokens"] == 19 and first["completed"] == 1
    assert second["calls"] == 1 and second["completed"] == 0 and second["repairs"] == 0
    assert second["prompt_tokens"] is None and second["transport_ms"][0]["tcp_connect"] is None
    assert first["usage_by_attempt"][0]["prompt_tokens"] == 19
    assert second["usage_by_attempt"] == [None]
    assert "private connection error" not in json.dumps(row)


def test_timing_followup_repair_keeps_unknown_stages_and_sums_known_usage(monkeypatch, capsys):
    replies = iter([response(agenda(7), 5), response("bad format", 9), response(agenda(14), 14)])
    row, = exercise(monkeypatch, capsys, lambda request: next(replies), "followup-03")
    first, second = row["turns"]
    assert row["result"] == "pass" and row["calls"] == 3
    assert first["repairs"] == 0 and second["repairs"] == row["repairs"] == 1
    assert second["prompt_tokens"] == 23 and second["completion_tokens"] == 6
    assert len(second["transport_ms"]) == 2
    assert all(value is None for item in second["transport_ms"] for value in item.values())


def test_eval_usage_tracks_cache_and_reported_reasoning_per_attempt(monkeypatch, capsys):
    def sample(content, **usage):
        return httpx.Response(200, json={
            "choices": [{"message": {"content": content, "reasoning_content": "private-text"}}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 25, "extra": "private-field", **usage},
        })

    replies = iter([
        sample(agenda(7), prompt_cache_hit_tokens=80, prompt_cache_miss_tokens=20,
               completion_tokens_details={"reasoning_tokens": 15, "extra": "private-detail"}),
        sample("bad format", prompt_cache_hit_tokens=90, prompt_cache_miss_tokens=30, reasoning_tokens=26),
        sample(agenda(14), prompt_cache_hit_tokens=0, prompt_cache_miss_tokens=True, reasoning_tokens=0),
        sample("最多十五条。", prompt_cache_hit_tokens=-1, completion_tokens_details={"reasoning_tokens": False}),
    ])
    row, chat = exercise(monkeypatch, capsys, lambda req: next(replies), "followup-03", "chat-02")
    first, second = row["turns"]
    assert first["usage_by_attempt"] == [{
        "prompt_tokens": 100, "completion_tokens": 25, "reasoning_tokens": 15,
        "prompt_cache_hit_tokens": 80, "prompt_cache_miss_tokens": 20,
    }]
    failed, repaired = second["usage_by_attempt"]
    assert len(second["transport_ms"]) == len(second["usage_by_attempt"]) == 2
    assert failed["prompt_cache_hit_tokens"] is failed["prompt_cache_miss_tokens"] is failed["reasoning_tokens"] is None
    assert repaired["prompt_cache_hit_tokens"] == repaired["reasoning_tokens"] == 0
    assert repaired["prompt_cache_miss_tokens"] is None
    other, = chat["turns"][0]["usage_by_attempt"]
    assert other["prompt_cache_hit_tokens"] is other["reasoning_tokens"] is None
    assert row["completion_tokens"] == 75 and second["completion_tokens"] == 50
    assert "private-" not in json.dumps([row, chat])


@pytest.mark.parametrize(("case_id", "first", "expected"), [
    ("followup-03", agenda(14), "initial_wrong_arguments"),
    ("followup-03", agenda(7, "09:00"), "initial_wrong_arguments"),
    ("followup-03", '{"kind":"PLAN","actions":[{"moduleId":"module_fs","actionId":"fs.write",'
                    '"arguments":{"path":"todo.txt","content":"private"}}]}', "initial_wrong_kind"),
    ("followup-06", '{"kind":"QUERY","queries":[{"moduleId":"module_calendar","queryId":"calendar.todo.list",'
                    '"arguments":{"category":"工作","keyword":"报销"}}]}', "initial_wrong_arguments"),
])
def test_bad_initial_decision_cannot_be_hidden_by_right_followup(monkeypatch, capsys, case_id, first, expected):
    final = agenda(14) if case_id == "followup-03" else first
    replies = iter((response(first), response(final)))
    row, = exercise(monkeypatch, capsys, lambda req: next(replies), case_id, expected=1)
    assert row["result"] == expected and row["score_scope"] == "both_turns"
    assert row["calls"] == 1 and row["repairs"] == 0
    assert [turn["turn"] for turn in row["turns"]] == ["initial"]
    assert "private" not in json.dumps(row)


def test_multiturn_grading_identifies_unscored_setup_and_checks_known_queries(monkeypatch, capsys):
    def todo(keyword):
        return json.dumps({"kind": "QUERY", "queries": [{
            "moduleId": "module_calendar", "queryId": "calendar.todo.list",
            "arguments": {"category": "工作", "keyword": keyword},
        }]})

    replies = iter((
        response(todo("总结")), response(todo("报销")),
        response('{"kind":"QUESTION","question":{"prompt":"请选择目标。"}}'),
        response('{"kind":"QUERY","queries":[{"moduleId":"module_fs","queryId":"fs.list",'
                 '"arguments":{"path":"会议"}}]}'),
        response("最多十五条。"),
    ))
    rows = exercise(monkeypatch, capsys, lambda req: next(replies), "followup-06", "followup-09", "chat-02")
    assert [row["score_scope"] for row in rows] == ["both_turns", "followup_only", "single_turn"]
    assert [row["calls"] for row in rows] == [2, 2, 1]
    assert all(row["result"] == "pass" for row in rows)
