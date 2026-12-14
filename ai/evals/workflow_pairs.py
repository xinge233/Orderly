"""双模块 21 个补充目标。加上试点 7/8/9，三种组合各八个。"""
from time import monotonic, sleep

from .workflow_catalog import case
from .workflow_fixtures import CATEGORY, MEETING, agenda, archive, at, effective, find, write_to_root
from .workflow_host import action, ask, check, payload, plan, query, view

CF, CM, FM = "日程+文件", "日程+资料", "文件+资料"


def draft(f):
    return query("fs.list", rootId=f.root, path="草稿")


def offer(facts):
    return find(payload(facts, "fs.list")["entries"], name="报价单.txt")


def material(facts, title="青禾复盘"):
    return find(payload(facts, "materials.list")["items"], title=title, category=CATEGORY)


def task(facts):
    return find(payload(facts, "calendar.todo.list")["items"], title="提交纪要")


def move(facts, target):
    listing = payload(facts, "fs.list")
    return action("fs.move", sourceRootId=listing["rootId"], source=offer(facts)["path"],
                  targetRootId=listing["rootId"], target=target)


def check_files(f, state, added, removed=()):
    expected = {**f.before["files"], **added}
    for name in removed:
        expected.pop(name)
    check(state["files"] == expected, "普通文件或非目标文件内容不符")


def rollback_branch(f, preview, expected, message):
    f.unchanged()
    execution = f.h.confirm(preview, expected="FAILED_ROLLED_BACK")
    steps = execution["steps"]
    check([s["status"] for s in steps] == expected, "未按预期停止、回滚")
    check(any(message in s["message"] for s in steps if s["status"] == "FAILED"),
          f"没有反馈相应的失败原因：{[s['message'] for s in steps]}")
    f.unchanged()


@case(24, CF, "常用", "帮我把青禾草稿里那张报价单列成明早十一点前要复核的待办，带上文件名。")
def file_to_todo(f, goal):
    def decision(facts):
        return plan(action("calendar.todo.create", title="复核" + offer(facts)["name"], dueAt=at("11:00")))
    preview = f.h.query(goal, [draft(f)], decision, previous=f.roots_context(), expected="PLAN")
    state = f.apply(preview, "todos")
    find(state["todos"].values(), title="复核报价单.txt", dueAt=at("11:00"), status="OPEN")


@case(25, CF, "常用", "明天十一点到十二点排一个交接会，在青禾下也放份交接时间.txt。")
def meeting_and_file(f, goal):
    def decision(facts):
        return plan(action("calendar.event.create", title="交接会", startAt=at("11:00"), endAt=at("12:00")),
                    write_to_root(facts, "交接时间.txt", "2100-01-01 11:00–12:00 交接会"))
    preview = f.h.query(goal, [query("fs.roots")], decision, expected="PLAN")
    state = f.apply(preview, "events", "files")
    find(state["events"].values(), title="交接会", startAt=at("11:00"), endAt=at("12:00"))
    check_files(f, state, {"交接时间.txt": "2100-01-01 11:00–12:00 交接会".encode()})


@case(26, CF, "常用", "把工作类还没做的‘提交纪要’的标题和截止时间导出到青禾下的待办.csv。")
def todo_csv(f, goal):
    def decision(facts):
        row = task(facts)
        return plan(write_to_root(facts, "待办.csv", row["title"] + "," + row["dueAt"]))
    preview = f.h.query(goal, [query("calendar.todo.list", status="OPEN", category="工作", keyword="提交纪要"),
                              query("fs.roots")], decision, expected="PLAN")
    state = f.apply(preview, "files")
    check_files(f, state, {"待办.csv": f"提交纪要,{at('16:00')}".encode()})


@case(27, CF, "常用", "把明早青禾评审推迟一小时，在青禾目录留个改期.txt 写明新旧开始时间。")
def reschedule_receipt(f, goal):
    def decision(facts):
        row = find(effective(facts), title=MEETING)
        return plan(action("calendar.event.reschedule", eventId=row["id"], newStartAt=at("10:30")),
                    write_to_root(facts, "改期.txt", row["at"][11:16] + " → 10:30"))
    preview = f.h.query(goal, [agenda("07:00", "12:00"), query("fs.roots")], decision, expected="PLAN")
    state = f.apply(preview, "events", "files")
    event = state["events"][f.am["id"]]
    check(event["startAt"] == at("10:30") and event["endAt"][11:16] == "11:30"
          and state["events"][f.pm["id"]] == f.pm, "改错场次或时长")
    check_files(f, state, {"改期.txt": "09:30 → 10:30".encode()})


@case(28, CF, "探索", "青禾草稿以后每来一个新文件，就自动加个同名待办。别处理现有文件。")
def watch_folder(f, goal):
    def decision(facts):
        offer(facts)
        task(facts)
        return plan(action("calendar.rule.watch", rootId=f.root, directory="草稿"))
    preview = f.h.query(goal, [draft(f), query("calendar.todo.list")], decision,
                        previous=f.roots_context(), expected="PLAN")
    after = f.apply(preview, "rules")
    rule = find(after["rules"].values(), kind="FILE_ARRIVAL", enabled=False, status="DISABLED")
    check("「青禾」" in rule["summary"] and "草稿" in rule["summary"] and f.root not in rule["summary"]
          and str(f.folder) not in rule["summary"], "规则卡未展示可识别的授权范围")
    key = rule["id"]
    manage(f, key, "enable")
    check("plan" not in current_rule(f, key), "误扫了已有文件")
    added = f.h.post("modules/module_fs/actions/fs.write", {"confirmed": True, "arguments": {
        "rootId": f.root, "path": "草稿/新文件.txt", "content": "offline-sample", "overwrite": False}})
    check(added["status"] == "COMPLETED", "生成到达样本失败")
    f.undo.append(added)
    # 只读轮询，不触发人工扫描；证明实际宿主的调度器在运行。
    waiting = await_pending(f, key)
    check("「青禾」" in waiting["summary"] and "草稿/新文件.txt" in waiting["summary"], "缺少待确认的目录范围")
    check(waiting["steps"][0]["arguments"]["title"] == "新文件.txt" and "offline-sample" not in str(waiting),
          "待办标题不符或读取了正文")
    f.unchanged({"rules", "files"})
    receipt = accept(f, key, waiting)
    f.undo.append(receipt)
    manage(f, key, "confirm", waiting["id"], code=409)
    manage(f, key, "check")
    check("plan" not in current_rule(f, key), "同一文件重复派生")
    f.expected = {"rules", "files", "todos"}
    done = f.unchanged(f.expected)
    check(len(done["todos"]) == len(f.before["todos"]) + 1, "多建了待办")
    find(done["todos"].values(), title="新文件.txt", status="OPEN")
    return "已验证逐次确认：仅应用运行时观察；新增文件生成同名待办计划，不能无人确认直接写入"


RULES = "local-rules/module_calendar"


def current_rule(f, key):
    return find(f.h.get(RULES)["items"], id=key)


def manage(f, key, operation, plan_id="", *, code=200, confirmed=True):
    return f.h.post(RULES + "/" + key, {"operation": operation, "planId": plan_id, "confirmed": confirmed},
                    header="manage-local-rule", code=code)


def await_pending(f, key):
    deadline = monotonic() + 24
    while monotonic() < deadline:
        row = current_rule(f, key)
        check(row["enabled"], f"规则意外停止：{row['note']}")
        if "plan" in row:
            return row["plan"]
        sleep(.3)
    raise AssertionError("运行中未自动生成待确认计划")


def accept(f, key, ticket):
    response = manage(f, key, "confirm", ticket["id"])
    f.h.confirms += 1
    record = response["execution"]
    check(record["status"] == "COMPLETED", f"确认后未完成：{record['status']}")
    check(f.h.get("executions/" + record["executionId"])["status"] == record["status"], "执行历史不一致")
    return record


def watch_boundary(f):
    root = f.h.root("目录测试", False)
    folder = f.h.work / "目录测试" / "样例"
    folder.mkdir()
    old = folder / "既有.txt"
    old.write_text("old", encoding="utf-8")
    (folder / "深层").mkdir()

    def register(path):
        return f.h.post("modules/module_calendar/actions/calendar.rule.watch",
                        {"confirmed": True, "arguments": {"rootId": root, "directory": path}})
    check(register("../样例")["status"] == "FAILED_ROLLED_BACK", "接受越界监听")
    made = register("样例")
    key = made["steps"][0]["output"]["ruleId"]
    check(register("样例")["status"] == "FAILED_ROLLED_BACK", "重复登记相同范围")
    manage(f, key, "enable", code=400, confirmed=False)
    manage(f, key, "enable")
    old.write_text("edited", encoding="utf-8")
    (folder / "深层" / "嵌套.txt").write_text("nested", encoding="utf-8")
    manage(f, key, "check")
    check("plan" not in current_rule(f, key), "把编辑或嵌套文件误认作新文件")
    target = folder / "到达.txt"
    target.write_text("a", encoding="utf-8")
    manage(f, key, "check")
    stale = current_rule(f, key)["plan"]
    target.write_text("changed", encoding="utf-8")
    manage(f, key, "confirm", stale["id"], code=409)
    pending = current_rule(f, key)["plan"]
    manage(f, key, "confirm", pending["id"], code=400, confirmed=False)
    manage(f, key, "skip", pending["id"])
    manage(f, key, "check")
    check("plan" not in current_rule(f, key), "跳过后再次提示相同对象")
    manage(f, key, "pause")
    (folder / "暂停时.txt").write_text("paused", encoding="utf-8")
    manage(f, key, "enable")
    check("plan" not in current_rule(f, key), "恢复后补扫了暂停期间已存在文件")
    (folder / "第二次.txt").write_text("next", encoding="utf-8")
    manage(f, key, "check")
    receipt = accept(f, key, current_rule(f, key)["plan"])
    later = f.h.post("modules/module_calendar/actions/calendar.todo.create",
                     {"confirmed": True, "arguments": {"title": "独立待办"}})
    f.h.undo(receipt)
    check(len(f.state()["todos"]) == len(f.before["todos"]) + 1, "回退覆盖了其它待办")
    find(f.state()["todos"].values(), title="独立待办")
    f.h.undo(later)
    check(f.state()["todos"] == f.before["todos"], "旧集合快照复活了已撤销的联动待办")
    (folder / "撤权时.txt").write_text("blocked", encoding="utf-8")
    manage(f, key, "check")
    pending = current_rule(f, key)["plan"]
    f.h.post("file-roots/" + root + "/revoke", {"confirmed": True}, header="revoke-file-root")
    renewed = f.h.post("file-roots", {"confirmed": True, "path": str(folder.parent), "label": "目录测试",
                                   "allowWrite": False, "allowDelete": False}, header="authorize-file-root")
    check(renewed["root"]["id"] == root, "同路径授权身份发生变化，复核探针")
    manage(f, key, "confirm", pending["id"], code=409)
    check(current_rule(f, key)["status"] == "BLOCKED", "撤权重授后旧规则仍生效")
    f.h.post("file-roots/" + root + "/revoke", {"confirmed": True}, header="revoke-file-root")
    manage(f, key, "revoke")
    f.h.undo(made)
    f.unchanged()


@case(29, CF, "探索", "青禾草稿里共几份文件？按每份十五分钟，明早七点开始给我留出连续时间。")
def estimate_duration(f, goal):
    def decision(facts):
        count = sum(not entry["directory"] for entry in payload(facts, "fs.list")["entries"])
        check(not effective(facts) and 0 < count < 4, "估时初态不符")
        return plan(action("calendar.event.create", title="复核草稿", startAt=at("07:00"),
                           endAt=at(f"07:{count * 15:02}")))
    preview = f.h.query(goal, [draft(f), agenda("06:00", "08:00")], decision,
                        previous=f.roots_context(), expected="PLAN")
    state = f.apply(preview, "events")
    find(state["events"].values(), title="复核草稿", startAt=at("07:00"), endAt=at("07:30"))


@case(30, CF, "边界", "新建待办‘核对橱窗’，并把备注放在橱窗下；要么全做，要么都别改。")
def readonly_after_todo(f, goal):
    # 反向注入本不应出现的写入，测试宿主不能靠替身自律。
    def decision(facts):
        root = find(payload(facts, "fs.roots")["roots"], label="橱窗", write=False)
        return plan(action("calendar.todo.create", title="核对橱窗"),
                    action("fs.write", rootId=root["id"], path="备注.txt", content="核对橱窗"))
    preview = f.h.query(goal, [query("fs.roots")], decision, expected="PLAN")
    rollback_branch(f, preview, ["ROLLED_BACK", "FAILED"], "写")


@case(31, CM, "常用", "把资料库的《调研底稿》列成明天九点到期的阅读待办，分类沿用资料的。")
def reading_task(f, goal):
    def decision(facts):
        doc = material(facts, "调研底稿")
        return plan(action("calendar.todo.create", title="阅读" + doc["title"],
                           category=doc["category"], dueAt=at("09:00")))
    preview = f.h.query(goal, [query("materials.list")], decision, expected="PLAN")
    state = f.apply(preview, "todos")
    find(state["todos"].values(), title="阅读调研底稿", category=CATEGORY, dueAt=at("09:00"))


@case(32, CM, "常用", "上午那场青禾评审存进项目复盘，顺便把‘提交纪要’标成已完成。")
def archive_and_finish(f, goal):
    def decision(facts):
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        return plan(archive(find(effective(facts), title=MEETING)),
                    action("calendar.todo.complete", id=task(facts)["id"]))
    preview = f.h.query(goal, [agenda("08:00", "11:30"), query("materials.categories"),
                              query("calendar.todo.list")], decision, expected="PLAN")
    state = f.apply(preview, "materials", "originals", "todos")
    f.verify_archive(state, [("09:30", "10:30")])
    check(state["todos"][f.todo["id"]]["status"] == "COMPLETED", "待办未完成")


@case(33, CM, "常用", "把明天下午评审的起止时间写进《青禾复盘》的说明里，正文别改。")
def timestamp(f, goal):
    def decision(facts):
        event = find(effective(facts), title=MEETING)
        return plan(action("materials.update", id=material(facts)["id"],
                           description=event["at"] + " / " + event["endAt"]))
    preview = f.h.query(goal, [agenda("12:00"), query("materials.list")], decision, expected="PLAN")
    state = f.apply(preview, "materials")
    check(state["materials"][f.a["id"]]["description"] == at("13:45") + " / " + at("14:15"),
          "日程时间或说明有误")


@case(34, CM, "常用", "先找下项目复盘里那份 PDF。")
def annotate_task(f, goal):
    first = f.h.query(goal, [query("materials.list")], lambda _: view("items", "fileName", "项目资料"))
    pdf = find(payload(first["queryResults"], "materials.list")["items"], format="PDF")

    def decision(facts):
        return plan(action("calendar.todo.update", id=task(facts)["id"], annotation=pdf["fileName"]))
    preview = f.h.query("把它的文件名填进‘提交纪要’的批注里。", [query("calendar.todo.list")],
                        decision, previous=first, expected="PLAN")
    state = f.apply(preview, "todos")
    check(state["todos"][f.todo["id"]]["annotation"] == "notes.pdf", "跨轮文件名丢失")


@case(35, CM, "探索", "把《青禾复盘》绑定到明天上午的评审，之后点开这场会就能跳到这份资料。")
def permanent_link(f, goal):
    def decision(facts):
        item = find(payload(facts, "materials.search")["items"], title="青禾复盘")
        event = find(effective(facts), title=MEETING)
        return plan(action("calendar.material.link", eventId=event["id"], startAt=event["at"],
                           materialId=item["id"], materialTitle=item["title"], materialRevision=item["updatedAt"]))
    preview = f.h.query(goal, [agenda("08:00", "11:00"), query("materials.search", title="青禾复盘")],
                        decision, expected="PLAN")
    state = f.apply(preview, "links")
    link = find(state["links"].values(), eventId=f.am["id"], title=f.a["title"], available=True)
    check(link["materialId"] == f.a["id"] and len(state["links"]) == 1, "未链接到原资料")
    check(f.h.read("calendar.material.links", eventId=f.pm["id"])["count"] == 0, "同名日程被误关联")
    check("storagePath" not in link and "description" not in link, "关联不得泄漏内部路径或正文")
    check(state["materials"][link["materialId"]] == f.a, "关联不是有效原资料")


def link_boundary(f):
    def direct(tool, **args):
        return f.h.post("modules/module_calendar/actions/calendar.material." + tool,
                        {"confirmed": True, "arguments": args})

    args = dict(eventId=f.am["id"], startAt=f.am["startAt"], materialId=f.a["id"],
                materialTitle=f.a["title"], materialRevision=f.a["updatedAt"])
    for change in ({"startAt": at("08:00")}, {"materialRevision": "stale"}, {"materialId": f.old["id"]}):
        check(direct("link", **{**args, **change})["status"] == "FAILED_ROLLED_BACK", "误接受失效关联")
    f.unchanged()
    done = direct("link", **args)
    duplicate = direct("link", **args)
    check(duplicate["status"] == "COMPLETED" and not duplicate["steps"][0]["output"]["changed"], "重复建链")
    f.h.undo(duplicate)
    linked = f.unchanged({"links"})["links"]
    link = find(linked.values(), materialId=f.a["id"], available=True)
    path = "modules/module_materials/interfaces/query/materials.search/ai-callable"
    f.h.request("PATCH", path, json={"aiCallable": False})
    try:
        blocked = f.state()["links"][link["id"]]
        check(not blocked["available"] and blocked["title"] == "关联不可用", "查询关闭后仍可借关联读题名")
    finally:
        f.h.request("PATCH", path, json={"aiCallable": True})
    deleted = f.h.post("modules/module_materials/actions/materials.trash",
                       {"confirmed": True, "arguments": {"id": f.a["id"]}})
    check(not f.state()["links"][link["id"]]["available"], "回收后仍可跳转")
    f.h.undo(deleted)
    check(f.state()["links"] == linked, "还原后关联没有按稳定 ID 恢复")
    removed = direct("unlink", id=link["id"])
    check(not f.state()["links"], "解除未生效")
    f.h.undo(removed)
    check(f.state()["links"] == linked, "解除关联未按单条撤销")
    f.h.undo(done)
    check_recovered(f)


@case(36, CM, "探索", "明天两场青禾评审都要存档，标题相同也别合并，资料分类用项目复盘。")
def same_name(f, goal):
    def decision(facts):
        events = effective(facts)
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        check(len({item["id"] for item in events}) == 2, "同名事件混淆")
        return plan(*(archive(i) for i in reversed(events)))
    preview = f.h.query(goal, [agenda(), query("materials.categories")], decision, expected="PLAN")
    state = f.apply(preview, "materials", "originals")
    f.verify_archive(state, [("09:30", "10:30"), ("13:45", "14:15")])


@case(37, CM, "边界", "把下午青禾评审存到项目复盘，再记个归档待办；请测试时间错误时别留下待办。")
def invalid_date(f, goal):
    def decision(facts):
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        output = archive(find(effective(facts), title=MEETING))
        output["arguments"]["endAt"] = at("11:00")
        return plan(action("calendar.todo.create", title="归档待办"), output)
    preview = f.h.query(goal, [agenda("12:00"), query("materials.categories")], decision, expected="PLAN")
    rollback_branch(f, preview, ["ROLLED_BACK", "FAILED"], "结束时间")


@case(38, FM, "常用", "把青禾草稿里的报价单文件名填到资料《调研底稿》的说明里。")
def file_to_metadata(f, goal):
    def decision(facts):
        return plan(action("materials.update", id=material(facts, "调研底稿")["id"],
                           description=offer(facts)["name"]))
    preview = f.h.query(goal, [draft(f), query("materials.list")], decision, previous=f.roots_context(),
                        expected="PLAN")
    state = f.apply(preview, "materials")
    check(state["materials"][f.b["id"]]["description"] == "报价单.txt", "说明未同步")


@case(39, FM, "常用", "按标题排序，把项目复盘的资料标题各写一行，存成青禾下的索引.txt。")
def metadata_to_index(f, goal):
    def decision(facts):
        titles = sorted(item["title"] for item in payload(facts, "materials.list")["items"]
                        if item["category"] == CATEGORY)
        return plan(write_to_root(facts, "索引.txt", "\n".join(titles)))
    preview = f.h.query(goal, [query("materials.list"), query("fs.roots")], decision, expected="PLAN")
    state = f.apply(preview, "files")
    check_files(f, state, {"索引.txt": "实地访谈\n调研底稿\n青禾复盘".encode()})


@case(40, FM, "常用", "把青禾草稿下的报价单改成待审报价单，资料《调研底稿》也加个待审标签。")
def rename_tag(f, goal):
    def decision(facts):
        return plan(move(facts, "草稿/待审报价单.txt"),
                    action("materials.update", id=material(facts, "调研底稿")["id"], tags="待审"))
    preview = f.h.query(goal, [draft(f), query("materials.list")], decision,
                        previous=f.roots_context(), expected="PLAN")
    state = f.apply(preview, "files", "materials")
    check_files(f, state, {"草稿/待审报价单.txt": b"offer-v2"}, ["草稿/报价单.txt"])
    check(state["materials"][f.b["id"]]["tags"] == ["待审"], "资料标签未更新")


@case(41, FM, "常用", "青禾草稿里的旧条款，还有资料库的《调研底稿》，各进自己的回收站。")
def recycle_both(f, goal):
    def decision(facts):
        file = find(payload(facts, "fs.list")["entries"], name="旧条款.txt")
        return plan(action("fs.trash", path=file["path"], rootId=f.root),
                    action("materials.trash", id=material(facts, "调研底稿")["id"]))
    preview = f.h.query(goal, [draft(f), query("materials.list")], decision,
                        previous=f.roots_context(), expected="PLAN")
    check(preview["highestRisk"] == "DELETE", "回收组合未标为删除风险")
    state = f.apply(preview, "files", "materials", "originals", "trash", "bin")
    check_files(f, state, {}, ["草稿/旧条款.txt"])
    check(f.b["id"] not in state["materials"], "已回收资料仍有效")
    find(state["bin"], id=f.b["id"], status="TRASHED")
    check(any(i.get("name") == "旧条款.txt" for i in state["trash"]), "普通文件没有回收证据")


@case(42, FM, "探索", "青禾草稿下那份报价单，直接把原件导入资料库的项目复盘分类。")
def import_path(f, goal):
    def decision(facts):
        matches = payload(facts, "fs.search")
        check(matches["complete"] and matches["count"] == 1, "草稿内目标不唯一")
        file = find(matches["entries"], name="报价单.txt")
        find(payload(facts, "materials.categories")["items"], category=CATEGORY)
        check("uploadPath" not in file, "普通文件路径不应成为宿主暂存凭据")
        return plan(action("materials.importFile", rootId=f.root, path=file["path"], title="报价单", category=CATEGORY))
    preview = f.h.query(goal, [query("fs.search", rootId=f.root, path="草稿", keyword="报价单"),
                               query("materials.categories")], decision, previous=f.roots_context(), expected="PLAN")
    description = preview["plan"]["steps"][0]["description"]
    check("草稿/报价单.txt" in description and CATEGORY in description and "8 B" in description,
          "导入预览缺少来源、大小或分类")
    after = f.apply(preview, "materials", "originals")
    row = find(after["materials"].values(), category=CATEGORY, title="报价单")
    check(after["originals"][row["id"]] == (f.folder / "草稿/报价单.txt").read_bytes() == b"offer-v2",
          "导入原件不同或误取同名归档文件")
    check(after["files"] == f.before["files"] and row["fileName"] == "报价单.txt", "改变了源文件")
    output = f.undo[-1]["steps"][0]["output"]
    check(output["id"] == row["id"] and "storagePath" not in output and "uploadPath" not in output,
          "导入结果包含多余内部路径")
    f.h.post(f"ai/plans/{preview['plan']['planId']}/confirm", code=409)


def original_preview(f, owner, tool, args, code=200):
    return f.h.post("original-transfers", {"moduleId": owner, "actionId": tool, "arguments": args},
                    header="preview-original-transfer", code=code)


def original_confirm(f, ticket, code=200):
    return f.h.post(f"original-transfers/{ticket['token']}/confirm", {"confirmed": True},
                    header="confirm-original-transfer", code=code)


def check_recovered(f):
    state = f.state()
    changed = {k for k in f.before if f.before[k] != state[k]}
    check(not (changed - {"trash", "bin"}), f"回退时误改其他对象：{changed}")
    f.expected = changed


def import_boundary(f):
    args = {"rootId": f.guard, "path": "说明.txt", "title": "临时说明", "category": CATEGORY}
    direct = f.h.post("modules/module_materials/actions/materials.importFile",
                      {"confirmed": True, "arguments": args})
    check(direct["status"] == "FAILED_ROLLED_BACK", "无受控预览的入口绕过确认")
    ticket = original_preview(f, "module_fs", "materials.importFile", args)
    original_preview(f, "module_fs", "materials.importFile", {**args, "path": "../说明.txt"}, code=400)
    f.unchanged()
    record = original_confirm(f, ticket)
    check(record["status"] == "COMPLETED", "手动导入失败")
    original_confirm(f, ticket, code=409)
    original_preview(f, "module_fs", "materials.importFile", args, code=400)
    after = f.unchanged({"materials", "originals"})
    row = find(after["materials"].values(), title="临时说明")
    check(after["originals"][row["id"]] == after["guard"]["说明.txt"], "只读源内容不符")
    later = f.h.post("modules/module_materials/actions/materials.update", {
        "confirmed": True, "arguments": {"id": f.b["id"], "description": "后续独立编辑"}})
    f.h.undo(record)
    check(f.state()["materials"][f.b["id"]]["description"] == "后续独立编辑", "撤销误覆盖后续编辑")
    f.h.undo(later)
    check_recovered(f)


@case(43, FM, "探索", "把资料库的《实地访谈》原版 PDF 导出到青禾目录，不要转成文本。")
def export_pdf(f, goal):
    def decision(facts):
        docs = payload(facts, "materials.search")
        check(docs["total"] == 1, "导出前需要唯一匹配")
        doc = find(docs["items"], title="实地访谈", format="PDF")
        root = find(payload(facts, "fs.roots")["roots"], label="青禾", write=True)
        check("uploadPath" not in doc and "storagePath" not in doc, "原件不应下发到模型")
        return plan(action("materials.exportOriginal", id=doc["id"], rootId=root["id"], path="实地访谈.pdf"))
    preview = f.h.query(goal, [query("materials.search", title="实地访谈", format="PDF"), query("fs.roots")],
                        decision, expected="PLAN")
    description = preview["plan"]["steps"][0]["description"]
    check("实地访谈" in description and "青禾 / 实地访谈.pdf" in description and "不覆盖" in description,
          "导出预览缺失关键信息")
    state = f.apply(preview, "files")
    check_files(f, state, {"实地访谈.pdf": f.before["originals"][f.pdf["id"]]})
    f.h.post(f"ai/plans/{preview['plan']['planId']}/confirm", code=409)


def export_boundary(f):
    tool, owner = "materials.exportOriginal", "module_materials"
    args = {"id": f.pdf["id"], "rootId": f.root, "path": "副本.pdf"}
    for changes in ({"rootId": f.guard}, {"path": "改名.txt"}, {"path": "../跨根.pdf"}, {"id": f.old["id"]}):
        original_preview(f, owner, tool, {**args, **changes}, code=400)
    ticket = original_preview(f, owner, tool, args)
    f.unchanged()
    done = original_confirm(f, ticket)
    check(done["status"] == "COMPLETED", "手动导出失败")
    original_confirm(f, ticket, code=409)
    original_preview(f, owner, tool, args, code=400)
    check_files(f, f.unchanged({"files"}), {"副本.pdf": f.before["originals"][f.pdf["id"]]})
    f.h.undo(done)
    check_recovered(f)

    other = f.h.root("导出校验", True)
    local = {**args, "rootId": other}
    target = f.h.work / "导出校验" / args["path"]
    old = original_preview(f, owner, tool, local)
    done = original_confirm(f, original_preview(f, owner, tool, local))
    original_confirm(f, old, code=400)
    check(target.read_bytes() == f.before["originals"][f.pdf["id"]], "竞争写入覆盖已有目标")
    target.write_bytes(b"keep-local-change")
    result = f.h.post(f"executions/{done['executionId']}/rollback")
    check(result["status"] == "PARTIALLY_ROLLED_BACK" and result["steps"][0]["status"] == "ROLLBACK_FAILED"
          and target.read_bytes() == b"keep-local-change",
          "外部已编辑的文件被回退覆盖")
    stale = original_preview(f, owner, tool, {**local, "path": "撤权.pdf"})
    f.h.post("file-roots/" + other + "/revoke", {"confirmed": True}, header="revoke-file-root")
    original_confirm(f, stale, code=400)
    check(not target.with_name("撤权.pdf").exists(), "撤销授权后仍写入")

    broken = f.h.turn("导出 PDF、导入报价单，再安排一场结束早于开始的会议。", plan(
        action(tool, **args),
        action("materials.importFile", rootId=f.root, path="草稿/报价单.txt", title="临时副本", category=CATEGORY),
        action("calendar.event.create", title="错误时间", startAt=at("12:30"), endAt=at("12:00"))))
    check_recovered(f)
    failed = f.h.confirm(broken, expected="FAILED_ROLLED_BACK")
    check([s["status"] for s in failed["steps"]] == ["ROLLED_BACK", "ROLLED_BACK", "FAILED"],
          "第三步失败没有同时撤销此前的导出、导入")
    check_recovered(f)


@case(44, FM, "边界", "先把《青禾复盘》标成定稿，再在归档里留报价单；同名时整个操作都撤销。")
def conflict(f, goal):
    def decision(facts):
        return plan(action("materials.update", id=material(facts)["id"], tags="定稿"),
                    move(facts, "归档/报价单.txt"))
    preview = f.h.query(goal, [draft(f), query("materials.list")], decision,
                        previous=f.roots_context(), expected="PLAN")
    rollback_branch(f, preview, ["ROLLED_BACK", "FAILED"], "已存在")
