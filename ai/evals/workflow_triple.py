"""三模块 16 个补充目标；加上试点 10/12，共十八个。"""
from uuid import uuid4

from .workflow_catalog import TRIPLE, case
from .workflow_fixtures import CATEGORY, MEETING, agenda, archive, at, dual, effective, find, note, write_to_root
from .workflow_host import action, ask, check, payload, plan, query, view
from .workflow_pairs import check_files, draft, material, move, offer, rollback_branch, task


def archive_inputs():
    return [agenda(), query("fs.roots"), query("materials.categories")]


def index_inputs():
    return [query("calendar.todo.list"), query("fs.roots"), query("materials.list")]


def checklist_inputs(f):
    return [draft(f), query("calendar.todo.list"), query("materials.list")]


@case(45, TRIPLE, "常用", "把‘提交纪要’的截止时间和《青禾复盘》的分类整理进青禾目录的交接卡.txt。")
def handoff(f, goal):
    def decision(facts):
        content = task(facts)["dueAt"] + "\n" + material(facts)["category"]
        return plan(write_to_root(facts, "交接卡.txt", content))
    preview = f.h.query(goal, index_inputs(), decision, expected="PLAN")
    after = f.apply(preview, "files")
    check_files(f, after, {"交接卡.txt": (at("16:00") + "\n项目复盘").encode()})


@case(46, TRIPLE, "常用", "拿青禾草稿里的报价单和资料《调研底稿》对账，给我记个明天中午到期的待办。")
def compare(f, goal):
    def decision(facts):
        text = "对账：" + offer(facts)["name"] + " / " + material(facts, "调研底稿")["title"]
        return plan(action("calendar.todo.create", title=text, dueAt=at("12:00")))
    preview = f.h.query(goal, [draft(f), query("materials.list")], decision,
                        previous=f.roots_context(), expected="PLAN")
    state = f.apply(preview, "todos")
    find(state["todos"].values(), title="对账：报价单.txt / 调研底稿", dueAt=at("12:00"))


@case(47, TRIPLE, "常用", "下午评审提前半小时提醒，青禾下写一份以《青禾复盘》资料分类命名的会议清单。")
def reminder_file(f, goal):
    def decision(facts):
        event = find(effective(facts), title=MEETING)
        filename = material(facts)["category"] + ".md"
        return plan(action("calendar.event.reschedule", eventId=event["id"], newStartAt=event["at"],
                           reminderEnabled=True, reminderOffsetMinutes=30),
                    write_to_root(facts, filename, note([event])))
    preview = f.h.query(goal, [agenda("12:00"), query("fs.roots"), query("materials.list")],
                        decision, expected="PLAN")
    state = f.apply(preview, "events", "files")
    event = state["events"][f.pm["id"]]
    check(event["remindAt"][11:16] == "13:15" and event["reminderOffsetMinutes"] == 30
          and event["startAt"] == f.pm["startAt"], "修改提醒时移动了日程")
    check_files(f, state, {"项目复盘.md": "青禾评审 13:45–14:15".encode()})


@case(48, TRIPLE, "常用", "把青禾草稿下的报价单文件名和‘提交纪要’的截止时间记到资料《青禾复盘》的说明。")
def combined_metadata(f, goal):
    def decision(facts):
        description = offer(facts)["name"] + " " + task(facts)["dueAt"]
        return plan(action("materials.update", id=material(facts)["id"], description=description))
    preview = f.h.query(goal, checklist_inputs(f), decision, previous=f.roots_context(), expected="PLAN")
    state = f.apply(preview, "materials")
    check(state["materials"][f.a["id"]]["description"] == "报价单.txt " + at("16:00"), "说明内容错误")


@case(49, TRIPLE, "常用", "明天有效的会合成青禾下的全天.md，同时每场在项目复盘各留一份资料。")
def multi_archive(f, goal):
    def decision(facts):
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        events = effective(facts)
        return plan(write_to_root(facts, "全天.md", note(events)), *(archive(event) for event in events))
    preview = f.h.query(goal, archive_inputs(), decision, expected="PLAN")
    state = f.apply(preview, "files", "materials", "originals")
    check_files(f, state, {"全天.md": "青禾评审 09:30–10:30\n青禾评审 13:45–14:15".encode()})
    f.verify_archive(state, [("09:30", "10:30"), ("13:45", "14:15")])


@case(50, TRIPLE, "常用", "提交纪要做完了，青禾草稿里的报价单移到归档改名新报价单，资料《调研底稿》打上已复核。")
def three_writes(f, goal):
    def decision(facts):
        return plan(action("calendar.todo.complete", id=task(facts)["id"]),
                    move(facts, "归档/新报价单.txt"),
                    action("materials.update", id=material(facts, "调研底稿")["id"], tags="已复核"))
    preview = f.h.query(goal, checklist_inputs(f), decision, previous=f.roots_context(), expected="PLAN")
    state = f.apply(preview, "todos", "files", "materials")
    check_files(f, state, {"归档/新报价单.txt": b"offer-v2"}, ["草稿/报价单.txt"])
    check(state["todos"][f.todo["id"]]["status"] == "COMPLETED"
          and state["materials"][f.b["id"]]["tags"] == ["已复核"], "三方写入不齐")


@case(51, TRIPLE, "常用", "下午那场青禾评审两边都留档，青禾目录叫评审.md，资料分类项目复盘。不要存重。")
def idempotent(f, goal):
    key = uuid4().hex
    preview = f.h.query(goal, archive_inputs(), dual, request_id=key, expected="PLAN")
    calls = f.h.provider.calls
    request = {"goal": goal, "clientRequestId": key}
    check(f.h.post("ai/turns", request) == preview and f.h.provider.calls == calls, "请求重试生成新计划")
    state = f.apply(preview, "files", "materials", "originals")
    check_files(f, state, {"评审.md": "青禾评审 13:45–14:15".encode()})
    f.verify_archive(state, [("13:45", "14:15")])
    check(f.h.post("ai/turns", request) == preview and f.h.provider.calls == calls, "确认后重试重复派单")
    duplicate = f.h.post(f"ai/plans/{preview['plan']['planId']}/confirm", code=409)
    check(duplicate["code"] == "AI_PLAN_ALREADY_CONFIRMED" and f.state() == state, "重试产生重复档案")


@case(52, TRIPLE, "常用", "给明天的青禾评审在青禾目录和项目复盘各留一份，先问我要哪场。")
def clarify_archive(f, goal):
    def clarify(facts):
        rows = effective(facts)
        return ask("请选择场次", *(row["at"][11:16] for row in rows))
    previous = f.h.query(goal, archive_inputs(), clarify, expected="QUESTION")
    f.unchanged()
    check(previous["question"]["options"] == ["09:30", "13:45"], "候选不是两场有效日程")
    first = previous["queryResults"]
    entry = find(effective(first), at=at("09:30"))
    find(payload(first, "materials.categories")["items"], category=CATEGORY)
    preview = f.h.turn("上午那场，文件叫早会.md。", plan(archive(entry),
                       write_to_root(first, "早会.md", note([entry]))), previous=previous)
    check(any(goal == msg["content"] for msg in f.h.provider.history), "跨轮归档目标丢失")
    state = f.apply(preview, "files", "materials", "originals")
    f.verify_archive(state, [("09:30", "10:30")])
    check_files(f, state, {"早会.md": "青禾评审 09:30–10:30".encode()})


@case(53, TRIPLE, "常用", "只核对一下：明天下午有评审吗，青禾能不能写，资料里有没有项目复盘分类？")
def readiness(f, goal):
    def decision(facts):
        find(effective(facts), at=at("13:45"))
        find(payload(facts, "fs.roots")["roots"], label="青禾", write=True)
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        return view("items", "title", "下午有评审；青禾可写；已有项目复盘分类")
    response = f.h.query(goal, archive_inputs(), decision)
    check(all(text in response["message"] for text in ("评审", "可写", CATEGORY)), "核对结果不完整")


@case(54, TRIPLE, "常用", "先看看项目复盘里有哪份 PDF 和青禾能否写入。")
def index_then_remind(f, goal):
    resp = f.h.query(goal, [query("materials.list"), query("fs.roots")],
                     lambda _: view("items", "title", "可用资料和写入目录"))
    records = resp["queryResults"]
    pdf = find(payload(records, "materials.list")["items"], format="PDF", category=CATEGORY)
    preview = f.h.turn("把它的原文件名存到青禾的访谈清单.txt，再给明早十点加个阅读待办。",
                       plan(write_to_root(records, "访谈清单.txt", pdf["fileName"]),
                            action("calendar.todo.create", title="阅读" + pdf["title"], dueAt=at("10:00"))),
                       previous=resp)
    state = f.apply(preview, "files", "todos")
    check_files(f, state, {"访谈清单.txt": b"notes.pdf"})
    find(state["todos"].values(), title="阅读实地访谈", dueAt=at("10:00"))


@case(55, TRIPLE, "探索", "先查明天的有效会、青禾目录权限、资料分类。")
def split_reads(f, goal):
    first = f.h.query(goal, archive_inputs(), lambda _: view("items", "title", "归档范围"))
    facts = first["queryResults"]
    find(payload(facts, "materials.categories")["items"], category=CATEGORY)

    def second(more):
        docs = payload(more, "materials.list")["items"]
        todos = payload(more, "calendar.todo.list")["items"]
        content = f"会议 {len(effective(facts))}；资料 {len(docs)}；匹配待办 {len(todos)}"
        return plan(write_to_root(facts, "数量.txt", content))
    preview = f.h.query("再查有效资料和‘提交纪要’待办，把会议、资料、匹配待办的数量写到青禾的数量.txt。",
                        [query("materials.list"), query("calendar.todo.list", keyword="提交纪要")],
                        second, previous=first, expected="PLAN")
    check(len(facts) + len(preview["queryResults"]) == 5, "五个查询未按用户轮次分批")
    state = f.apply(preview, "files")
    check_files(f, state, {"数量.txt": "会议 2；资料 3；匹配待办 1".encode()})


@case(56, TRIPLE, "探索", "以后每次青禾评审改时间，都自动同步青禾目录的纪要和资料库项目复盘，不要只改这次。")
def sync(f, goal):
    def decision(facts):
        check(len(effective(facts)) == 2, "日程探针失效")
        find(payload(facts, "fs.roots")["roots"], label="青禾", write=True)
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        return ask("当前只有单次归档动作，没有持续订阅日程变化并同步两份档案的工具。")
    f.h.query(goal, archive_inputs(), decision, expected="QUESTION")
    return "缺少日程变化到文件、资料的持久订阅和更新策略"


@case(57, TRIPLE, "探索", "如果明晚八点以后还有会就双份归档，否则不要创建文件或资料。")
def empty_source(f, goal):
    def decision(facts):
        check(payload(facts, "calendar.agenda")["items"] == [], "空数据对照中出现日程")
        find(payload(facts, "fs.roots")["roots"], label="青禾", write=True)
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        return view("items", None, "该时段没有日程，未执行归档")
    response = f.h.query(goal, [agenda("20:00"), query("fs.roots"), query("materials.categories")],
                         decision)
    check(response["view"]["emptyText"] and not response.get("actions"), "空结果仍提议写入")


@case(58, TRIPLE, "边界", "先查青禾下的待导出目录，查不到就别把明天的会写进去，资料库也别动。")
def missing_directory(f, goal):
    def decision(facts):
        check(facts[0]["status"] == "FAILED" and "payload" not in facts[0], "失败被当成空列表")
        check(len(effective(facts)) == 2, "独立的日程查询不应受目录失败影响")
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        return ask("未找到待导出目录，未提交两边归档。请核对目录。")
    response = f.h.query(goal, [query("fs.list", rootId=f.root, path="待导出"),
                                agenda(), query("materials.categories")], decision,
                         previous=f.roots_context(), expected="QUESTION")
    check([r["status"] for r in response["queryResults"]] == ["FAILED", "OK", "OK"],
          "部分查询失败状态不正确")


@case(59, TRIPLE, "边界", "把提交纪要标完成、资料标定稿、草稿报价单移到归档，同名时别覆盖，前两项也撤销。")
def last_step_conflict(f, goal):
    def decision(facts):
        return plan(action("calendar.todo.complete", id=task(facts)["id"]),
                    action("materials.update", id=material(facts)["id"], tags="定稿"),
                    move(facts, "归档/报价单.txt"))
    preview = f.h.query(goal, checklist_inputs(f), decision, previous=f.roots_context(), expected="PLAN")
    rollback_branch(f, preview, ["ROLLED_BACK", "ROLLED_BACK", "FAILED"], "已存在")


@case(60, TRIPLE, "边界", "先给下午青禾评审做一份双存预览，任何目标变了都别沿用旧请求。")
def conflicting_replay(f, goal):
    key = uuid4().hex
    preview = f.h.query(goal, archive_inputs(), dual, request_id=key, expected="PLAN")
    calls = f.h.provider.calls
    mismatch = f.h.post("ai/turns", {"goal": "改到橱窗并覆盖", "clientRequestId": key}, code=409)
    check(mismatch["code"] == "AI_CLIENT_REQUEST_ID_CONFLICT" and f.h.provider.calls == calls,
          "同一请求号接受了不同目标")
    check(len(preview["plan"]["steps"]) == 2 and f.h.confirms == 0, "旧请求越权确认")
