"""独立 Java/FastAPI + 本地 Chromium 的聊天/任务验收。无真实模型调用。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess

from evals import workflow_host as wh


class FixtureProvider:
    def __init__(self):
        self.root_id = ""
        self.calls = []

    async def complete(self, config, system_prompt, messages, timeout_seconds=None):
        text = messages[-1]["content"]
        self.calls.append(text)
        if text.startswith("合成聊天 "):
            result = {"reply": "合成普通聊天答复"}
        elif text.startswith("合成查草稿 "):
            result = {"kind": "QUESTION", "message": "合成选择",
                      "question": {"prompt": "合成选择", "options": ["合成甲", "合成乙"]}}
        elif text == "合成甲":
            assert any(m.get("content", "").startswith("合成查草稿 ") for m in messages)
            result = {"kind": "QUERY", "message": "读取合成工作区",
                      "queries": [wh.query("fs.list", rootId=self.root_id)]}
        elif '"queryId":"fs.list"' in text:
            facts = json.loads(text.strip().splitlines()[-1])
            assert facts[0]["status"] == "OK"
            assert [e["name"] for e in facts[0]["payload"]["entries"]] == ["占位.txt"]
            result = {"kind": "VIEW", "message": "合成查询结果", "view": {
                "sourceQuery": 1, "layout": "text", "title": "合成查询结果",
                "fields": [{"key": "count", "label": "条目数", "format": "number"}]}}
        elif match := re.fullmatch(r"合成(取消|写入|失败) (home|dock)", text):
            kind, surface = match.groups()
            path = {"取消": f"未执行-{surface}", "写入": f"合成完成-{surface}",
                    "失败": f"占位.txt/不能建立-{surface}"}[kind]
            result = wh.plan(wh.action("fs.mkdir", rootId=self.root_id, path=path))
        else:
            raise AssertionError("fixture received an unexpected model request")
        return json.dumps(result, ensure_ascii=False)


def run():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--browser", type=Path, required=True, help="本机安装的 Edge 或 Chromium")
    ap.add_argument("--screenshots", type=Path, help="仅将测试截图写入指定目录")
    options = ap.parse_args()
    assert options.browser.is_file()
    assert options.screenshots is None or options.screenshots.is_dir()

    def wrap(**kwargs):
        kwargs["provider"] = fixture
        return original(**kwargs)

    fixture = FixtureProvider()
    original = wh.create_app
    wh.create_app = wrap
    try:
        with wh.offline_host() as host:
            host.request("PUT", "system/features/ai-chat", json={"enabled": True})
            host.request("PUT", "system/features/ai-plan", json={"enabled": True})
            workspace = host.work / "synthetic"
            workspace.mkdir()
            sentinel = workspace / "占位.txt"
            sentinel.write_bytes(b"unchanged")
            fixture.root_id = host.post("file-roots", {
                "confirmed": True, "path": str(workspace), "label": "合成工作区",
                "allowWrite": True, "allowDelete": False,
            }, header="authorize-file-root")["root"]["id"]
            args = ["node", str(wh.REPO / "app/frontend/tests/ai-chat-task.browser.mjs"),
                    str(host.client.base_url).removesuffix("/api/") + "/",
                    fixture.root_id, str(options.browser)]
            if options.screenshots:
                args.append(str(options.screenshots))
            # Edge requires Windows shell-folder environment even with a fresh profile.
            # Forward core OS bootstrap variables, never model/API credentials.
            allowed = {
                "SYSTEMROOT", "WINDIR", "PATH", "COMSPEC", "PATHEXT", "SYSTEMDRIVE",
                "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA",
                "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
                "USERPROFILE", "LOCALAPPDATA", "APPDATA", "USERDOMAIN", "USERNAME",
                "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
            }
            env = {key: val for key, val in os.environ.items() if key.upper() in allowed}
            # Playwright creates a unique --user-data-dir inside this temporary directory.
            env.update({key: str(host.work) for key in ("HOME", "TMP", "TEMP", "TMPDIR")})
            subprocess.run(args, env=env, cwd=wh.REPO, stdin=subprocess.DEVNULL, check=True, timeout=150)
            assert [p.name for p in workspace.iterdir()] == [sentinel.name]
            assert sentinel.read_bytes() == b"unchanged"
            assert len(fixture.calls) == 14, len(fixture.calls)
    finally:
        wh.create_app = original


if __name__ == "__main__":
    run()
