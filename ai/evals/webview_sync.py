"""可选的 #56 Windows 真窗口验收：只启动隔离客户端和检查业务结果，不合成任何桌面输入。"""
from __future__ import annotations

from argparse import ArgumentParser
import os
import subprocess
from time import monotonic, sleep

from .workflow_fixtures import CATEGORY, Fixture, MEETING, at
from .workflow_host import REPO, check, child_environment, offline_host
from .workflow_pairs import current_rule
from .workflow_triple import check_archive, reschedule


def watch(f, shell, key, path):
    deadline = monotonic() + 300
    tickets, records = [], []
    original = None
    doc = None
    while monotonic() < deadline:
        check(shell.poll() is None, "测试窗口提前退出；未完成不算通过")
        rule = current_rule(f, key)
        check(rule["status"] != "BLOCKED", "观测被暂停：" + rule["note"])
        ticket = rule.get("plan")
        if ticket and ticket["id"] not in tickets:
            check(len(records) == len(tickets) < 2, "票据已更换，请重新验收")
            start = "13:45" if not records else "15:00"
            check(start in ticket["summary"] and path in ticket["summary"]
                  and len(ticket["steps"]) == 2, "预览未准确展示两份归档")
            if not records:
                f.unchanged({"rules"})
            else:
                state = f.unchanged({"rules", "events", "materials", "originals", "files"})
                check(all(state[k] == original[k] for k in ("files", "materials", "originals")),
                      "第二次确认前已改动归档")
            tickets.append(ticket["id"])
            print("PENDING", start, "确认前无业务副作用", flush=True)
        receipt = rule.get("executionId")
        if receipt and receipt not in records and rule["status"] in {"WATCHING", "PAUSED"}:
            check(len(records) + 1 == len(tickets), "未独立观察到确认前状态")
            record = f.h.get("executions/" + receipt)
            check(record["status"] == "COMPLETED" and len(record["steps"]) == 2, "两步归档未成功")
            records.append(receipt)
            if len(records) == 1:
                original = f.unchanged({"rules", "materials", "originals", "files"})
                doc = check_archive(f, original, path, "13:45", "14:15")
                reschedule(f)  # 模拟来源日程发生改期；不得代替窗口启用或确认。
                print("CREATED 原件一致；夹具已将来源改到 15:00，请刷新或立即检查。", flush=True)
            else:
                updated = f.state()
                revised = check_archive(f, updated, path, "15:00", "15:30")
                check(revised["id"] == doc["id"] and revised["updatedAt"] != doc["updatedAt"]
                      and updated["events"][f.am["id"]] == f.am, "同名误改或未复用资料 ID")
                check(len(updated["trash"]) > len(original["trash"]), "未保留归档旧版")
                print("UPDATED 文件与资料一致、同 ID、旧版在回收站。请在窗口暂停规则。", flush=True)
        if len(records) == 2 and rule["status"] == "PAUSED":
            check(not rule["enabled"] and "plan" not in rule, "暂停后仍有待执行票据")
            check(f.h.provider.calls == 0, "不应调用模型")
            print("PASS 启用、首次确认、改期再确认、暂停；两次回读通过；无模型调用。", flush=True)
            return
        sleep(.25)
    raise TimeoutError("测试窗口超过 5 分钟，未完成不算通过")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--open-isolated", action="store_true", required=True, help="仅打开本次测试的 WebView2")
    parser.parse_args()
    exe = REPO / "target/desktop-webview2/OrderlyWebView2Host.exe"
    check(os.name == "nt" and exe.is_file(), "需要 Windows 和本工作树已构建的桌面宿主")
    with offline_host() as host:
        f = Fixture(host, reminders=False)
        f.begin()
        path = "验收专用.md"
        key = host.seed("calendar.rule.sync", eventId=f.pm["id"], eventTitle=MEETING, startAt=at("13:45"),
                        rootId=f.root, path=path, category=CATEGORY)["ruleId"]
        rule = current_rule(f, key)
        check(not rule["enabled"] and rule["status"] == "DISABLED", "规则未默认关闭")
        f.unchanged({"rules"})
        data = host.work / "desktop-test"
        data.mkdir()
        env = child_environment("", host.work)
        env.pop("ORDERLY_AI_IPC_TOKEN")
        env.update({"APPDATA": str(data), "LOCALAPPDATA": str(data)})
        shell = subprocess.Popen([str(exe), "--url", str(host.client.base_url.join("/")),
                                  "--data-root", str(data), "--mode", "test"],
                                 cwd=host.work, env=env, stdin=subprocess.DEVNULL)
        try:
            print("READY", shell.pid, "日程 → 联动规则 → 启用 → 确认这次 → 立即检查 → 再确认 → 暂停", flush=True)
            watch(f, shell, key, path)
        finally:
            if shell.poll() is None:
                shell.terminate()
            shell.wait(timeout=12)
            sleep(2)  # 等待独立 WebView2 配置目录的文件句柄释放。
    print("CLEAN 已关闭本次宿主和隔离桌面，临时数据已回收。", flush=True)


if __name__ == "__main__":
    main()
