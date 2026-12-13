"""显式选择合成场景，调用官方模型，仅输出判分与数值。不执行任何提议。"""

import argparse
import asyncio
from contextlib import nullcontext
from dataclasses import asdict
import json
import os
from time import monotonic

from orderly_ai.errors import ServiceError
from orderly_ai.models import ChatRequest, SettingsPutRequest, TurnRequest
from orderly_ai.service import AIService
from . import CASES, NOW, load_modules, score
from .timing import EvaluationProvider


async def evaluate(case, service, *, measure=nullcontext):
    if case.chat:
        with measure("initial"):
            return await service.chat.complete(ChatRequest(message=case.goal, clientRequestId=case.id))
    request = TurnRequest(
        goal=case.goal, modules=load_modules(case), clientRequestId=case.id, aiPlanEnabled=True,
    )
    if case.previous:
        with measure("initial"):
            previous = await service.turn(request.model_copy(update={
                "goal": case.previous, "client_request_id": case.id + "-previous",
            }))
        request.conversation_id = previous.conversation_id
    with measure("followup" if case.previous else "initial"):
        return await service.turn(request)


async def run(selected, key):
    provider = EvaluationProvider()
    service = AIService(provider=provider, local_now=lambda: NOW)
    settings = service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey=key))
    failed = False
    async with provider.connection_pool():
        for case in selected:
            provider.begin_case()
            started = monotonic()
            try:
                reply = await evaluate(case, service, measure=provider.measure)
                result = score(case, reply)
            except ServiceError as exc:
                result = exc.code
            print(json.dumps({
                "id": case.id, "model": settings.model, "result": result or "pass",
                "total_seconds": round(monotonic() - started, 3),
                "repairs": sum(turn["repairs"] for turn in provider.turns),
                **asdict(provider.metrics), "turns": provider.turns,
            }), flush=True)
            failed |= result is not None
            if result == "AI_PROVIDER_UNAVAILABLE":
                break
    return int(failed)


def main():
    cases = {case.id: case for case in CASES}
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ids", nargs="+", choices=cases, metavar="CASE_ID")
    args = parser.parse_args()
    key = os.environ.pop("DEEPSEEK_API_KEY", "").strip()
    if not key:
        parser.error("没有临时模型凭据")
    return asyncio.run(run([cases[i] for i in dict.fromkeys(args.ids)], key))


if __name__ == "__main__":
    raise SystemExit(main())
