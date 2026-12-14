"""固定 followup-03 的首轮历史，单独比较查询工具卡详略或时钟位置。默认仅在内存模拟。"""

import argparse
import asyncio
import json
import os
from datetime import timedelta

import httpx

from orderly_ai.decisions import parse_decision
from orderly_ai.errors import DecisionError, ProviderError
from orderly_ai.models import SettingsPutRequest
from orderly_ai.prompts import build_product_help, build_system_prompt, load_prompt_template
from orderly_ai.provider import chat_completions_endpoint
from orderly_ai.settings import DEEPSEEK_BASE_URL, SettingsStore
from . import CASES, NOW, load_modules, score
from .timing import EvaluationProvider


CASE = next(case for case in CASES if case.id == "followup-03")
ORDER = (("detailed", "compact"), ("compact", "detailed"))
CLOCK_ORDER = (("after", "before"), ("before", "after"), ("after", "before"))
MAX_REQUESTS = 4
SHARED_MAX_REQUESTS = 6


def _agenda(day):
    return json.dumps({"kind": "QUERY", "queries": [{
        "moduleId": "module_calendar", "queryId": "calendar.agenda",
        "arguments": {"from": f"2026-12-{day:02}T12:00:00+08:00", "to": f"2026-12-{day:02}T16:00:00+08:00"},
    }]}, separators=(",", ":"))


def _prompts():
    modules = load_modules(CASE)
    options = dict(modules=modules, now=NOW, ai_plan_enabled=True, allow_query=True, allow_delete_direct=False)
    compact = build_system_prompt(**options, prompt_template="{{TOOL_CARDS}}")
    cards = json.loads(compact)
    extra = {
        (module.module_id, query.query_id): query.model_dump(
            by_alias=True, exclude_none=True, include={"output_schema", "display"},
        )
        for module in modules for query in module.queries
    }
    for module in cards:
        for query in module["queries"]:
            query.update(extra[(module["moduleId"], query["queryId"])])
    detailed = json.dumps(cards, ensure_ascii=False, separators=(",", ":"))
    system = "\n\n".join((load_prompt_template("系统记忆.md"), build_system_prompt(**options), build_product_help(None)))
    if compact == detailed or system.count(compact) != 1:
        raise ValueError("无法隔离工具卡差异，停止对照")
    return {"compact": system, "detailed": system.replace(compact, detailed)}


def _clock_prompts():
    """每组使用同一合成时刻，组间推进三分钟。只移动完整段落，不回退其他规则。"""
    modules = load_modules(CASE)
    memory, help_text = load_prompt_template("系统记忆.md"), build_product_help(None)
    anchor = "\n\n允许的 kind："
    prompts = {}
    baseline = None
    for pair in range(len(CLOCK_ORDER)):
        now = NOW + timedelta(minutes=3 * pair, seconds=1)
        stamp = now.isoformat(timespec="seconds")
        options = dict(modules=modules, now=now, ai_plan_enabled=True, allow_query=True, allow_delete_direct=False)
        after = build_system_prompt(**options)
        cards = build_system_prompt(**options, prompt_template="{{TOOL_CARDS}}")
        clock = f"\n\n当前本地时间：{stamp}\n当前时区：{now.tzname()}"
        static = after.removesuffix(clock)
        if (not after.endswith(clock) or after.count("当前本地时间：") != 1 or static.count(anchor) != 1
                or not static.endswith("\n\n可用工具卡：\n" + cards)
                or (baseline is not None and static != baseline)):
            raise ValueError("无法隔离时钟位置差异，停止对照")
        baseline = static
        before = static.replace(anchor, clock + anchor)
        for name, prompt in (("before", before), ("after", after)):
            prompts[pair, name] = ("\n\n".join((memory, prompt, help_text)), stamp)
    return prompts


class _GuardedTransport(httpx.AsyncBaseTransport):
    """在实际交给 HTTP 传输前消耗一次配额；每个样本仅允许一次，失败也不返还。"""

    def __init__(self, inner, slots):
        self.inner = inner
        self.slots = slots
        self._first_stream = None
        self.connection = "unobserved"
        self.armed = False

    async def handle_async_request(self, request):
        if not self.armed or request.method != "POST" or request.url != chat_completions_endpoint(DEEPSEEK_BASE_URL):
            raise httpx.RequestError("非预期的评测请求")
        self.armed = False
        if next(self.slots, None) is None:
            raise httpx.RequestError("已达到总请求上限")
        first = self.connection == "unobserved"
        self.connection = "unknown"
        response = await self.inner.handle_async_request(request)
        # 只比较当前池内底层传输对象的身份；不记录对象、地址或标识符。
        stream = response.extensions.get("network_stream")
        if first:
            self._first_stream = stream
            if stream is not None:
                self.connection = "first"
        elif stream is not None and self._first_stream is not None:
            self.connection = "same" if stream is self._first_stream else "changed"
        return response

    async def aclose(self):
        await self.inner.aclose()


async def _compare(key, transport_factory, source, *, same_connection=False, clock_position=False):
    if clock_position and not same_connection:
        raise ValueError("时钟对照必须使用同连接模式")
    limit = SHARED_MAX_REQUESTS if same_connection else MAX_REQUESTS
    if clock_position:
        orders = CLOCK_ORDER
    else:
        orders = (("compact", "detailed"), *ORDER) if same_connection else ORDER
    pairs = [
        [(pair, pos, variant) for pos, variant in enumerate(order, start=1)]
        for pair, order in enumerate(orders, start=0 if same_connection else 1)
    ]
    if sum(map(len, pairs)) != limit:
        raise ValueError("对照组与请求上限不一致")
    config = SettingsStore().prepare(SettingsPutRequest(mode="DEEPSEEK", apiKey=key))
    # 先构造全部样本；最后一组若无法隔离差异，也不能先发前两组。
    if clock_position:
        prompts = _clock_prompts()
    else:
        cards = _prompts()
        prompts = {(pair, name): (cards[name], None) for group in pairs for pair, _, name in group}
    history = [
        {"role": "user", "content": CASE.previous},
        {"role": "assistant", "content": _agenda(7)},
        {"role": "user", "content": CASE.goal},
    ]
    slots = iter(range(limit))
    # 同连接模式把两个预置样本和两对正式样本放在一个池内，预置计入总上限。
    pools = [[sample for pair in pairs for sample in pair]] if same_connection else pairs
    for samples in pools:
        wire = _GuardedTransport(transport_factory(), slots)
        provider = EvaluationProvider(transport=wire)
        async with provider.connection_pool():
            for pair, position, variant in samples:
                system, stamp = prompts[pair, variant]
                provider.begin_case()
                wire.armed = True
                try:
                    # 每项只发一次追问；无首轮、探测、格式修复或计划外预热。
                    with provider.measure("followup"):
                        raw = await provider.complete(config, system, history)
                    reply = parse_decision(raw, ("PLAN", "ACTIONS", "QUESTION", "QUERY"))
                    result = score(CASE, reply)
                except ProviderError:
                    result = "provider_error"
                except DecisionError:
                    result = "invalid_response"
                turn, = provider.turns
                if same_connection and result is None:
                    usage, = turn["usage_by_attempt"]
                    phases, = turn["transport_ms"]
                    if wire.connection not in {"first", "same"}:
                        result = "connection_changed" if wire.connection == "changed" else "connection_unknown"
                    elif source == "live" and (
                        phases["response_body"] is None or not usage or None in usage.values()
                        or (clock_position and phases["response_headers"] is None)
                        # 已发非空消息且收到了可判分的决策；输入和非推理输出都不可能为空。
                        or usage["prompt_tokens"] == 0 or usage["completion_tokens"] <= usage["reasoning_tokens"]
                    ):
                        result = "incomplete_metrics"
                print(json.dumps({
                    "id": CASE.id, "source": source, "model": config.model, "stream": False,
                    "pair": pair, "position": position, "variant": variant, "result": result or "pass",
                    "phase": "prime" if pair == 0 else "measure", "connection": wire.connection,
                    **({"synthetic_time": stamp} if clock_position else {}),
                    "first_byte_ms": None, "first_content_ms": None,
                    "response_complete_ms": round(turn["seconds"] * 1000, 3) if turn["completed"] else None,
                    **turn,
                }), flush=True)
                if result is not None:
                    return 1
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--same-connection", action="store_true", help="同连接预置后反向配对，共六次")
    parser.add_argument("--clock-position", action="store_true", help="同连接模式中固定简卡，仅比较动态时钟位置")
    parser.add_argument("--live-requests", type=int, help="明确启用计费实验并锁定总上限")
    args = parser.parse_args(argv)
    if args.clock_position and not args.same_connection:
        parser.error("--clock-position 须与 --same-connection 一起使用")
    options = dict(same_connection=args.same_connection, clock_position=args.clock_position)
    limit = SHARED_MAX_REQUESTS if args.same_connection else MAX_REQUESTS
    if args.live_requests is None:
        def mock_transport():
            stream = object()

            def mock(request):
                return httpx.Response(200, json={"choices": [{"message": {"content": _agenda(14)}}]},
                                      extensions={"network_stream": stream})

            return httpx.MockTransport(mock)

        return asyncio.run(_compare("offline-placeholder", mock_transport, "mock", **options))
    if args.live_requests != limit:
        parser.error(f"所选对照须明确指定 --live-requests {limit}")
    key = os.environ.pop("DEEPSEEK_API_KEY", "").strip()
    if not key:
        parser.error("缺少临时模型凭据")
    return asyncio.run(_compare(key, lambda: httpx.AsyncHTTPTransport(retries=0, trust_env=False),
                                "live", **options))


if __name__ == "__main__":
    raise SystemExit(main())
