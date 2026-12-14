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


@pytest.mark.parametrize("limit", [experiment.MAX_REQUESTS, experiment.SHARED_MAX_REQUESTS])
def test_transport_cap_precedes_dispatch_across_clients(limit):
    sent = []

    def deliver(req):
        sent.append(1)
        return success()

    async def check():
        slots = iter(range(limit))
        req = httpx.Request("POST", "https://api.deepseek.com/chat/completions")
        for _ in range(limit // 2):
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
    assert len(sent) == limit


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


def test_same_connection_balances_order_after_two_counted_primes(monkeypatch, capsys):
    requests = []
    stream = object()
    created = []

    async def handle(req):
        assert req.method == "POST" and str(req.url) == "https://api.deepseek.com/chat/completions"
        assert "cookie" not in req.headers
        requests.append(json.loads(req.content))
        trace = req.extensions["trace"]
        await trace("http11.receive_response_body.started", {})
        await trace("http11.receive_response_body.complete", {})
        return httpx.Response(200, extensions={"network_stream": stream}, headers={"set-cookie": "private=1"},
                              json={"choices": [{"message": {"content": experiment._agenda(14)}}], "usage": {
                                  "prompt_tokens": 200, "prompt_cache_hit_tokens": 150, "prompt_cache_miss_tokens": 50,
                                  "completion_tokens": 99, "completion_tokens_details": {"reasoning_tokens": 31},
                              }})

    def wire(**options):
        created.append(options)
        return httpx.MockTransport(handle)

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", wire)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-only")
    assert experiment.main(["--same-connection", "--live-requests", "6"]) == 0
    captured = capsys.readouterr()
    assert not captured.err and "test-only" not in captured.out and "private" not in captured.out
    rows = [json.loads(line) for line in captured.out.splitlines()]
    assert created == [{"retries": 0, "trust_env": False}]
    assert len(requests) == len(rows) == 6
    compact, detailed = requests[:2]
    assert compact != detailed and compact["messages"][1:] == detailed["messages"][1:]
    assert requests[2:] == [detailed, compact, compact, detailed]
    assert [r["phase"] for r in rows] == ["prime", "prime"] + ["measure"] * 4
    assert [r["connection"] for r in rows] == ["first"] + ["same"] * 5
    assert [(r["pair"], r["position"], r["variant"]) for r in rows] == [
        (0, 1, "compact"), (0, 2, "detailed"), (1, 1, "detailed"), (1, 2, "compact"),
        (2, 1, "compact"), (2, 2, "detailed"),
    ]
    assert all(r["result"] == "pass" and r["calls"] == 1 and not r["repairs"] for r in rows)
    assert all(r["usage_by_attempt"][0]["reasoning_tokens"] == 31 for r in rows)


@pytest.mark.parametrize(("failure", "expected", "calls"), [
    ("missing", "connection_unknown", 1), ("lost", "connection_unknown", 2),
    ("changed", "connection_changed", 2), ("no_metrics", "incomplete_metrics", 1),
    ("wrong_day", "wrong_arguments", 3), ("timeout", "provider_error", 3),
])
@pytest.mark.parametrize("clock_position", [False, True])
def test_same_connection_stops_on_missing_evidence_or_failure(capsys, failure, expected, calls, clock_position):
    seen, stream = [], object()

    def handle(req):
        seen.append(1)
        if failure == "timeout" and len(seen) == 3:
            raise httpx.ReadTimeout("private")
        reply = success(7 if failure == "wrong_day" and len(seen) == 3 else 14)
        if failure != "missing" and not (failure == "lost" and len(seen) == 2):
            reply.extensions["network_stream"] = object() if failure == "changed" else stream
        return reply

    source = "live" if failure == "no_metrics" else "mock"
    assert asyncio.run(experiment._compare("test-only", lambda: httpx.MockTransport(handle), source,
                                           same_connection=True, clock_position=clock_position)) == 1
    captured = capsys.readouterr()
    assert not captured.err and "test-only" not in captured.out and "private" not in captured.out
    rows = [json.loads(line) for line in captured.out.splitlines()]
    assert len(seen) == len(rows) == calls and rows[-1]["result"] == expected
    assert all(r["calls"] == 1 and not r["repairs"] for r in rows)


def test_same_connection_does_not_implicitly_enable_live_or_increase_budget(monkeypatch, capsys):
    def no_network(*args, **kwargs):
        pytest.fail("unexpected live transport")

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", no_network)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-only")
    assert experiment.main(["--same-connection"]) == 0
    rows = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert len(rows) == 6 and all(r["source"] == "mock" for r in rows)
    for args in (["--live-requests", "6"], ["--same-connection", "--live-requests", "4"],
                 ["--same-connection", "--live-requests", "7"]):
        with pytest.raises(SystemExit):
            experiment.main(args)
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    with pytest.raises(SystemExit):
        experiment.main(["--same-connection", "--live-requests", "6"])


@pytest.mark.parametrize(("failure", "expected"), [
    ("length", "provider_error"), ("content_filter", "provider_error"), ("error", "provider_error"),
    ("bad_separator", "wrong_arguments"), ("bad_date", "wrong_arguments"), ("bad_offset", "wrong_arguments"),
    ("zero_usage", "incomplete_metrics"), ("zero_prompt", "incomplete_metrics"),
    ("zero_completion", "incomplete_metrics"), ("only_reasoning", "incomplete_metrics"),
])
@pytest.mark.parametrize("clock_position", [False, True])
def test_same_connection_aborts_on_invalid_third_sample(capsys, failure, expected, clock_position):
    stream = object()
    seen = []

    async def handle(req):
        seen.append(1)
        trace = req.extensions["trace"]
        await trace("http11.receive_response_headers.started", {})
        await trace("http11.receive_response_headers.complete", {"return_value": (b"HTTP/1.1", 200, b"OK", [])})
        await trace("http11.receive_response_body.started", {})
        await trace("http11.receive_response_body.complete", {})
        choice = {"message": {"content": experiment._agenda(14)}, "finish_reason": "stop"}
        usage = {"prompt_tokens": 100, "prompt_cache_hit_tokens": 0, "prompt_cache_miss_tokens": 100,
                 "completion_tokens": 9, "completion_tokens_details": {"reasoning_tokens": 0}}
        root = {"choices": [choice], "usage": usage}
        if len(seen) == 3:
            if failure in ("length", "content_filter"):
                choice["finish_reason"] = failure
            elif failure == "error":
                root["error"] = {"message": "private failure"}
            elif failure.startswith("bad_"):
                old, new = {"bad_separator": ("T12", "!12"), "bad_date": ("2026-12-14", "20261214"),
                            "bad_offset": ("+08:00", "+07:60")}[failure]
                choice["message"]["content"] = experiment._agenda(14).replace(old, new)
            elif failure == "only_reasoning":
                usage["completion_tokens_details"]["reasoning_tokens"] = 9
            else:
                if failure in ("zero_usage", "zero_prompt"):
                    usage.update(prompt_tokens=0, prompt_cache_miss_tokens=0)
                if failure in ("zero_usage", "zero_completion"):
                    usage.update(completion_tokens=0)
        return httpx.Response(200, extensions={"network_stream": stream}, json=root)

    result = asyncio.run(experiment._compare("test-only", lambda: httpx.MockTransport(handle), "live",
                                             same_connection=True, clock_position=clock_position))
    captured = capsys.readouterr()
    assert not captured.err and "test-only" not in captured.out and "private" not in captured.out
    rows = [json.loads(line) for line in captured.out.splitlines()]
    assert result == 1 and len(rows) == len(seen) == 3
    assert [row["result"] for row in rows] == ["pass", "pass", expected]
    assert rows[-1]["phase"] == "measure" and rows[-1]["connection"] == "same"
    assert all(row["calls"] == 1 and row["repairs"] == 0 for row in rows)


def test_clock_is_only_moved_and_current_variant_matches_three_normal_followups(monkeypatch, capsys):
    reference = []
    requests = []
    stream = object()
    created = []

    def normal(req):
        reference.append(json.loads(req.content))
        return success(7 if len(reference) % 2 else 14)

    async def handle(req):
        assert req.method == "POST" and str(req.url) == "https://api.deepseek.com/chat/completions"
        assert "cookie" not in req.headers
        requests.append(json.loads(req.content))
        trace = req.extensions["trace"]
        await trace("http11.receive_response_headers.started", {})
        await trace("http11.receive_response_headers.complete", {"return_value": (b"HTTP/1.1", 200, b"OK", [])})
        await trace("http11.receive_response_body.started", {})
        await trace("http11.receive_response_body.complete", {})
        return httpx.Response(200, extensions={"network_stream": stream}, headers={"set-cookie": "private=1"},
                              json={"choices": [{"message": {"content": experiment._agenda(14)},
                                                  "finish_reason": "stop"}], "usage": {
                                  "prompt_tokens": 200, "prompt_cache_hit_tokens": 150, "prompt_cache_miss_tokens": 50,
                                  "completion_tokens": 99, "completion_tokens_details": {"reasoning_tokens": 31},
                              }})

    def wire(**options):
        created.append(options)
        return httpx.MockTransport(handle)

    monkeypatch.setattr(run_live, "EvaluationProvider", lambda: EvaluationProvider(transport=httpx.MockTransport(normal)))
    monkeypatch.setattr(httpx, "AsyncHTTPTransport", wire)
    for minute in (0, 3, 6):
        monkeypatch.setattr(run_live, "NOW", NOW.replace(minute=minute, second=1))
        assert asyncio.run(run_live.run([experiment.CASE], "test-only")) == 0
    capsys.readouterr()
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-only")
    assert experiment.main(["--same-connection", "--clock-position", "--live-requests", "6"]) == 0
    captured = capsys.readouterr()
    assert not captured.err and "test-only" not in captured.out and "private" not in captured.out
    rows = [json.loads(line) for line in captured.out.splitlines()]
    assert created == [{"retries": 0, "trust_env": False}]
    assert len(requests) == len(rows) == len(reference) == 6
    assert [r["variant"] for r in rows] == ["after", "before", "before", "after", "after", "before"]
    assert [r["connection"] for r in rows] == ["first"] + ["same"] * 5
    assert [r["phase"] for r in rows] == ["prime", "prime"] + ["measure"] * 4
    stripped = []
    for i, (row, req) in enumerate(zip(rows, requests, strict=True)):
        pair, position = divmod(i, 2)
        stamp = NOW.replace(minute=3 * pair, second=1).isoformat()
        assert (row["pair"], row["position"], row["synthetic_time"]) == (pair, position + 1, stamp)
        assert row["result"] == "pass" and row["calls"] == row["completed"] == 1 and not row["repairs"]
        assert row["usage_by_attempt"][0]["reasoning_tokens"] == 31
        assert req["model"] == "deepseek-flash" and req["temperature"] == 0.1 and req["stream"] is False
        system = req["messages"][0]["content"]
        block = f"\n\n当前本地时间：{stamp}\n当前时区：UTC+08:00"
        assert system.count(block) == system.count("当前本地时间：") == 1
        if row["variant"] == "after":
            assert req == reference[2 * pair + 1]
            assert system.index("可用工具卡：") < system.index(block)
        else:
            assert system.index(block) < system.index("允许的 kind：") < system.index("可用工具卡：")
        req["messages"][0]["content"] = system.replace(block, "")
        stripped.append(req)
    assert all(req == stripped[0] for req in stripped)


def test_clock_position_requires_fixed_shared_budget_and_is_offline_by_default(monkeypatch, capsys):
    def no_network(*args, **kwargs):
        pytest.fail("unexpected live transport")

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", no_network)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "unused-test-key")
    flags = ["--same-connection", "--clock-position"]
    assert experiment.main(flags) == 0
    rows = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert len(rows) == 6 and all(r["source"] == "mock" for r in rows)
    for args in (["--clock-position"], ["--clock-position", "--live-requests", "4"],
                 [*flags, "--live-requests", "4"], [*flags, "--live-requests", "7"]):
        with pytest.raises(SystemExit):
            experiment.main(args)
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    with pytest.raises(SystemExit):
        experiment.main([*flags, "--live-requests", "6"])


def test_clock_preflight_rejects_template_drift_before_opening_transport(monkeypatch):
    original = experiment.build_system_prompt

    def drift(**kwargs):
        text = original(**kwargs)
        return text + "unexpected" if kwargs["now"].minute == 6 else text

    monkeypatch.setattr(experiment, "build_system_prompt", drift)
    with pytest.raises(ValueError, match="时钟"):
        asyncio.run(experiment._compare("test-only", lambda: pytest.fail("unexpected transport"),
                                        "live", same_connection=True, clock_position=True))


def test_clock_requires_observed_headers_not_just_valid_usage_and_body(capsys):
    sent = []

    async def handle(req):
        sent.append(1)
        trace = req.extensions["trace"]
        await trace("http11.receive_response_body.started", {})
        await trace("http11.receive_response_body.complete", {})
        return httpx.Response(200, extensions={"network_stream": object()}, json={
            "choices": [{"message": {"content": experiment._agenda(14)}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 100, "prompt_cache_hit_tokens": 64, "prompt_cache_miss_tokens": 36,
                      "completion_tokens": 78, "completion_tokens_details": {"reasoning_tokens": 9}},
        })

    result = asyncio.run(experiment._compare("test-only", lambda: httpx.MockTransport(handle), "live",
                                             same_connection=True, clock_position=True))
    row = json.loads(capsys.readouterr().out)
    assert result == 1 and len(sent) == 1 and row["result"] == "incomplete_metrics"
    assert row["transport_ms"][0]["response_headers"] is None
    assert row["transport_ms"][0]["response_body"] is not None


def test_transport_rejects_other_destinations_and_never_refunds_failed_dispatches():
    sent = []
    url = "https://api.deepseek.com/chat/completions"

    def fail(req):
        sent.append(1)
        raise httpx.ReadTimeout("offline")

    async def check():
        async with experiment._GuardedTransport(httpx.MockTransport(fail), iter(range(1))) as wire:
            for method, endpoint in (("GET", url), ("POST", url + "?redirect=1"),
                                     ("POST", "https://example.invalid/chat/completions")):
                wire.armed = True
                with pytest.raises(httpx.RequestError, match="非预期"):
                    await wire.handle_async_request(httpx.Request(method, endpoint))
            assert not sent
            wire.armed = True
            with pytest.raises(httpx.ReadTimeout):
                await wire.handle_async_request(httpx.Request("POST", url))
            wire.armed = True
            with pytest.raises(httpx.RequestError, match="上限"):
                await wire.handle_async_request(httpx.Request("POST", url))

    asyncio.run(check())
    assert len(sent) == 1
