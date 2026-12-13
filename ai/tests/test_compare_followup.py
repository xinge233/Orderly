"""固定首轮对照的离线边界检查。所有请求仅交给内存传输。"""

import asyncio
import json

import httpx
import pytest

from evals import NOW, compare_followup as experiment, run_live
from evals.timing import EvaluationProvider


def run_mock(capsys, handle):
    result = asyncio.run(experiment._compare("test-only", lambda: httpx.MockTransport(handle), "mock"))
    captured = capsys.readouterr()
    assert not captured.err
    assert "test-only" not in captured.out and "private" not in captured.out
    return result, [json.loads(line) for line in captured.out.splitlines()]


def success(day=14):
    return httpx.Response(200, json={"choices": [{"message": {"content": experiment._agenda(day)}}]})


def test_only_card_metadata_differs_and_compact_matches_normal_followup(monkeypatch, capsys):
    reference = []

    def normal(req):
        reference.append(json.loads(req.content))
        return success(7 if len(reference) == 1 else 14)

    monkeypatch.setattr(run_live, "EvaluationProvider", lambda: EvaluationProvider(transport=httpx.MockTransport(normal)))
    assert asyncio.run(run_live.run([experiment.CASE], "test-only")) == 0
    capsys.readouterr()
    requests = []

    def handle(req):
        requests.append(json.loads(req.content))
        assert "cookie" not in req.headers
        reply = success()
        reply.headers["set-cookie"] = "private=1"
        return reply

    code, rows = run_mock(capsys, handle)
    assert code == 0 and len(requests) == len(rows) == 4
    assert [(r["pair"], r["position"], r["variant"]) for r in rows] == [
        (1, 1, "detailed"), (1, 2, "compact"), (2, 1, "compact"), (2, 2, "detailed"),
    ]
    full, compact, again, repeat = requests
    assert reference[1] == compact == again and full == repeat
    assert full["messages"][1:] == compact["messages"][1:]
    assert [m["role"] for m in full["messages"]] == ["system", "user", "assistant", "user"]
    assert full["messages"][2]["content"] == experiment._agenda(7)
    assert NOW.isoformat() in full["messages"][0]["content"]
    marker = "可用工具卡：\n"
    prefix, rest = full["messages"][0]["content"].split(marker)
    cards, end = json.JSONDecoder().raw_decode(rest)
    removed = set()
    for module in cards:
        for query in module["queries"]:
            for name in ("display", "outputSchema"):
                if name in query:
                    removed.add(name)
                    del query[name]
    assert removed == {"display", "outputSchema"}
    plain = json.dumps(cards, ensure_ascii=False, separators=(",", ":"))
    full["messages"][0]["content"] = prefix + marker + plain + rest[end:]
    assert full == compact
    assert compact["model"] == "deepseek-flash" and compact["temperature"] == 0.1 and compact["stream"] is False
    for row in rows:
        assert row["result"] == "pass" and row["turn"] == "followup"
        assert row["calls"] == row["completed"] == 1 and row["repairs"] == 0
        assert row["usage_by_attempt"] == [None]
        assert all(value is None for value in row["transport_ms"][0].values())
        assert row["response_complete_ms"] >= 0


def test_nonstreaming_stages_do_not_claim_first_byte_or_token(capsys, monkeypatch):
    async def handle(req):
        trace = req.extensions["trace"]
        with monkeypatch.context() as timing:
            ticks = iter([0, 0.150, 0.151, 0.951])
            timing.setattr("orderly_ai.model_diagnostics.monotonic", lambda: next(ticks))
            await trace("http11.receive_response_headers.started", {})
            await trace("http11.receive_response_headers.complete", {"return_value": (b"HTTP/1.1", 200, b"OK", [])})
            await trace("http11.receive_response_body.started", {})
            await trace("http11.receive_response_body.complete", {})
        return success()

    code, rows = run_mock(capsys, handle)
    assert code == 0
    for row in rows:
        phases, = row["transport_ms"]
        assert phases["response_headers"] == 150 and phases["response_body"] == 800
        assert row["first_byte_ms"] is row["first_content_ms"] is phases["ttft"] is None
        assert row["response_complete_ms"] == round(row["seconds"] * 1000, 3)


@pytest.mark.parametrize(("failure", "outcome"), [
    ("wrong-day", "wrong_arguments"), ("malformed", "invalid_response"),
    ("redirect", "provider_error"), ("rate-limited", "provider_error"), ("timeout", "provider_error"),
])
def test_abort_on_first_failure_no_redirect_retry_or_repair(capsys, failure, outcome):
    seen = []

    def handle(req):
        seen.append(1)
        if failure == "wrong-day":
            return success(7)
        if failure == "malformed":
            return httpx.Response(200, json={"choices": [{"message": {"content": "private-text"}}]})
        if failure == "redirect":
            return httpx.Response(307, headers={"location": "https://example.invalid/private"})
        if failure == "rate-limited":
            return httpx.Response(429, text="private")
        raise httpx.ReadTimeout("private timeout")

    code, rows = run_mock(capsys, handle)
    row, = rows
    assert code == 1 and seen == [1] and row["result"] == outcome
    assert row["calls"] == 1 and row["repairs"] == 0
    if outcome == "provider_error":
        assert row["response_complete_ms"] is None


def test_transport_cap_precedes_dispatch_across_clients():
    sent = []

    def deliver(req):
        sent.append(1)
        return success()

    async def check():
        slots = iter(range(experiment.MAX_REQUESTS))
        req = httpx.Request("POST", "https://api.deepseek.com/chat/completions")
        for _ in range(2):
            async with experiment._GuardedTransport(httpx.MockTransport(deliver), slots) as wire:
                for _ in range(2):
                    wire.armed = True
                    await wire.handle_async_request(req)
                    with pytest.raises(httpx.RequestError):
                        await wire.handle_async_request(req)
        async with experiment._GuardedTransport(httpx.MockTransport(deliver), slots) as extra:
            extra.armed = True
            with pytest.raises(httpx.RequestError):
                await extra.handle_async_request(req)

    asyncio.run(check())
    assert len(sent) == 4


def test_cli_defaults_offline_even_with_credentials_and_rejects_bad_limits(monkeypatch, capsys):
    def no_network(*args, **kwargs):
        pytest.fail("unexpected live transport")

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", no_network)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "unused-test-key")
    assert experiment.main([]) == 0
    captured = capsys.readouterr()
    assert "unused-test-key" not in captured.out
    rows = [json.loads(line) for line in captured.out.splitlines()]
    assert len(rows) == 4 and all(row["source"] == "mock" for row in rows)
    for args in (["--live-requests", "5"], ["--live", "4"], ["--live-requests", "0"]):
        with pytest.raises(SystemExit):
            experiment.main(args)
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    with pytest.raises(SystemExit):
        experiment.main(["--live-requests", "4"])
