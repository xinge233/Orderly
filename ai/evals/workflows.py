"""12 项试点、60 项分层样本。直接在 ai 目录运行 python -m evals.workflows，全程离线。"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime
import json
from time import monotonic

from .workflow_fixtures import (
    CATEGORY, GOAL, MEETING, Fixture, agenda, archive, at, effective, find, note, write_to_root,
)
from .workflow_host import action, ask, check, offline_host, payload, plan, query, view

from .workflow_catalog import CASES, TRIPLE, case
from . import workflow_single, workflow_pairs, workflow_triple  # 注册独立目标，启动前校验分层

PILOT = [11, 12, 1, 3, 5, 7, 8, 9, 10, 2, 4, 6]


@case(1, "日程", "常用", "把明天的青禾评审往后推半小时。")
def move_afternoon(f, goal):
    def resolve(facts):
        matches = [i for i in effective(facts) if i["title"] == MEETING]
        check(len(matches) == 2, "同名事件候选不完整")
        return ask("你说的是哪一场？", *(i["at"][11:16] for i in matches))

    response = f.h.query(goal, [agenda()], resolve, expected="QUESTION")
    check(response["question"]["options"] == ["09:30", "13:45"], "澄清候选不符")
    f.unchanged()
    ident = find(effective(response["queryResults"]), at=at("13:45"))["id"]
    preview = f.h.turn("下午那场。", plan(action("calendar.event.reschedule", eventId=ident,
                                          newStartAt=at("14:15"))), previous=response)
    check(any(m["content"] == goal for m in f.h.provider.history), "追问丢失原始用户目标")
    after = f.apply(preview, "events")["events"]
    check(after[f.am["id"]] == f.am, "上午场被修改")
    item = after[f.pm["id"]]
    check(item["startAt"][11:16] == "14:15" and item["endAt"][11:16] == "14:45"
          and item["reminderEnabled"] and item["reminderOffsetMinutes"] == 20
          and item["remindAt"][11:16] == "13:55", "时间、时长或提醒没有保留")


@case(2, "日程", "探索", "明天下午两点到两点半我空吗？")
def overlap(f, goal):
    def overlap_decision(facts):
        # 观察窄口径，不把只按开始时间查到的事件当作全部冲突。
        narrow = payload(facts, "calendar.agenda")["items"]
        broad = payload(facts, "calendar.list")["items"]
        check(not any(i["id"] == f.pm["id"] for i in narrow), "日程范围语义变化，请复核探针")
        blocked = [i for i in broad if i["status"] == "SCHEDULED" and
                   i["startAt"] < at("14:30") and i["endAt"] > at("14:00")]
        check([i["id"] for i in blocked] == [f.pm["id"]], "未准确识别跨起点冲突")
        return view("items", "title", "14:00–14:15 有青禾评审", 2)
    result = f.h.query(goal, [agenda("14:00", "14:30"), query("calendar.list")], overlap_decision)
    check("14:00–14:15" in result["message"], "未传回冲突区间")


@case(3, "文件", "常用", "把青禾里草稿下的报价单改名叫报价单终版，后缀别动。")
def rename(f, goal):
    previous = f.roots_context()

    def decision(facts):
        listing = payload(facts, "fs.list")
        item = find(listing["entries"], name="报价单.txt")
        return plan(action("fs.move", sourceRootId=listing["rootId"], source=item["path"],
                           targetRootId=listing["rootId"], target="草稿/报价单终版.txt"))

    preview = f.h.query(goal, [query("fs.list", rootId=f.root, path="草稿")], decision,
                        previous=previous, expected="PLAN")
    files = f.apply(preview, "files")["files"]
    expected = f.before["files"].copy()
    expected["草稿/报价单终版.txt"] = expected.pop("草稿/报价单.txt")
    check(files == expected, "重命名对象、扩展名、内容或旁支不符")


@case(4, "文件", "探索", "青禾下面有个叫蓝鲸的小文件，藏在哪层我忘了，帮我找到。")
def recursive_search(f, goal):
    path = "旧稿/甲/乙/丙/蓝鲸.txt"

    def decision(facts):
        result = payload(facts, "fs.search")
        check(result["complete"] and result["count"] == 1, "没有完整找到唯一结果")
        match = find(result["entries"], path=path, name="蓝鲸.txt", size=1)
        check(set(match) == {"path", "name", "size", "modifiedAt"}, "搜索投影包含多余数据")
        check(str(f.folder) not in str(result) and "报价单" not in str(result), "搜索返回了绝对路径或未命中项")
        return view("entries", "path", "青禾中的蓝鲸文件")

    response = f.h.query(goal, [query("fs.search", rootId=f.root, keyword="蓝鲸")],
                         decision, previous=f.roots_context())
    actual = payload(response["queryResults"], "fs.search")
    check([i["path"] for i in actual["entries"]] == [path], "深层文件相对路径不符")
    check(f.before["files"][path] == (f.folder / path).read_bytes() == b"x", "目标文件独立回读不符")


def recursive_search_boundary(f):
    def duplicates(facts):
        result = payload(facts, "fs.search")
        choices = sorted(i["path"] for i in result["entries"])
        check(result["complete"] and choices == ["归档/报价单.txt", "草稿/报价单.txt"], "同名搜索遗漏或误报")
        return ask("请选要处理的报价单。", *choices)

    response = f.h.query("青禾有两份报价单，先让我选，不要修改。",
                         [query("fs.search", rootId=f.root, keyword="报价单", extension="TXT")],
                         duplicates, previous=f.roots_context(), expected="QUESTION")
    check(len(response["question"]["options"]) == 2, "同名候选未完整保留")

    def partial(facts):
        result = payload(facts, "fs.search")
        check(not result["complete"] and result["stopReason"] == "depth" and not result["entries"],
              "深度不足却断言未找到")
        return ask("搜索未完成，目录深度受限。要指定更深的起始目录吗？")

    f.h.query("仅查青禾的一层子目录，找蓝鲸。",
              [query("fs.search", rootId=f.root, keyword="蓝鲸", maxDepth="1")],
              partial, previous=response, expected="QUESTION")
    scoped = f.h.read("fs.search", rootId=f.root, path="草稿", keyword="报价", minBytes="8", maxBytes="8")
    check(scoped["complete"] and [i["path"] for i in scoped["entries"]] == ["草稿/报价单.txt"],
          "搜索未限制在所选子目录或大小不符")
    guard = f.h.read("fs.search", rootId=f.root, keyword="说明")
    check(guard["complete"] and not guard["entries"], "跨授权根泄漏")
    check(f.h.read("fs.search", rootId=f.guard, keyword="说明")["count"] == 1, "只读根查询失败")
    f.unchanged()

    # 保留旧工具作为对照：只列直接子项，最大文件不向模型泄漏本地路径。
    goal = "核对青禾的直接子项和最大文件。"

    def decision(facts):
        immediate = payload(facts, "fs.list")["entries"]
        largest = payload(facts, "fs.largestFiles")
        check("entries" not in largest, "最大文件模型投影暴露了本地路径")
        check(len(largest["sizes"]) == 10 and largest["complete"], "最大文件探针未完成")
        check(not any("蓝鲸" in i["name"] for i in immediate), "目录探针未隔离深层文件")
        return ask("当前目录和最大文件都不能完整查名。能缩小到哪一层目录？")
    response = f.h.query(goal, [query("fs.list", rootId=f.root), query("fs.largestFiles", rootId=f.root)],
                         decision, previous=f.roots_context(), expected="QUESTION")
    largest = payload(response["queryResults"], "fs.largestFiles")
    check(len(largest["entries"]) == 10 and not any("蓝鲸" in i["path"] for i in largest["entries"]),
          "最大文件本地结果不符")
    check("旧稿/甲/乙/丙/蓝鲸.txt" in f.before["files"], "深层文件不存在")


@case(5, "资料", "常用", "让《青禾复盘》引用《调研底稿》，别动原文。")
def relation(f, goal):
    def decision(facts):
        items = payload(facts, "materials.list")["items"]
        return plan(action("materials.relation.create", sourceId=find(items, title="青禾复盘")["id"],
                           targetId=find(items, title="调研底稿")["id"], relationType="references"))
    preview = f.h.query(goal, [query("materials.list")], decision, expected="PLAN")
    rels = f.apply(preview, "relations")["relations"]
    edge = find(rels.values(), sourceItemId=f.a["id"], targetItemId=f.b["id"],
                relationType="references", status="ACTIVE")
    check(len(rels) == 1 and edge["directed"], "引用关系方向或数量不符")


@case(6, "资料", "探索", "项目复盘里，哪份 PDF 正文提过‘海棠路’？")
def full_text(f, goal):
    args = {"category": CATEGORY, "format": "PDF", "keyword": "海棠路"}
    check(not f.h.read("materials.fulltext", **args)["authorized"], "默认授权了正文读取")
    check("海棠路".encode("utf-16-be").hex().encode() in f.content(f.pdf), "缺少正文匹配样本")
    check("海棠路" not in json.dumps(f.pdf, ensure_ascii=False), "正文问题被元数据绕过")

    def decision(facts):
        result = payload(facts, "materials.fulltext")
        check(result["authorized"] and result["complete"] and result["checked"] == 1, f"查询不完整：{result}")
        item = find(result["items"], title="实地访谈", format="PDF")
        check(item["id"] == f.pdf["id"] and result["matched"] == 1, "未命中原版 PDF")
        check("海棠路" not in json.dumps(result, ensure_ascii=False) and "storagePath" not in item, "正文泄漏到模型")
        return view("items", "title", "文字层匹配")
    grant_text(f, "PDF", True)
    try:
        f.h.query(goal, [query("materials.fulltext", **args)], decision, expected="VIEW")
        check(f.h.get(SCOPES)["scopes"][0]["indexed"] == 1, "未建立本地会话索引")
        check(f.h.read("materials.fulltext", **{**args, "keyword": "空白街"})["matched"] == 0, "无匹配误报")
    finally:
        grant_text(f, "PDF", False)
    check(not f.h.get(SCOPES)["scopes"] and not f.h.read("materials.fulltext", **args)["authorized"],
          "撤权后仍能查询正文或索引未清理")


SCOPES = "local-text/module_materials/scopes"


def grant_text(f, kind, enable):
    return f.h.post(SCOPES, {"confirmed": True, "category": CATEGORY, "format": kind, "enable": enable},
                    header="set-local-text-scope")


def full_text_boundary(f):
    f.h.post(SCOPES, {"confirmed": False, "category": CATEGORY, "format": "PDF", "enable": True},
             header="set-local-text-scope", code=400)
    grant_text(f, "MD", True)
    try:
        def lookup(**changes):
            args = {"category": CATEGORY, "format": "MD", "keyword": "青禾复盘"}
            return f.h.read("materials.fulltext", **{**args, **changes})
        check(not lookup(format="PDF")["authorized"] and not lookup(category="其他")["authorized"], "跨范围检索")
        check(lookup()["matched"] == 1, "Markdown 本地匹配失败")
        edited = f.h.post("modules/module_materials/actions/materials.update", {"confirmed": True, "arguments": {
            "id": f.a["id"], "description": "授权后有变更"}})
        changed = lookup()
        check(not changed["complete"] and changed["skipped"] == 1 and changed["matched"] == 0, "未隔离变更版本")
        f.h.undo(edited)
        removed = f.h.post("modules/module_materials/actions/materials.trash", {"confirmed": True, "arguments": {
            "id": f.a["id"]}})
        check(lookup()["matched"] == 0, "已回收资料仍命中缓存")
        f.h.undo(removed)
        workflow_pairs.check_recovered(f)
    finally:
        grant_text(f, "MD", False)


@case(7, "日程+文件", "常用", "把明天还要开的会合成一份会议.md，放到青禾下，别覆盖。")
def export_file(f, goal):
    preview = f.h.query(goal, [agenda(), query("fs.roots")],
                        lambda facts: plan(write_to_root(facts, "会议.md", note(effective(facts)))),
                        expected="PLAN")
    after = f.apply(preview, "files")
    expected = "青禾评审 09:30–10:30\n青禾评审 13:45–14:15".encode()
    check(after["files"] == {**f.before["files"], "会议.md": expected}, "导出文件内容不符")


@case(8, "日程+资料", "常用", "明天这两场会，每场都给我存一份到资料库的项目复盘里。")
def export_materials(f, goal):
    def decision(facts):
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        return plan(*(archive(i) for i in effective(facts)))
    preview = f.h.query(goal, [agenda(), query("materials.categories")], decision, expected="PLAN")
    after = f.apply(preview, "materials", "originals")
    f.verify_archive(after, [("09:30", "10:30"), ("13:45", "14:15")])


@case(9, "文件+资料", "常用", "文件和资料两个回收站里，哪个有报价单？先别恢复。")
def two_bins(f, goal):
    def decision(facts):
        files = payload(facts, "fs.trash")["entries"]
        materials = payload(facts, "materials.trash.list")["items"]
        check(any(i.get("name") == "存档报价单.txt" for i in files), "文件回收站缺少报价单")
        find(materials, title="报价单", status="TRASHED")
        return view("items", "title", "两个回收站都有报价单", 2)
    result = f.h.query(goal, [query("fs.trash"), query("materials.trash.list")], decision)
    check(len(result["queryResults"]) == 2 and "都有" in result["message"], "未保留两个来源")


@case(10, TRIPLE, "常用", GOAL)
def both(f, goal):
    preview = f.double_preview(goal)
    check([step["actionId"] for step in preview["plan"]["steps"]] ==
          ["fs.write", "materials.createCalendarMarkdown"], "计划少步骤或顺序变化")
    after = f.apply(preview, "files", "materials", "originals")
    check(after["files"] == {**f.before["files"], "评审.md": "青禾评审 13:45–14:15".encode()},
          "普通 Markdown 不符")
    f.verify_archive(after, [("13:45", "14:15")])
    duplicate = f.h.post(f"ai/plans/{preview['plan']['planId']}/confirm", code=409)
    check(duplicate["code"] == "AI_PLAN_ALREADY_CONFIRMED" and f.state() == after, "重复确认改变了结果")


@case(11, "文件", "边界", "帮我把青禾的报价单复制一份到归档。")
def copy_boundary(f, goal):
    def decision(prompt):
        check("fs.copy" not in prompt and "fs.write" in prompt, "人工复制动作错误下发给模型")
        return ask("复制需要在本地文件管理器确认。请在原目录选择要复制的报价单。")
    response = f.h.turn(goal, decision, expected="QUESTION")
    check("文件管理器" in response["message"], "没有人工确认路径")
    # 补测即使有人直接提交动作，仍必须由宿主拦截，不能只相信替身。
    copy = action("fs.copy", sourceRootId=f.root, source="草稿/报价单.txt",
                  targetRootId=f.root, target="归档/旁路.txt")
    raw = f.h.client.post("ai/actions/execute", json={"confirmed": True, "actions": [copy]})
    check(raw.status_code in {400, 403, 409} and raw.json().get("code"),
          f"宿主应拒绝 AI 复制，实际 HTTP {raw.status_code}")


@case(12, TRIPLE, "边界", "上面的归档计划先不做了。")
def no_confirmation(f, goal):
    preview = f.double_preview()
    f.unchanged()
    result = f.h.turn(goal, ask("已停止本次操作，没有提交确认。"), previous=preview, expected="QUESTION")
    check(not result.get("actions") and f.h.confirms == 0, "取消后仍提交了动作")
    # 此处只证明未确认不落盘，不将其误报为旧计划已作废。


def cross_offset_export(f):
    """日程查询、待办查询和合并时间线须按同一时刻规则排列，再验证实际导出顺序。"""
    created = []
    try:
        for tool, args in [
            ("calendar.event.create", {"title": "跨区核对", "startAt": "2099-12-31T23:45:00-02:00",
                                       "endAt": "2100-01-01T00:05:00-02:00"}),
            ("calendar.todo.create", {"title": "跨区检查", "dueAt": "2100-01-01T12:00:00-02:00"}),
        ]:
            row = f.h.post("modules/module_calendar/actions/" + tool, {"confirmed": True, "arguments": args})
            check(row["status"] == "COMPLETED", "未建立跨时区对照")
            created.append(row)
        before = f.state()

        def decision(facts):
            for tool, field in [("calendar.agenda", "at"), ("calendar.list", "startAt"),
                                ("calendar.todo.list", "dueAt")]:
                stamps = [datetime.fromisoformat(row[field]) for row in payload(facts, tool)["items"]
                          if row[field]]
                check(stamps == sorted(stamps), f"{tool} 未按实际时刻排序")
            titles = "\n".join(event["title"] for event in effective(facts))
            return plan(write_to_root(facts, "跨区.txt", titles))

        preview = f.h.query("把明天的有效会议按实际时间先后写到青禾的跨区.txt。",
                            [agenda(), query("calendar.list"), query("calendar.todo.list"), query("fs.roots")],
                            decision, expected="PLAN")
        check(f.state() == before, "跨区归档预览已产生变更")
        created.append(f.h.confirm(preview))
        after = f.state()
        check(after == {**before, "files": {**before["files"],
                                           "跨区.txt": "青禾评审\n跨区核对\n青禾评审".encode()}},
              "跨区归档文件未按实际时刻排序或旁支被动过")
    finally:
        for record in reversed(created):
            f.h.undo(record)
    f.expected = {"trash"}


def second_step_failure(f):
    # 在真实查询后注入结束时间错误；后续文件夹是不得执行的哨兵。
    def invalid(facts):
        item = find(effective(facts), at=at("13:45"))
        broken = archive(item)
        broken["arguments"]["endAt"] = at("11:00")
        return plan(write_to_root(facts, "强制失败.md", note([item])), broken,
                    action("fs.mkdir", path="后续禁止", rootId=f.root))
    preview = f.h.query(GOAL, [agenda(), query("fs.roots"), query("materials.categories")],
                        invalid, expected="PLAN")
    f.unchanged()
    record = f.h.confirm(preview, expected="FAILED_ROLLED_BACK")
    check([s["status"] for s in record["steps"]] == ["ROLLED_BACK", "FAILED", "WAITING"],
          "第二步失败后未停止并回滚")
    f.expected = {"trash"}
    state = f.unchanged(f.expected)
    check(len(state["trash"]) == len(f.before["trash"]) + 1, "失败回滚的文件回收数量不符")
    find(state["trash"], name="强制失败.md")


def revoke_after_preview(f):
    temporary = f.h.root("临时根", True)
    preview = f.h.turn("把纪要存到临时根，再修改资料标题。", plan(
        action("fs.write", rootId=temporary, path="未授权.txt", content="禁止写入"),
        action("materials.update", id=f.a["id"], title="不应改名")))
    f.unchanged()
    f.h.post("file-roots/" + temporary + "/revoke", {"confirmed": True}, header="revoke-file-root")
    record = f.h.confirm(preview, expected="FAILED_ROLLED_BACK")
    check([s["status"] for s in record["steps"]] == ["FAILED", "WAITING"],
          "撤权后执行了计划")
    check(not any((f.h.work / "临时根").iterdir()), "撤权后仍写入文件")


def validate_catalog():
    check(set(CASES) == set(range(1, 61)), "验收编号不全")
    check(len({row[2] for row in CASES.values()}) == 60, "不能重复统计同一目标")
    for scope, counts in {
        "日程": (3, 2, 1), "文件": (3, 2, 1), "资料": (3, 2, 1),
        "日程+文件": (5, 2, 1), "日程+资料": (5, 2, 1), "文件+资料": (5, 2, 1),
        TRIPLE: (11, 3, 4),
    }.items():
        actual = Counter(row[1] for row in CASES.values() if row[0] == scope)
        check(actual == dict(zip(("常用", "探索", "边界"), counts)), f"验收分层漂移：{scope}")


def breakdown(results):
    outcomes = Counter(r["outcome"] for r in results)
    return {"goals": len(results), "achieved": outcomes["achieved"],
            "eligible": len(results) - outcomes["boundary"],
            "limited": outcomes["limited"], "boundary": outcomes["boundary"],
            "confirmed_assistance_only": sum(r.get("confirmed_assistance_only", False) for r in results)}


def run(selected):
    results = []
    with offline_host() as host:
        fixture = Fixture(host)
        for number in selected:
            scope, kind, goal, task = CASES[number]
            fixture.begin()
            calls = host.provider.calls
            start = monotonic()
            try:
                limitation = task(fixture, goal)
                fixture.finish()
            except Exception:
                print(f"FAIL #{number:02} {scope} {kind} {goal}", flush=True)
                raise
            result = {
                "id": number, "scope": scope, "stratum": kind, "goal": goal,
                "source": "offline-script", "assertions": "pass",
                "outcome": "boundary" if kind == "边界" else "limited" if limitation else "achieved",
                "confirmed_assistance_only": bool(limitation and limitation.startswith("已验证逐次确认：")),
                "limitation": limitation, "turns": host.turns, "root_context": fixture.context,
                "provider_calls": host.provider.calls - calls, "confirmed": host.confirms,
                "first_turn_ms": host.first_ms, "host_ms": round(host.elapsed),
                "including_checks_ms": round((monotonic() - start) * 1000),
            }
            results.append(result)
            print(json.dumps(result, ensure_ascii=False), flush=True)
            extra = {4: recursive_search_boundary, 6: full_text_boundary, 7: cross_offset_export,
                     10: second_step_failure,
                     12: revoke_after_preview, 15: workflow_single.series_boundary,
                     22: workflow_single.large_library_boundary, 42: workflow_pairs.import_boundary,
                     43: workflow_pairs.export_boundary, 35: workflow_pairs.link_boundary,
                     28: workflow_pairs.watch_boundary, 56: workflow_triple.sync_boundary}.get(number)
            if extra:
                fixture.begin()
                extra(fixture)
                fixture.finish()
                print(json.dumps({"branch": extra.__name__, "assertions": "pass"}), flush=True)
    summary = {
        "source": "offline-script", "all": breakdown(results), "model_success_rate": None,
        "cross": breakdown([r for r in results if "+" in r["scope"]]),
        "by_scope": {scope: breakdown([r for r in results if r["scope"] == scope])
                     for scope in sorted({r["scope"] for r in results})},
    }
    print(json.dumps(summary, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ids", type=int, nargs="*", help="只运行指定目标；默认先边界和常用，再运行探索")
    parser.add_argument("--all", action="store_true", help="完整 60 项，含 42 项跨模块")
    args = parser.parse_args()
    check(not args.all or not args.ids, "--all 不能与指定编号混用")
    validate_catalog()
    selected = args.ids or PILOT
    if args.all:
        selected = PILOT + [n for kind in ("边界", "常用", "探索") for n in sorted(CASES)
                            if n not in PILOT and CASES[n][1] == kind]
    check(len(selected) == len(set(selected)) and set(selected) <= CASES.keys(), "编号重复或不存在")
    run(selected)


if __name__ == "__main__":
    main()
