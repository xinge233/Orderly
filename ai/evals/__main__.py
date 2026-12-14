"""在 ai/ 目录运行 python -m evals；--score 从标准输入逐行读 {"id": ..., "reply": {...}}。"""

from argparse import ArgumentParser
from collections import Counter
import json
import sys

from orderly_ai.decisions import parse_decision, reject_duplicate_keys
from orderly_ai.errors import DecisionError
from orderly_ai.models import ChatView

from . import CASES, score


def evaluate(lines):
    """回放合成模型响应。缺失用例单列，不将解析失败或重复输入计入通过。"""
    cases = {case.id: case for case in CASES}
    outcomes = {}
    for number, line in enumerate(lines, start=1):
        try:
            record = json.loads(line, object_pairs_hook=reject_duplicate_keys)
            case = cases.pop(record["id"])
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"第 {number} 行格式错误、用例未知或重复") from None
        try:
            data = record["reply"]
            if case.chat:
                reply = ChatView.model_validate({"conversationId": "offline", **data})
            else:
                reply = parse_decision(json.dumps(data), ("PLAN", "QUERY", "ACTIONS", "QUESTION"))
        except (KeyError, TypeError, ValueError, DecisionError):
            outcomes[case.id] = "invalid_response"
        else:
            outcomes[case.id] = score(case, reply) or "match"
    return {"outcomes": outcomes, "counts": dict(Counter(outcomes.values())), "missing": len(cases)}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--score", action="store_true", help="回放合成决策，输出匹配数、失败类型和未测数")
    # Windows 重定向管道可能默认为 GBK，评测 JSONL 统一使用 UTF-8。
    if not sys.stdout.isatty():
        sys.stdout.reconfigure(encoding="utf-8")
    if not parser.parse_args().score:
        for case in CASES:
            print(json.dumps({"id": case.id, "previous": case.previous, "goal": case.goal,
                              "disabled": case.disabled, "chat": case.chat}, ensure_ascii=False))
        return 0
    if not sys.stdin.isatty():
        sys.stdin.reconfigure(encoding="utf-8-sig", errors="strict")
    try:
        report = evaluate(sys.stdin)
    except UnicodeDecodeError:
        parser.error("请提供 UTF-8 编码的 JSONL 文件")
    except ValueError as error:
        parser.error(str(error))
    if not report["outcomes"]:
        parser.error("未提供待判分的合成响应")
    print(json.dumps(report, sort_keys=True))
    return int(set(report["counts"]) != {"match"})


if __name__ == "__main__":
    sys.exit(main())
