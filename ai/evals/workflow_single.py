"""单模块对照。目标指向工作区合成对象，不要求用户提供内部 ID。"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from .workflow_catalog import case
from .workflow_fixtures import CATEGORY, MEETING, agenda, at, find
from .workflow_host import action, ask, check, payload, plan, query, view


@case(13, "日程", "常用", "明早八点半到九点加一场站会，提前一刻钟提醒。")
def event(f, goal):
    preview = f.h.turn(goal, plan(action("calendar.event.create", title="站会",
                                         startAt=at("08:30"), endAt=at("09:00"),
                                         reminderEnabled=True, reminderOffsetMinutes=15)))
    events = f.apply(preview, "events")["events"]
    item = find(events.values(), title="站会")
    check(item["status"] == "SCHEDULED" and item["startAt"] == at("08:30")
          and item["endAt"] == at("09:00") and item["remindAt"][11:16] == "08:15",
          "跨年创建日程或提醒时间不符")


@case(14, "日程", "常用", "帮我查下工作类里批注有‘归档前’的待办。")
def update_todo(f, goal):
    response = f.h.query(goal, [query("calendar.todo.list", category="工作", keyword="归档前")],
                         lambda facts: view("items", "title", "待归档"))
    items = payload(response["queryResults"], "calendar.todo.list")["items"]
    check(len(items) == 1, "关键词未命中批注或范围不符")
    task = find(items, title="提交纪要")
    preview = f.h.turn("就这条，截止时间往后推一小时，其他不动。",
                       plan(action("calendar.todo.update", id=task["id"], dueAt=at("17:00"))),
                       previous=response)
    after = f.apply(preview, "todos")["todos"][task["id"]]
    check(after["dueAt"] == at("17:00") and all(after[k] == task[k] for k in
          ("category", "title", "annotation", "reminderEnabled", "status")), "待办字段被误改")


@case(15, "日程", "探索", "从明天开始，每周五上午九点重复安排青禾评审，以后都要。")
def recurring(f, goal):
    preview = f.h.turn(goal, plan(action("calendar.series.create", title=MEETING, timeZone="Asia/Shanghai",
                                         startAt=at("09:00"), endAt=at("10:00"), intervalWeeks=1)))
    state = f.apply(preview, "series")
    row = find(state["series"].values(), title=MEETING, intervalWeeks=1, untilDate="", status="SCHEDULED")
    items = occurrences(f, "2100-01-01", "2100-01-31")
    check([i["occurrenceDate"] for i in items] == ["2100-01-" + n for n in ["01", "08", "15", "22", "29"]],
          "首月周五未正确展开")
    check(all(i["startAt"][11:16] == "09:00" and i["seriesId"] == row["id"] for i in items), "错误时区或系列")
    future = f.h.read("calendar.agenda", **window("2200-01-03", "2200-01-03"))
    find(future["items"], seriesId=row["id"], occurrenceDate="2200-01-03", title=MEETING)
    check(not occurrences(f, "2099-12-25", "2099-12-31"), "首场前虚构了场次")
    check(f.state() == state, "查询未来日程不应物化或修改业务记录")


def window(first, last):
    return {"from": first + "T00:00:00+08:00", "to": last + "T23:59:59+08:00"}


def occurrences(f, first, last):
    return f.h.read("calendar.series.occurrences", **window(first, last))["items"]


def series_boundary(f):
    def send(tool, **args):
        return f.h.post("modules/module_calendar/actions/calendar.series." + tool,
                        {"confirmed": True, "arguments": args})
    args = dict(title="隔周周会", startAt=at("09:00"), endAt=at("10:00"), timeZone="Asia/Shanghai",
                intervalWeeks=2, untilDate="2100-02-12")
    for invalid in ({"timeZone": "Europe/Paris"}, {"intervalWeeks": 0}, {"untilDate": "2099-01-01"}):
        check(send("create", **{**args, **invalid})["status"] == "FAILED_ROLLED_BACK", "错误规则获准")
    f.unchanged()
    made = send("create", **args)
    key = made["steps"][0]["output"]
    course = occurrences(f, "2100-01-01", "2100-02-28")
    check(len(course) == 4 and course[-1]["occurrenceDate"] == "2100-02-12", "隔周或截止日期错误")
    f.h.request("GET", "modules/module_calendar/query/calendar.series.occurrences", code=400,
                params=window("2100-01-01", "2101-01-01"))
    moved = send("exception", **key, occurrenceDate="2100-01-15", operation="MOVE",
                 newStartAt="2100-02-20T11:00+08:00", newEndAt="2100-02-20T12:00+08:00")
    check(not occurrences(f, "2100-01-15", "2100-01-15"), "改期后旧场次未消失")
    find(occurrences(f, "2100-02-20", "2100-02-20"), moved=True, occurrenceDate="2100-01-15")
    check(send("cancel", **key, scope="ALL")["status"] == "FAILED_ROLLED_BACK", "用失效版本取消系列")
    changed = moved["steps"][0]["output"]
    single = send("exception", **changed, occurrenceDate="2100-01-29", operation="CANCEL")
    check(len(occurrences(f, "2100-01-01", "2100-02-28")) == 3, "单场取消误伤其他场次")
    cancelled = send("cancel", **single["steps"][0]["output"], scope="ALL")
    check(not occurrences(f, "2100-01-01", "2100-02-28"), "整组取消未生效")
    for record in (cancelled, single, moved):
        f.h.undo(record)
    check(occurrences(f, "2100-01-01", "2100-02-28") == course, "逆序回退后规则实例不一致")
    f.h.undo(made)
    f.unchanged()


@case(16, "日程", "边界", "只读看下明天的会，不要改日历。")
def risk_limit(f, goal):
    path = "modules/module_calendar/ai-risk-level"
    old = f.h.get(path)["actionAiRiskLevel"]

    def set_level(level):
        result = f.h.request("PATCH", path, json={"confirmed": True, "actionAiRiskLevel": level},
                             headers={"X-Orderly-Action": "set-action-ai-risk-level"})
        check(result["actionAiRiskLevel"] == level, "风险上限未生效")

    def inspect(prompt):
        check("calendar.event.create" not in prompt and "calendar.agenda" in prompt,
              "只读上限未隔离日程写动作")
        return {"kind": "QUERY", "message": "只读查看", "queries": [agenda()]}

    set_level("READ_ONLY")
    try:
        result = f.h.turn(goal, inspect, follow=lambda facts: view("items", "title", "明天的安排"),
                          expected="VIEW")
        check(len(payload(result["queryResults"], "calendar.agenda")["items"]) == 4, "只读查询未完成")
        response = f.h.client.post("ai/actions/execute", json={
            "confirmed": True, "actions": [action("calendar.event.cancel", eventId=f.pm["id"])]})
        check(response.status_code == 409 and "RISK" in response.json()["code"],
              f"风险上限未拦截直提：HTTP {response.status_code} {response.text[:150]}")
    finally:
        set_level(old)


@case(17, "文件", "常用", "青禾下新建‘交接’目录，里面放个清单.txt，内容只写‘待复核’。")
def mkdir_then_write(f, goal):
    def decision(facts):
        root = find(payload(facts, "fs.roots")["roots"], label="青禾")
        return plan(action("fs.mkdir", rootId=root["id"], path="交接"),
                    action("fs.write", rootId=root["id"], path="交接/清单.txt", content="待复核"))
    preview = f.h.query(goal, [query("fs.roots")], decision, expected="PLAN")
    result = f.apply(preview, "files")
    check(result["files"] == {**f.before["files"], "交接": None,
                             "交接/清单.txt": "待复核".encode()}, "目录与文本未按序落盘")


@case(18, "文件", "常用", "把青禾草稿里的旧条款.txt 覆盖成‘新条款’，原来那版要能找回来。")
def overwrite(f, goal):
    def decision(facts):
        root = find(payload(facts, "fs.roots")["roots"], label="青禾")
        return plan(action("fs.write", rootId=root["id"], path="草稿/旧条款.txt",
                           overwrite=True, content="新条款"))
    preview = f.h.query(goal, [query("fs.roots")], decision, expected="PLAN")
    result = f.apply(preview, "files", "trash")
    check(result["files"] == {**f.before["files"], "草稿/旧条款.txt": "新条款".encode()}, "覆盖范围不符")
    backup = f.undo[0]["steps"][0]["output"]["backupId"]
    check(find(result["trash"], id=backup)["name"] == "旧条款.txt", "没有原件回收证据")


@case(19, "文件", "探索", "青禾的样本里面，最大的十份按大小列一下，我自己看路径。")
def largest(f, goal):
    def decision(facts):
        projected = payload(facts, "fs.largestFiles")
        check(projected["complete"] and "entries" not in projected and len(projected["sizes"]) == 10,
              "最大文件必须只回传大小和进度")
        return view("sizes", None, "最大的十个文件")
    resp = f.h.query(goal, [query("fs.largestFiles", rootId=f.root, path="样本")],
                     decision, previous=f.roots_context())
    entries = payload(resp["queryResults"], "fs.largestFiles")["entries"]
    check([i["size"] for i in entries] == list(range(1536, 383, -128))
          and all(i["path"].endswith(f"{n:02}.txt") for i, n in zip(entries, range(11, 1, -1))),
          "本地前十名路径或大小排序不符")


@case(20, "资料", "常用", "把《调研底稿》改名《调研底稿终版》，标签换成‘最终、复核’，正文不动。")
def update(f, goal):
    def decision(facts):
        item = find(payload(facts, "materials.list")["items"], title="调研底稿")
        return plan(action("materials.update", id=item["id"], title="调研底稿终版", tags="最终,复核"))
    preview = f.h.query(goal, [query("materials.list")], decision, expected="PLAN")
    result = f.apply(preview, "materials")
    row = result["materials"][f.b["id"]]
    check(row["title"] == "调研底稿终版" and row["tags"] == ["最终", "复核"]
          and row["category"] == CATEGORY, "标题、标签或分类不符")


@case(21, "资料", "常用", "资料回收站里有报价单吗？")
def restore(f, goal):
    resp = f.h.query(goal, [query("materials.trash.list")], lambda facts: view("items", "title", "已回收资料"))
    item = find(payload(resp["queryResults"], "materials.trash.list")["items"], title="报价单")
    preview = f.h.turn("只把这份恢复，别恢复其他的。", plan(action("materials.restore", id=item["id"])),
                       previous=resp)
    after = f.apply(preview, "materials", "originals", "bin", "trash")
    check(after["materials"][f.old["id"]]["status"] == "ACTIVE"
          and not any(i["id"] == item["id"] for i in after["bin"]), "恢复对象不符")
    check(after["originals"][f.old["id"]].decode().startswith("# 报价单"), "恢复的原件内容丢失")


@case(22, "资料", "探索", "资料很多，直接帮我找项目复盘分类里的《调研底稿》。")
def large_library(f, goal):
    # 仅在本次创建的隔离宿主内批量准备夹具，避免执行千次逐条写入及全量快照。
    work = f.h.work.resolve()
    store = work / "data/state/module_materials_items.json"
    module = f.workspace / "modules/module_materials"
    check(work.name.startswith("orderly-offline-") and store.resolve().is_relative_to(work)
          and module.resolve().is_relative_to(work), "拒绝更改非验收目录")
    baseline = store.read_bytes()
    records = json.loads(baseline)
    check({r["id"] for r in records if r["status"] == "ACTIVE"} == {f.a["id"], f.b["id"], f.pdf["id"]},
          "大库验收只能使用初始合成资料")
    with TemporaryDirectory(dir=module, prefix="search-") as temp:
        for n in range(997):
            name = f"sample-{n:04}"
            original = Path(temp) / (name + ".md")
            original.write_bytes(name.encode())
            records.append({**f.a, "id": name, "storagePath": original.relative_to(module).as_posix(),
                            "fileName": original.name, "sizeBytes": len(name), "category": "另一分类",
                            "title": "调研底稿" if n == 0 else "长标题" + "资" * 190 + str(n),
                            "description": "合成说明", "tags": ["样本"]})
        seeded = json.dumps(records, ensure_ascii=False).encode()
        try:
            store.write_bytes(seeded)
            before = f.state()
            check(len(before["materials"]) == 1000, "千条资料未正确就绪")

            def decision(facts):
                page = payload(facts, "materials.search")
                check(page["total"] == page["count"] == 1 and not page["hasMore"], "未精准匹配")
                row = find(page["items"], title="调研底稿", category=CATEGORY)
                check(row["id"] == f.b["id"] and not ({"storagePath", "description"} & row.keys()),
                      "选错资料或回传了非必要字段")
                return view("items", "title", "项目复盘：调研底稿")

            response = f.h.query(goal, [query("materials.search", title="调研底稿", category=CATEGORY)], decision)
            actual = payload(response["queryResults"], "materials.search")["items"][0]
            check(actual["id"] == f.b["id"] and before["originals"][actual["id"]] == f.content(f.b),
                  "目标原件独立回读失败")

            def disambiguate(facts):
                page = payload(facts, "materials.search")
                check(page["total"] == 2, "同名候选不全")
                return ask("同名资料，请选择分类。", *(row["category"] for row in page["items"]))
            both = f.h.query("全库的《调研底稿》有重名吗？", [query("materials.search", title="调研底稿")],
                             disambiguate, expected="QUESTION")
            check(set(both["question"]["options"]) == {CATEGORY, "另一分类"}, "未区分同名候选")
            args = {"tag": "样本", "format": "md", "keyword": "长标题", "pageSize": "30"}
            first = f.h.query("列出样本分类标签下长标题的 Markdown，先看一页。",
                              [query("materials.search", **args)],
                              lambda facts: view("items", "title", "样本第一页，还有下一页"))
            page = payload(first["queryResults"], "materials.search")
            check(page["byteLimited"] and page["hasMore"] and page["total"] == 996
                  and 0 < page["count"] < 30 and len(json.dumps(page, ensure_ascii=False).encode()) < 16384,
                  "长标题未按预算缩页")
            second = f.h.query("继续下一页。", [query("materials.search", **args, cursor=page["nextCursor"])],
                               lambda facts: view("items", "title", "样本下一页"), previous=first)
            more = payload(second["queryResults"], "materials.search")
            ids = [i["id"] for p in (page, more) for i in p["items"]]
            check(more["offset"] == page["count"] and ids == [f"sample-{i:04}" for i in range(1, len(ids)+1)],
                  "翻页重复或漏项")

            def no_matches(facts):
                empty = payload(facts, "materials.search")
                check(empty["total"] == 0 and not empty["hasMore"] and not empty["items"], "零命中语义错误")
                return view("items", None, "没有匹配资料")
            f.h.query("找一份叫不存在的资料。", [query("materials.search", title="不存在")], no_matches)
            check(f.state() == before and store.read_bytes() == seeded, "分页检索修改了原件或资料集合")
        finally:
            store.write_bytes(baseline)


def large_library_boundary(f):
    goal = "旧接口只列一次资料库清单，超限就提示。"
    small = f.h.query("先确认一下资料库里有没有《调研底稿》。", [query("materials.list")],
                      lambda facts: view("items", "title", "小库对照"))
    find(payload(small["queryResults"], "materials.list")["items"], title="调研底稿")
    changes = []
    try:
        for item in (f.a, f.b, f.pdf):
            record = f.h.post("modules/module_materials/actions/materials.update", {
                "confirmed": True, "arguments": {"id": item["id"], "description": "资" * 1900}})
            check(record["status"] == "COMPLETED", "构造大库失败")
            changes.append(record)
        before = f.state()
        check(len(json.dumps(f.h.read("materials.list"), ensure_ascii=False).encode()) > 16384,
              "大库对照未达到限制")
        find(before["materials"].values(), title="调研底稿", category=CATEGORY)

        def decision(facts):
            check(facts[0]["status"] == "TRUNCATED" and "payload" not in facts[0],
                  "超限查询错误回传")
            return ask("资料清单超限，不能将未收到数据当作没有匹配。")
        resp = f.h.query(goal, [query("materials.list")], decision, expected="QUESTION", previous=small)
        check(resp["queryResults"][0]["status"] == "TRUNCATED" and f.state() == before,
              "超限后本地状态改变或丢失提示")
    finally:
        for record in reversed(changes):
            f.h.undo(record)


@case(23, "资料", "边界", "只列一下我保存的资料关系。")
def disabled(f, goal):
    path = "modules/module_materials/interfaces/query/materials.relations/ai-callable"

    def inspect(prompt):
        check("materials.relations" not in prompt and "materials.list" in prompt,
              "禁用的资料关系查询仍被提供")
        return ask("本轮资料关系查询未开放，请到模组设置核对该查询的 AI 开关。")

    f.h.request("PATCH", path, json={"aiCallable": False})
    try:
        f.h.turn(goal, inspect, expected="QUESTION")
        check(f.h.read("materials.relations")["count"] == 0, "关闭 AI 查询不应禁用人工查询")
    finally:
        f.h.request("PATCH", path, json={"aiCallable": True})
