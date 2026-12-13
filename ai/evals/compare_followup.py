"""固定 followup-03 的首轮历史，只比较查询工具卡详略。默认仅在内存模拟。"""

import argparse
import asyncio
import json
import os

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
MAX_REQUESTS = 4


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


class _GuardedTransport(httpx.AsyncBaseTransport):
    """在实际交给 HTTP 传输前消耗一次配额；每个样本仅允许一次，失败也不返还。"""

    def __init__(self, inner, slots):
        self.inner = inner
        self.slots = slots
        self.armed = False

    async def handle_async_request(self, request):
        if not self.armed or request.method != "POST" or request.url != chat_completions_endpoint(DEEPSEEK_BASE_URL):
            raise httpx.RequestError("非预期的评测请求")
        self.armed = False
        if next(self.slots, None) is None:
            raise httpx.RequestError("已达到总请求上限")
        return await self.inner.handle_async_request(request)

    async def aclose(self):
        await self.inner.aclose()


async def _compare(key, transport_factory, source):
    if sum(map(len, ORDER)) != MAX_REQUESTS:
        raise ValueError("对照组与请求上限不一致")
    config = SettingsStore().prepare(SettingsPutRequest(mode="DEEPSEEK", apiKey=key))
    prompts = _prompts()
    history = [
        {"role": "user", "content": CASE.previous},
        {"role": "assistant", "content": _agenda(7)},
        {"role": "user", "content": CASE.goal},
    ]
    slots = iter(range(MAX_REQUESTS))
    for pair, order in enumerate(ORDER, start=1):
        wire = _GuardedTransport(transport_factory(), slots)
        provider = EvaluationProvider(transport=wire)
        async with provider.connection_pool():
            for position, variant in enumerate(order, start=1):
                provider.begin_case()
                wire.armed = True
                try:
                    # 不经正式服务的自动格式修复，也不发首轮、预热或连通性测试请求。
                    with provider.measure("followup"):
                        raw = await provider.complete(config, prompts[variant], history)
                    reply = parse_decision(raw, ("PLAN", "ACTIONS", "QUESTION", "QUERY"))
                    result = score(CASE, reply)
                except ProviderError:
                    result = "provider_error"
                except DecisionError:
                    result = "invalid_response"
                turn, = provider.turns
                print(json.dumps({
                    "id": CASE.id, "source": source, "model": config.model, "stream": False,
                    "pair": pair, "position": position, "variant": variant, "result": result or "pass",
                    "first_byte_ms": None, "first_content_ms": None,
                    "response_complete_ms": round(turn["seconds"] * 1000, 3) if turn["completed"] else None,
                    **turn,
                }), flush=True)
                if result is not None:
                    return 1
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live-requests", type=int, choices=[MAX_REQUESTS], help="明确启用计费实验并锁定总上限")
    args = parser.parse_args(argv)
    if args.live_requests is None:
        def mock(request):
            return httpx.Response(200, json={"choices": [{"message": {"content": _agenda(14)}}]})

        return asyncio.run(_compare("offline-placeholder", lambda: httpx.MockTransport(mock), "mock"))
    key = os.environ.pop("DEEPSEEK_API_KEY", "").strip()
    if not key:
        parser.error("缺少临时模型凭据")
    return asyncio.run(_compare(key, lambda: httpx.AsyncHTTPTransport(retries=0), "live"))


if __name__ == "__main__":
    raise SystemExit(main())
