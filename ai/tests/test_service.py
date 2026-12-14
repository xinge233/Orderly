from __future__ import annotations

import asyncio
import gc
from datetime import datetime, timedelta, timezone

import pytest

from conftest import FakeProvider, turn_body
from orderly_ai.errors import ProviderError, ServiceError
from orderly_ai.models import QueryResultsRequest, SettingsPutRequest, TurnRequest
from orderly_ai.service import AIService
from orderly_ai.settings import SettingsStore


QUESTION = (
    '{"kind":"QUESTION","message":"请选择",'
    '"question":{"prompt":"选择哪个目录？","options":["A","B"]}}'
)


class ManualClock:
    def __init__(self) -> None:
        self.value = 1000.0

    def __call__(self) -> float:
        return self.value

    def advance(self, seconds: float) -> None:
        self.value += seconds


def turn_request(
    *,
    request_id: str = "request-1",
    goal: str = "整理目录",
    conversation_id: str | None = "conversation-1",
) -> TurnRequest:
    return TurnRequest.model_validate(
        {
            "goal": goal,
            "conversationId": conversation_id,
            "clientRequestId": request_id,
            "aiPlanEnabled": True,
            "modules": [],
        }
    )


def test_replay_returns_first_decision_then_expires_by_ttl():
    async def scenario() -> None:
        clock = ManualClock()
        provider = FakeProvider(
            responses=__import__("collections").deque([QUESTION, QUESTION])
        )
        settings = SettingsStore()
        settings.configure(
            SettingsPutRequest(
                mode="DEEPSEEK",
                apiKey="secret",
            )
        )
        service = AIService(
            provider=provider,
            settings=settings,
            ttl_seconds=600,
            monotonic=clock,
            local_now=lambda: datetime(2026, 11, 18, tzinfo=timezone.utc),
        )

        first = await service.turn(turn_request())
        replay = await service.turn(turn_request())
        assert first == replay
        assert len(provider.calls) == 1

        clock.advance(601)
        after_expiry = await service.turn(turn_request())
        assert after_expiry.kind == "QUESTION"
        assert len(provider.calls) == 2

    asyncio.run(scenario())


def test_same_request_id_with_different_goal_conflicts_without_new_model_call():
    async def scenario() -> None:
        clock = ManualClock()
        provider = FakeProvider(
            responses=__import__("collections").deque([QUESTION])
        )
        settings = SettingsStore()
        settings.configure(
            SettingsPutRequest(mode="DEEPSEEK", apiKey="secret")
        )
        service = AIService(
            provider=provider,
            settings=settings,
            monotonic=clock,
        )
        await service.turn(turn_request(goal="第一个目标"))

        try:
            await service.turn(
                turn_request(request_id="request-1", goal="不同目标")
            )
        except Exception as exc:
            assert getattr(exc, "code", "") == "AI_CLIENT_REQUEST_ID_CONFLICT"
        else:
            raise AssertionError("冲突异常预期")
        assert len(provider.calls) == 1

    asyncio.run(scenario())


def test_settings_version_invalidates_replay_and_conversation():
    async def scenario() -> None:
        clock = ManualClock()
        provider = FakeProvider(
            responses=__import__("collections").deque([QUESTION, QUESTION])
        )
        settings = SettingsStore()
        settings.configure(
            SettingsPutRequest(mode="DEEPSEEK", apiKey="secret")
        )
        service = AIService(
            provider=provider,
            settings=settings,
            monotonic=clock,
        )
        await service.turn(turn_request())
        settings.configure(
            SettingsPutRequest(mode="DEEPSEEK", allowDeleteDirect=True)
        )

        await service.turn(turn_request())

        assert len(provider.calls) == 2
        assert provider.calls[1].config.version == provider.calls[0].config.version + 1
        assert len(provider.calls[1].messages) == 1

    asyncio.run(scenario())


def test_missing_conversation_id_is_generated_and_replayed_stably():
    async def scenario() -> None:
        clock = ManualClock()
        provider = FakeProvider(
            responses=__import__("collections").deque([QUESTION, QUESTION])
        )
        settings = SettingsStore()
        settings.configure(
            SettingsPutRequest(mode="DEEPSEEK", apiKey="secret")
        )
        service = AIService(
            provider=provider,
            settings=settings,
            monotonic=clock,
        )

        first = await service.turn(turn_request(conversation_id=None))
        replay = await service.turn(turn_request(conversation_id=None))

        assert first.conversation_id
        assert replay.conversation_id == first.conversation_id
        assert len(provider.calls) == 1

    asyncio.run(scenario())


def test_advancing_clock_preserves_tool_prefix_across_turns_and_query_continuations(provider):
    """跨年时使用各次调用的真实时钟，不用冻结时间换取稳定的工具前缀。"""
    start = datetime(2026, 12, 31, 23, 59, 58, tzinfo=timezone(timedelta(hours=8)))
    instants = [start + timedelta(seconds=i) for i in range(4)]
    clock = iter(instants)
    service = AIService(provider=provider, local_now=lambda: next(clock))
    service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey="offline-only"))
    query = '{"kind":"QUERY","queries":[{"moduleId":"module_fs","queryId":"fs.summary","arguments":{}}]}'
    view = ('{"kind":"VIEW","view":{"sourceQuery":1,"layout":"keyValue","title":"文件摘要",'
            '"fields":[{"key":"files","label":"文件数","format":"number"}]}}')
    provider.responses.extend((query, view, query, view))

    async def scenario():
        for index, goal in enumerate(("查看文件摘要", "再查一次")):
            body = turn_body(goal=goal, request_id=f"turn-{index}")
            body["productContext"] = {"chatEnabled": False, "aiPlanEnabled": True, "complete": True, "modules": []}
            first = await service.turn(TurnRequest.model_validate(body))
            assert first.kind == "QUERY"
            result = {"moduleId": "module_fs", "queryId": "fs.summary", "status": "OK", "payload": {"files": index}}
            continuation = await service.query_results(QueryResultsRequest.model_validate({
                **body, "queryResults": [result],
            }))
            assert continuation.kind == "VIEW" and continuation.conversation_id == first.conversation_id

    asyncio.run(scenario())
    assert len(provider.calls) == 4
    assert [len(call.messages) for call in provider.calls] == [1, 3, 5, 7]
    assert '"files":0' in provider.calls[2].messages[2]["content"]
    assert provider.calls[2].messages[-1] == {"role": "user", "content": "再查一次"}
    assert '"files":1' in provider.calls[3].messages[-1]["content"]
    for index, call in enumerate(provider.calls):
        stamp = instants[index].isoformat()
        assert call.system_prompt.count(stamp) == 1
        assert call.system_prompt.count("当前时区：UTC+08:00") == 1
        assert '"complete":true' in call.system_prompt
        if index < 2:
            continue
        previous = provider.calls[index - 2].system_prompt
        assert previous.replace(instants[index - 2].isoformat(), stamp) == call.system_prompt
        prefix = call.system_prompt.partition("当前本地时间：")[0]
        assert '"queryId":"fs.summary"' in prefix
        assert ("以文件数摘要展示文件概况" in prefix) == (index == 3)
        assert ("当前不得返回 QUERY" in prefix) == (index == 3)


def test_request_locks_do_not_retain_expired_or_failed_ids(provider):
    async def scenario():
        clock = ManualClock()
        service = AIService(provider=provider, monotonic=clock, ttl_seconds=1)
        service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey="offline-only"))
        for i in range(20):
            request = turn_request(request_id=str(i))
            if i % 2:
                provider.responses.append(ProviderError("offline"))
                with pytest.raises(ServiceError, match="模型服务暂时不可用"):
                    await service.turn(request)
            else:
                provider.responses.append(QUESTION)
                first = await service.turn(request)
                assert await service.turn(request) == first
            clock.advance(2)
        gc.collect()
        assert len(provider.calls) == 20
        assert not service._replays and not service._conversations
        assert not service._locks

    asyncio.run(scenario())


def test_waiting_and_cancelled_duplicates_keep_one_active_request_lock():
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()

        class Blocked(FakeProvider):
            async def complete(self, *args, **kwargs):
                entered.set()
                await release.wait()
                return await super().complete(*args, **kwargs)

        provider = Blocked()
        provider.responses.append(QUESTION)
        service = AIService(provider=provider)
        service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey="offline-only"))
        owner = asyncio.create_task(service.turn(turn_request()))
        await asyncio.wait_for(entered.wait(), timeout=2)
        cancelled = asyncio.create_task(service.turn(turn_request()))
        duplicate = asyncio.create_task(service.turn(turn_request()))
        await asyncio.sleep(0)
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancelled
        gc.collect()
        assert len(service._locks) == 1 and not duplicate.done()
        release.set()
        assert await owner == await duplicate
        assert await service.turn(turn_request()) == owner.result()
        assert len(provider.calls) == 1

    asyncio.run(scenario())


class PausedProvider(FakeProvider):
    """记录指定的模拟调用后暂停返回，由测试精确控制两个请求的先后。"""

    def __init__(self, *responses, pause_at=1):
        super().__init__()
        self.responses.extend(responses)
        self.pause_at = pause_at
        self.entered, self.release = asyncio.Event(), asyncio.Event()

    async def complete(self, *args, **kwargs):
        try:
            return await super().complete(*args, **kwargs)
        finally:
            if len(self.calls) == self.pause_at:
                self.entered.set()
                await self.release.wait()


def configured_service(provider):
    service = AIService(provider=provider)
    service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey="offline-only"))
    return service


@pytest.mark.parametrize("first_output", [QUESTION, "invalid json"], ids=["valid", "needs-repair"])
def test_stale_owner_and_waiter_cannot_prune_new_version_or_send_a_repair(first_output):
    async def scenario():
        provider = PausedProvider(first_output, *[QUESTION] * 5)
        service = configured_service(provider)
        owner = asyncio.create_task(service.turn(turn_request(goal="A")))
        await provider.entered.wait()
        duplicate = asyncio.create_task(service.turn(turn_request(goal="A")))
        await asyncio.sleep(0)
        assert not duplicate.done()
        service.put_settings(SettingsPutRequest(mode="DEEPSEEK", allowDeleteDirect=True))
        # 同一会话和请求 ID 在新代次不能等待旧锁，也不能被旧请求清掉。
        current = turn_request(goal="B")
        first = await service.turn(current)
        provider.release.set()
        for task in (owner, duplicate):
            with pytest.raises(ServiceError) as error:
                await task
            assert (error.value.status_code, error.value.code) == (409, "AI_SETTINGS_CHANGED")
        assert await service.turn(current) == first
        assert [call.messages[-1]["content"] for call in provider.calls] == ["A", "B"]
        await service.turn(turn_request(goal="C", request_id="next"))
        assert [msg["content"] for msg in provider.calls[-1].messages] == ["B", QUESTION, "C"]

    asyncio.run(asyncio.wait_for(scenario(), timeout=4))


@pytest.mark.parametrize(
    "repair_output", [QUESTION, "still invalid", ProviderError("offline")],
    ids=["valid", "invalid", "provider-failure"],
)
def test_settings_cleared_during_repair_discards_response(repair_output):
    async def scenario():
        provider = PausedProvider("invalid", repair_output, pause_at=2)
        service = configured_service(provider)
        owner = asyncio.create_task(service.turn(turn_request()))
        await provider.entered.wait()
        service.delete_settings()
        provider.release.set()
        with pytest.raises(ServiceError) as error:
            await owner
        assert error.value.code == "AI_SETTINGS_CHANGED"
        assert len(provider.calls) == 2
        assert not service._conversations and not service._replays

    asyncio.run(asyncio.wait_for(scenario(), timeout=4))


@pytest.mark.parametrize("continuation", [False, True])
def test_same_conversation_serializes_turns_and_query_results_without_losing_history(continuation):
    async def scenario():
        query = '{"kind":"QUERY","queries":[{"moduleId":"module_fs","queryId":"fs.summary","arguments":{}}]}'
        responses = ([query] if continuation else []) + [QUESTION] * 3
        provider = PausedProvider(*responses, pause_at=2 if continuation else 1)
        service = configured_service(provider)
        if continuation:
            body = turn_body(goal="A")
            assert (await service.turn(TurnRequest.model_validate(body))).kind == "QUERY"
            result = {"moduleId": "module_fs", "queryId": "fs.summary", "status": "OK", "payload": {"files": 2}}
            first = service.query_results(QueryResultsRequest.model_validate({
                **body, "clientRequestId": "A-results", "queryResults": [result],
            }))
        else:
            first = service.turn(turn_request(goal="A"))
        owner = asyncio.create_task(first)
        await provider.entered.wait()
        second = turn_request(goal="B", request_id="second")
        queued = asyncio.create_task(service.turn(second))
        await asyncio.sleep(0)
        provider.release.set()
        await asyncio.gather(owner, queued)
        assert await service.turn(second) == queued.result()
        await service.turn(turn_request(goal="C", request_id="third"))
        assert len(provider.calls) == 3 + int(continuation)
        a, b, c = provider.calls[-3:]
        assert a.messages[0]["content"] == "A"
        if continuation:
            assert '"files":2' in a.messages[-1]["content"]
        reply = {"role": "assistant", "content": QUESTION}
        assert b.messages == [*a.messages, reply, {"role": "user", "content": "B"}]
        assert c.messages == [*b.messages, reply, {"role": "user", "content": "C"}]
        assert not service._locks

    asyncio.run(asyncio.wait_for(scenario(), timeout=4))


@pytest.mark.parametrize("conversation_id", ["session", None])
def test_cancelled_owner_releases_duplicates_without_blocking_another_session(conversation_id):
    async def scenario():
        provider = PausedProvider(QUESTION, QUESTION, QUESTION)
        service = configured_service(provider)
        request = turn_request(goal="A", conversation_id=conversation_id)
        owner = asyncio.create_task(service.turn(request))
        await provider.entered.wait()
        duplicate = asyncio.create_task(service.turn(request))
        await asyncio.sleep(0)
        assert not duplicate.done()
        other = await service.turn(turn_request(
            goal="B", conversation_id="other" if conversation_id else None, request_id="other",
        ))
        owner.cancel()
        with pytest.raises(asyncio.CancelledError):
            await owner
        retried = await duplicate
        assert retried.conversation_id != other.conversation_id
        assert await service.turn(request) == retried
        assert [[m["content"] for m in call.messages] for call in provider.calls] == [["A"], ["B"], ["A"]]
        assert len(service._conversations) == len(service._replays) == 2

    asyncio.run(asyncio.wait_for(scenario(), timeout=4))


def test_completed_replay_does_not_wait_for_a_later_turn_in_the_same_conversation():
    async def scenario():
        provider = PausedProvider(QUESTION, QUESTION, pause_at=2)
        service = configured_service(provider)
        first = await service.turn(turn_request())
        owner = asyncio.create_task(service.turn(turn_request(request_id="next")))
        await provider.entered.wait()
        assert await service.turn(turn_request()) == first
        provider.release.set()
        await owner
        assert len(provider.calls) == 2 and not service._locks

    asyncio.run(asyncio.wait_for(scenario(), timeout=4))


@pytest.mark.parametrize("change", ["replace", "clear"])
def test_only_global_settings_generation_changes_purge_cached_turns(provider, change):
    async def scenario():
        service = configured_service(provider)
        provider.responses.append(QUESTION)
        first = await service.turn(turn_request())
        service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey="offline-module"), "module")
        service.put_settings(SettingsPutRequest(codegenMaxOutputTokens=1024))
        assert await service.turn(turn_request()) == first
        assert len(service._conversations) == len(service._replays) == len(provider.calls) == 1
        if change == "clear":
            service.delete_settings()
        else:
            service.put_settings(SettingsPutRequest(allowDeleteDirect=True))
        assert not service._conversations and not service._replays

    asyncio.run(scenario())


def test_waiting_duplicate_cannot_replay_a_plan_after_capabilities_changed():
    async def scenario():
        provider = PausedProvider(
            '{"kind":"PLAN","actions":[{"moduleId":"module_fs","actionId":"fs.mkdir","arguments":{"path":"A"}}]}'
        )
        service = configured_service(provider)
        request = TurnRequest.model_validate(turn_body())
        owner = asyncio.create_task(service.turn(request))
        await provider.entered.wait()
        changed = asyncio.create_task(service.turn(TurnRequest.model_validate(turn_body(ai_plan_enabled=False))))
        await asyncio.sleep(0)
        assert not changed.done()
        provider.release.set()
        assert (await owner).kind == "PLAN"
        with pytest.raises(ServiceError) as error:
            await changed
        assert error.value.code == "AI_CLIENT_REQUEST_ID_CONFLICT"
        assert await service.turn(request) == owner.result()
        assert len(provider.calls) == 1

    asyncio.run(asyncio.wait_for(scenario(), timeout=4))
