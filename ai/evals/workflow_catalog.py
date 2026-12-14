"""独立目标注册表。同一请求的复问、重试、故障分支不扩充样本数。"""
from .workflow_host import check

CASES = {}
TRIPLE = "日程+文件+资料"


def case(number, scope, kind, goal):
    def register(task):
        check(number not in CASES, "验收编号重复")
        CASES[number] = (scope, kind, goal, task)
        return task
    return register
