"""离线验收基础设施：仅替换模型传输层，启动真实 FastAPI 和独立 Java 宿主。

不接受任意目标地址、用户目录或模型参数。所有服务只监听回环地址，数据放在
本次创建的临时目录。只用进程内脚本替身；缺少下一条决策会失败，不回退到联网。
"""
from __future__ import annotations

from collections import deque
from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep
from uuid import uuid4

import httpx
import uvicorn

from orderly_ai.app import create_app
from orderly_ai.models import SettingsPutRequest

REPO = Path(__file__).resolve().parents[2]
NOW = datetime.fromisoformat("2099-12-31T10:00:00+08:00")


def check(ok, reason):
    if not ok:
        raise AssertionError(reason)


class ScriptedProvider:
    """按序消费固定决策；续聊按实际返回的查询结果派生动作，不提前编造对象标识。"""

    def __init__(self):
        self.steps = deque()
        self.calls = 0
        self.history = []
        self.error = None

    async def complete(self, config, system_prompt, messages, timeout_seconds=None):
        self.calls += 1
        self.history = messages
        try:
            check(self.steps, "替身收到额外调用（可能发生格式修复）")
            expected, reply = self.steps.popleft()
            content = messages[-1]["content"]
            if expected is not None:
                check(content == expected, "用户目标未原样到达模型")
                result = reply(system_prompt) if callable(reply) else reply
            else:
                facts = json.loads(content.strip().splitlines()[-1])
                check(isinstance(facts, list) and facts, "缺少宿主查询结果")
                result = reply(facts)
            return json.dumps(result, ensure_ascii=False)
        except Exception as exc:
            self.error = exc
            # 测试侧检查 error；不让替身异常触发网络调用或掩盖真正的断言。
            return '{"kind":"QUESTION","message":"测试停止","question":{"prompt":"测试停止","options":[]}}'


def child_environment(token, work):
    allowed = {"SYSTEMROOT", "WINDIR", "JAVA_HOME", "PATH", "COMSPEC", "PATHEXT", "SYSTEMDRIVE"}
    return {**{key: val for key, val in os.environ.items() if key.upper() in allowed},
            "TEMP": str(work), "TMP": str(work), "USERPROFILE": str(work),
            "ORDERLY_AI_IPC_TOKEN": token}


@contextmanager
def offline_host():
    jars = [p for p in (REPO / "app/host/target").glob("orderly-host-*.jar")
            if not p.name.endswith(("-launcher.jar", "-sources.jar", "-tests.jar"))]
    check(len(jars) == 1, "请先离线构建唯一的宿主 JAR")
    java_home = os.environ.get("JAVA_HOME")
    java = str(Path(java_home) / "bin/java") if java_home else shutil.which("java")
    check(java, "需要 JDK 21")
    token = secrets.token_urlsafe(32)
    provider = ScriptedProvider()
    app = create_app(ipc_token=token, provider=provider, local_now=lambda: NOW)
    app.state.ai_service.put_settings(SettingsPutRequest(mode="DEEPSEEK", apiKey="offline-fixture"))
    with TemporaryDirectory(prefix="orderly-offline-") as temp, socket.socket() as sock:
        work = Path(temp)
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False, ws="none"))
        thread = Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            with (work / "host.log").open("w+b") as log:
                process = subprocess.Popen([
                    java, "-Duser.home=" + temp, "-Duser.timezone=Asia/Shanghai",
                    "-Dfile.encoding=UTF-8", "-jar", str(jars[0]),
                    "--server.address=127.0.0.1", "--server.port=0",
                    "--orderly.data-dir=" + str(work / "data"),
                    "--orderly.modules-dir=" + str(REPO / "target/orderly-modules"),
                    "--orderly.themes-dir=" + str(REPO / "themes"),
                    "--orderly.module-source-dir=" + str(REPO / "Module"),
                    f"--orderly.ai-service.url=http://127.0.0.1:{port}",
                ], env=child_environment(token, work), cwd=work, stdout=log,
                    stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                try:
                    deadline = monotonic() + 100
                    while True:
                        output = (work / "host.log").read_text(encoding="utf-8", errors="replace")
                        match = re.search(r"Tomcat started on port (\d+)", output)
                        if match and server.started:
                            break
                        if process.poll() is not None or monotonic() >= deadline:
                            raise RuntimeError("隔离宿主启动失败：" + output[-1400:].replace(token, "***"))
                        sleep(.15)
                    base = f"http://127.0.0.1:{match.group(1)}/api/"
                    with httpx.Client(base_url=base, trust_env=False, timeout=30) as client:
                        host = Host(work, provider, client)
                        check(host.get("health").get("aiConfigured"), "本地替身未就绪")
                        check(process.poll() is None, "隔离宿主已退出")
                        yield host
                finally:
                    if process.poll() is None:
                        process.terminate()
                    try:
                        process.wait(timeout=12)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
        finally:
            server.should_exit = True
            thread.join(timeout=8)
            check(not thread.is_alive(), "离线替身退出超时")


def module(tool):
    return "module_" + tool.split(".")[0]


def query(tool, **args):
    return {"moduleId": module(tool), "queryId": tool, "arguments": args}


def action(tool, **args):
    return {"moduleId": module(tool), "actionId": tool, "arguments": args}


def plan(*actions):
    return {"kind": "PLAN", "message": "待核对后执行", "actions": list(actions)}


def ask(prompt, *options):
    return {"kind": "QUESTION", "message": prompt,
            "question": {"prompt": prompt, "options": list(options)}}


def view(row, field, title, source=1):
    return {"kind": "VIEW", "message": title, "view": {
        "sourceQuery": source, "layout": "list", "title": title, "rowPath": row,
        "fields": [{"key": field, "label": "结果", "format": "text"}] if field else [],
        "emptyText": "没有匹配项"}}


def payload(facts, tool, number=0):
    group = [q for q in facts if q["queryId"] == tool]
    check(len(group) > number, f"未回传 {tool} 结果")
    item = group[number]
    check(item["status"] == "OK", f"{tool} 查询状态 {item['status']}")
    return item["payload"]


class Host:
    def __init__(self, work, provider, client):
        self.work = work
        self.provider = provider
        self.client = client
        self.turns = self.confirms = 0
        self.elapsed = 0.0
        self.first_ms = None

    def request(self, method, path, *, code=200, **kwargs):
        response = self.client.request(method, path, **kwargs)
        check(response.status_code == code,
              f"{method} {path}: HTTP {response.status_code} {response.text[:300]}")
        return response.json()

    def get(self, route, **params):
        return self.request("GET", route, params=params)

    def post(self, path, data=None, *, code=200, header=None):
        return self.request("POST", path, json=data, code=code,
                            headers={"X-Orderly-Action": header} if header else {})

    def read(self, tool, **args):
        return self.get(f"modules/{module(tool)}/query/{tool}", **args)

    def seed(self, tool, **args):
        result = self.post(f"modules/{module(tool)}/actions/{tool}",
                           {"confirmed": True, "arguments": args})
        check(result["status"] == "COMPLETED", f"建立合成数据失败：{tool} {result['status']}")
        return result["steps"][0]["output"]

    def root(self, label, writable):
        folder = self.work / label
        folder.mkdir()
        answer = self.post("file-roots", {
            "confirmed": True, "path": str(folder), "label": label,
            "allowWrite": writable, "allowDelete": writable,
        }, header="authorize-file-root")
        return answer["root"]["id"]

    def turn(self, goal, reply, *, follow=None, previous=None, expected="PLAN", request_id=None):
        p = self.provider
        check(not p.steps, "上个场景替身响应未消费完")
        p.steps.append((goal, reply))
        if follow is not None:
            p.steps.append((None, follow))
        body = {"goal": goal, "clientRequestId": request_id or uuid4().hex}
        if previous:
            body["conversationId"] = previous["conversationId"]
        start = monotonic()
        try:
            result = self.post("ai/turns", body)
        finally:
            duration = (monotonic() - start) * 1000
            self.elapsed += duration
            if self.first_ms is None:
                self.first_ms = round(duration)
            self.turns += 1
            if p.error:
                raise p.error
        check(not p.steps, "未收到应有的查询续聊")
        check(result["kind"] == expected, f"期望 {expected}，实际 {result['kind']}：{result['message']}")
        if previous:
            check(result["conversationId"] == previous["conversationId"], "追问未沿用原会话")
        check(not result.get("execution"), "预览或只读查询产生执行")
        if expected != "PLAN":
            check(not result.get("plan"), "不应附加执行计划")
        else:
            check(result["plan"]["status"] == "PREVIEW", "缺少计划预览")
        return result

    def query(self, goal, queries, follow, *, expected="VIEW", **kwargs):
        decision = {"kind": "QUERY", "message": "核实当前信息", "queries": queries}
        result = self.turn(goal, decision, follow=follow, expected=expected, **kwargs)
        check([r["queryId"] for r in result["queryResults"]] == [q["queryId"] for q in queries],
              "查询结果与请求不对应")
        return result

    def confirm(self, preview, *, expected="COMPLETED"):
        self.confirms += 1
        start = monotonic()
        result = self.post(f"ai/plans/{preview['plan']['planId']}/confirm")
        self.elapsed += (monotonic() - start) * 1000
        check(result["status"] == expected,
              f"确认后状态 {result['status']}，期望 {expected}: {result['steps'][-1].get('message')}")
        recorded = self.get("executions/" + result["executionId"])
        check(recorded["status"] == expected, "执行历史与返回状态不符")
        return result

    def undo(self, execution):
        result = self.post(f"executions/{execution['executionId']}/rollback")
        check(result["status"] == "ROLLED_BACK", "回滚失败")
