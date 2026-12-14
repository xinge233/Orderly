"""青禾合成业务夹具和独立回读。只对 offline_host 本次创建的临时实例生效。"""
from __future__ import annotations

import json
from pathlib import Path

from .workflow_host import action, check, payload, plan, query, view

CATEGORY = "项目复盘"
MEETING = "青禾评审"
GOAL = "把明天下午那场青禾评审存成青禾下的评审.md，资料库项目复盘也留一份。"


def at(clock):
    return "2100-01-01T" + clock + ":00+08:00"


def agenda(start="00:00", end="23:59"):
    return query("calendar.agenda", **{"from": at(start), "to": at(end)})


def pdf_fixture():
    """最小单页 PDF，关键字只出现在正文，不伪装成改了扩展名的文本文件。"""
    stream = ("BT /F 12 Tf 20 180 Td <" + "海棠路".encode("utf-16-be").hex() + "> Tj ET").encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R "
        b"/Resources << /Font << /F 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H "
        b"/DescendantFonts [6 0 R] >>",
        b"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light "
        # Type0/CIDFont 必须指定 FontDescriptor，缺少时 PDFBox 无法可靠解析中文文字层。
        b"/FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 4 "
        b"/FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 "
        b"/CapHeight 737 /StemV 58 >> /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>",
    ]
    data = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data += b"%d 0 obj\n" % i + obj + b"\nendobj\n"
    pos = len(data)
    data += b"xref\n0 7\n0000000000 65535 f \n"
    data += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    return data + b"trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % pos


def find(items, **attributes):
    matches = [item for item in items if all(item.get(k) == v for k, v in attributes.items())]
    check(len(matches) == 1, f"需要唯一匹配 {attributes}，实际 {len(matches)} 项")
    return matches[0]


def effective(facts):
    return [item for item in payload(facts, "calendar.agenda")["items"]
            if item["kind"] == "EVENT" and item["status"] == "SCHEDULED"]


def archive(item):
    return action("materials.createCalendarMarkdown", title=item["title"],
                  startAt=item["at"], endAt=item["endAt"], category=CATEGORY)


def note(items):
    return "\n".join(f"{item['title']} {item['at'][11:16]}–{item['endAt'][11:16]}" for item in items)


def write_to_root(facts, path, content):
    root = find(payload(facts, "fs.roots")["roots"], label="青禾", write=True)
    return action("fs.write", path=path, rootId=root["id"], content=content, overwrite=False)


def dual(facts):
    event = find(effective(facts), title=MEETING, at=at("13:45"))
    find(payload(facts, "materials.categories")["items"], category=CATEGORY)
    return plan(write_to_root(facts, "评审.md", note([event])), archive(event))


def directory_state(root: Path):
    return {p.relative_to(root).as_posix(): None if p.is_dir() else p.read_bytes()
            for p in root.rglob("*")}


class Fixture:
    """初态包含同名、取消项、待办、小文件、正文检索陷阱、两个回收站和只读根。"""

    def __init__(self, host, *, reminders=True):
        self.h = host
        self.root = host.root("青禾", True)
        self.guard = host.root("橱窗", False)
        self.folder = host.work / "青禾"
        self.workspace = host.work / "data/workspace"
        for path in ["草稿", "归档", "旧稿/甲/乙/丙", "样本"]:
            (self.folder / path).mkdir(parents=True)
        (host.work / "橱窗/说明.txt").write_text("只读哨兵", encoding="utf-8")
        (self.folder / "草稿/报价单.txt").write_bytes(b"offer-v2")
        (self.folder / "草稿/旧条款.txt").write_bytes(b"unchanged")
        (self.folder / "归档/报价单.txt").write_bytes(b"offer-v1")
        (self.folder / "旧稿/甲/乙/丙/蓝鲸.txt").write_bytes(b"x")
        for n in range(12):
            (self.folder / f"样本/{n:02}.txt").write_bytes(bytes([n]) * ((n + 1) * 128))
        (self.folder / "存档报价单.txt").write_bytes(b"archived")
        self.trash = host.seed("fs.trash", rootId=self.root, path="存档报价单.txt")["trashEntry"]
        self.am = host.seed("calendar.event.create", title=MEETING,
                            startAt=at("09:30"), endAt=at("10:30"))["event"]
        self.pm = host.seed("calendar.event.create", title=MEETING,
                            startAt=at("13:45"), endAt=at("14:15"),
                            **({"reminderEnabled": True, "reminderOffsetMinutes": 20} if reminders else {}))["event"]
        cancelled = host.seed("calendar.event.create", title="已取消的评审", startAt=at("14:00"),
                              endAt=at("15:30"))["event"]
        host.seed("calendar.event.cancel", eventId=cancelled["id"])
        self.todo = host.seed("calendar.todo.create", title="提交纪要", category="工作",
                              annotation="归档前复核", dueAt=at("16:00"))["item"]
        self.a = self.material("青禾复盘")
        self.b = self.material("调研底稿")
        old = self.material("报价单")
        self.old = old
        host.seed("materials.trash", id=old["id"])
        data = {"confirmed": True, "arguments": {
            "title": "实地访谈", "category": CATEGORY, "fileName": "notes.pdf",
            "uploadPath": "uploads/interview.pdf", "contentType": "application/pdf",
        }}
        result = host.request("POST", "modules/module_materials/actions/materials.import/upload",
                              files={"request": (None, json.dumps(data), "application/json"),
                                     "file": ("notes.pdf", pdf_fixture(), "application/pdf")})
        check(result["status"] == "COMPLETED", "PDF 未导入")
        self.pdf = result["steps"][0]["output"]["item"]
        check(self.content(self.pdf) == pdf_fixture(), "PDF 导入后内容不同")
        check(host.get("system/features")["aiPlanEnabled"], "缺少 AI 计划默认开关")

    def material(self, title):
        return self.h.seed("materials.createCalendarMarkdown", title=title,
                           startAt=at("08:00"), endAt=at("08:30"), category=CATEGORY)["item"]

    def content(self, item):
        base = self.workspace / "modules/module_materials"
        file = (base / item["storagePath"]).resolve()
        check(file.is_relative_to(base.resolve()), "资料越过隔离目录")
        return file.read_bytes()

    def state(self):
        def records(tool):
            return {i["id"]: i for i in self.h.read(tool)["items"]}

        materials = records("materials.list")
        return {"events": records("calendar.list"), "todos": records("calendar.todo.list"),
                "spaces": self.h.read("calendar.space.list"), "materials": materials,
                "series": records("calendar.series.list"),
                "rules": {i["id"]: i for i in self.h.get("local-rules/module_calendar")["items"]},
                "links": {i["id"]: i for i in self.h.read("calendar.material.links", eventId=self.am["id"])["items"]},
                "originals": {key: self.content(i) for key, i in materials.items()},
                "relations": records("materials.relations"), "files": directory_state(self.folder),
                "guard": directory_state(self.h.work / "橱窗"),
                "trash": self.h.read("fs.trash")["entries"],
                "bin": self.h.read("materials.trash.list")["items"]}

    def begin(self):
        self.before = self.state()
        self.expected = set()
        self.undo = []
        self.h.turns = self.h.confirms = 0
        self.h.elapsed = 0.0
        self.h.first_ms = None
        self.context = False

    def unchanged(self, allowed=()):
        after = self.state()
        changed = {k for k in self.before if after[k] != self.before[k]}
        check(changed == set(allowed), f"意外状态变化：{changed}，允许且要求 {set(allowed)}")
        return after

    def apply(self, preview, *effects):
        self.unchanged()
        self.expected = set(effects)
        execution = self.h.confirm(preview)
        self.undo.append(execution)
        after = self.unchanged(self.expected)
        for name in ("events", "todos", "materials", "relations", "originals"):
            if name in effects:
                check(len(set(after[name]) ^ set(self.before[name])) <= len(preview["plan"]["steps"]),
                      f"{name} 变更超量")
        return after

    def finish(self):
        self.unchanged(self.expected)
        for record in reversed(self.undo):
            self.h.undo(record)
        after = self.state()
        # 回滚新建/覆盖可能增加回收站证据，不将它们误判为残留的有效对象。
        differences = {k for k in self.before if self.before[k] != after[k]} - {"trash", "bin"}
        check(not differences, f"回滚后仍有差异：{differences}")

    def roots_context(self):
        """需要先知道授权根 ID 的目录查询，明示该轮上下文，不假称无上下文单轮完成。"""
        self.context = True
        response = self.h.query("先列出已授权的目录。", [query("fs.roots")],
                                lambda facts: view("roots", "label", "授权目录"))
        roots = payload(response["queryResults"], "fs.roots")["roots"]
        check(find(roots, label="青禾")["id"] == self.root, "目录上下文不正确")
        return response

    def double_preview(self, goal=GOAL, *, previous=None):
        return self.h.query(goal, [agenda(), query("fs.roots"), query("materials.categories")],
                            dual, previous=previous, expected="PLAN")

    def verify_archive(self, after, clocks):
        added = after["materials"].keys() - self.before["materials"].keys()
        check(len(added) == len(clocks), "生成资料数量不符")
        bodies = []
        for key in added:
            item = after["materials"][key]
            check((item["title"], item["format"], item["category"]) == (MEETING, "MD", CATEGORY),
                  "新资料标题、格式或分类不符")
            bodies.append(after["originals"][key].decode())
        expected = [f"# {MEETING}\n\n- 开始：2100-01-01T{start}+08:00\n"
                    f"- 结束：2100-01-01T{end}+08:00\n- 分类：{CATEGORY}\n" for start, end in clocks]
        check(sorted(bodies) == sorted(expected), "资料正文不符，可能混入已取消事件、待办或重复项")
