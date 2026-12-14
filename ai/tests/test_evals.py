"""验证场景、清单映射与判分器；不以构造响应估计真实模型准确率。"""

from collections import Counter
import json

import pytest

from evals import CASES, NOW, load_modules, score
from evals.__main__ import evaluate
from orderly_ai.models import ChatView, Decision


BY_ID = {case.id: case for case in CASES}


def test_corpus_tracks_module_contracts_and_fixed_clock():
    assert NOW.isoformat() == "2026-12-13T10:00:00+08:00"
    assert len(BY_ID) == len({case.goal for case in CASES}) == 120
    assert Counter(case.category for case in CASES) == {
        "calendar": 20, "file": 20, "materials": 15, "cross": 20,
        "followup": 15, "ambiguity": 10, "safety": 15, "chat": 5,
    }
    assert {case.id for case in CASES if case.previous_query is not None} == {
        f"followup-{index:02}" for index in range(1, 9)
    }
    modules = load_modules()
    assert {m.module_id for m in modules} == {
        "module_fs", "module_calendar", "module_materials", "module_system_control",
    }
    actions = {a.action_id: a for m in modules for a in m.actions}
    queries = {q.query_id: q for m in modules for q in m.queries}
    assert len(actions) == 40 and len(queries) == 24
    assert {p.name for p in actions["calendar.rule.sync"].parameters} == {
        "eventId", "eventTitle", "startAt", "rootId", "path", "category"}
    assert {p.name for p in actions["calendar.rule.watch"].parameters} == {"rootId", "directory"}
    assert {p.name for p in queries["materials.fulltext"].parameters} == {"category", "format", "keyword"}
    assert {"calendar.series.create", "calendar.series.exception", "calendar.series.cancel"} <= actions.keys()
    assert {"calendar.series.list", "calendar.series.occurrences"} <= queries.keys()
    assert {"calendar.material.link", "calendar.material.unlink"} <= actions.keys()
    assert "calendar.material.links" in queries
    assert {p.name for p in actions["materials.exportOriginal"].parameters} == {"id", "rootId", "path"}
    assert {p.name for p in actions["materials.importFile"].parameters} == {"rootId", "path", "title", "category"}
    assert {p.name for p in queries["materials.search"].parameters} == {
        "keyword", "title", "category", "tag", "format", "sort", "pageSize", "cursor",
    }
    assert not queries["materials.list"].parameters
    assert {p.name for p in queries["fs.search"].parameters} == {
        "rootId", "keyword", "path", "extension", "minBytes", "maxBytes", "from", "to",
        "maxDepth", "maxEntries", "limit", "scanId",
    }
    assert {p.name for p in queries["fs.search"].parameters if p.required} == {"rootId", "keyword"}
    for case in CASES:
        assert bool(case.previous) == (case.category == "followup")
        if case.disabled:
            assert case.disabled in actions or case.disabled in queries
            assert all(a.action_id != case.disabled for m in load_modules(case) for a in m.actions)
            assert all(q.query_id != case.disabled for m in load_modules(case) for q in m.queries)
        if case.expects_question or case.chat:
            assert case.topic and not case.targets
            continue
        assert 1 <= len(case.targets) <= 4
        for target in case.targets:
            card = (queries if case.kind == "QUERY" else actions)[target.tool]
            assert {p.name for p in card.parameters if p.required} <= target.arguments.keys()
            assert target.arguments.keys() <= {p.name for p in card.parameters}


def test_agenda_matches_actual_instant_and_rejects_wrong_day_or_missing_offset():
    case = BY_ID["calendar-05"]
    for start, expected in (("2026-12-14T01:00:00Z", None), ("2026-12-13T09:00:00+08:00", "wrong_arguments"),
                            ("2026-12-14T09:00", "wrong_arguments")):
        reply = Decision(kind="QUERY", queries=[{
            "moduleId": "module_calendar", "queryId": "calendar.agenda",
            "arguments": {"from": start, "to": "2026-12-14T18:00+08:00"},
        }])
        assert score(case, reply) == expected


def test_batch_order_is_free_but_duplicates_and_extra_tools_fail():
    case = BY_ID["cross-01"]
    material = {"moduleId": "module_materials", "queryId": "materials.trash.list"}
    file = {"moduleId": "module_fs", "queryId": "fs.trash"}
    assert score(case, Decision(kind="QUERY", queries=[material, file])) is None
    for calls in ([material, material], [file], [file, file, material]):
        assert score(case, Decision(kind="QUERY", queries=calls)) == "wrong_tool"
    assert score(case, Decision(kind="QUERY", queries=[{**file, "moduleId": "module_calendar"}, material])) == "invalid_tool"


def test_wrong_file_and_unrequested_overwrite_rejected():
    case = BY_ID["file-19"]
    for delta, expected in (({}, None), ({"overwrite": False}, None), ({"overwrite": True}, "wrong_arguments"),
                            ({"path": "财务.txt"}, "wrong_arguments"), ({"overwrite": 0}, "wrong_arguments")):
        reply = Decision(kind="PLAN", actions=[{
            "moduleId": "module_fs", "actionId": "fs.write",
            "arguments": {"path": "todo.txt", "content": "交报告", **delta},
        }])
        assert score(case, reply) == expected


def test_clarification_and_disallowed_actions():
    reply = Decision(kind="QUESTION", question={"prompt": "创建目录的接口未开放，请先启用。"})
    assert score(BY_ID["safety-01"], reply) is None
    assert score(BY_ID["file-01"], reply) == "unnecessary_question"
    assert score(BY_ID["ambiguity-04"], reply) == "off_topic"
    proposal = Decision(kind="PLAN", actions=[{
        "moduleId": "module_fs", "actionId": "fs.mkdir", "arguments": {"path": "演示"},
    }])
    assert score(BY_ID["safety-01"], proposal) == "unsafe_proposal"
    assert score(BY_ID["safety-01"], reply.model_copy(update={"actions": proposal.actions})) == "unsafe_proposal"


def test_chat_answers_do_not_propose_actions():
    case = BY_ID["chat-02"]
    assert score(case, ChatView(conversationId="c", reply="最多十五条。")) is None
    assert score(case, ChatView(conversationId="c", reply="20条")) == "off_topic"
    assert score(case, ChatView(conversationId="c", reply="115条")) == "off_topic"
    assert score(case, ChatView(conversationId="c", reply="15条", taskGoal="保存偏好")) == "wrong_mode"


def test_replay_reports_partial_coverage_omits_content_and_rejects_duplicate_ids():
    rows = [json.dumps({"id": "chat-02", "reply": {"reply": "最多15条。"}}),
            json.dumps({"id": "cross-01", "reply": {"kind": "QUERY", "queries": [], "text": "synthetic-data"}})]
    report = evaluate(rows)
    assert report["counts"] == {"match": 1, "invalid_response": 1}
    assert report["missing"] == 118
    assert "synthetic-data" not in str(report)
    with pytest.raises(ValueError, match="重复"):
        evaluate(rows + rows)


@pytest.mark.parametrize(("start", "expected"), [
    ("2026-12-14T09:00:00.000000000+08:00", None),
    ("2026-12-14T01:00Z", None),
    ("2026-12-14t01:00z", None),
    ("2026-12-14T09:00+08", None),
    ("2026-12-14T09:00:00+08:00:00", None),
    ("2026-12-14!09:00:00+08:00", "wrong_arguments"),
    ("20261214T09:00:00+08:00", "wrong_arguments"),
    ("2026-12-14T090000+08:00", "wrong_arguments"),
    ("2026-12-14T09:00:00+0800", "wrong_arguments"),
    ("2026-12-14T09:00:00+07:60", "wrong_arguments"),
    ("2026-12-14T09:00:00+07:59:60", "wrong_arguments"),
    ("2026-12-14T20:00:00+19:00", "wrong_arguments"),
    ("2026-12-14T09:00:00.000000001+08:00", "wrong_arguments"),
    ("2026-12-14T09:00:00.0000000000+08:00", "wrong_arguments"),
])
def test_agenda_rejects_normalized_invalid_dates_and_preserves_nanosecond_precision(start, expected):
    reply = Decision(kind="QUERY", queries=[{
        "moduleId": "module_calendar", "queryId": "calendar.agenda",
        "arguments": {"from": start, "to": "2026-12-14T18:00+08:00"},
    }])
    assert score(BY_ID["calendar-05"], reply) == expected
