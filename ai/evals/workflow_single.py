"""单模块对照。目标指向工作区合成对象，不要求用户提供内部 ID。"""
import json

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
    def inspect(prompt):
        check("calendar.event.create" in prompt and not any(field in prompt for field in
              ("recurrenceRule", "repeatRule", "calendar.event.recurring")), "复用规则发生变化")
        return ask("现有日程工具不能创建无限重复规则。是否改为指定日期范围？")
    f.h.turn(goal, inspect, expected="QUESTION")
    return "日程创建仅单次；有限批量不能替代无限重复规则"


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
    return "小库可见，元数据超过 16 KiB 后整表省略，当前清单没有服务端筛选或分页参数"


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
