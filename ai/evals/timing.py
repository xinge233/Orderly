"""只为串行评测采样，不修改正式服务的调用、日志或诊断配置。"""

from contextlib import contextmanager
from dataclasses import asdict
from time import monotonic

from orderly_ai.model_diagnostics import HTTP_PHASES, ModelDiagnostics
from orderly_ai.model_stream import ModelStreamMetrics
from orderly_ai.provider import CompletionMetrics, OpenAICompatibleProvider


def _count(value, limit=999_999_999):
    return value if limit is not None and type(value) is int and 0 <= value <= limit else None


class _EvaluationMetrics(CompletionMetrics):
    """保留单次响应的数值，沿用父类的整例累计口径，不保留上游原文。"""

    attempt: dict | None = None

    def observe(self, root):
        super().observe(root)
        usage = root.get("usage")
        if not isinstance(usage, dict):
            return
        prompt = _count(usage.get("prompt_tokens"))
        hit = _count(usage.get("prompt_cache_hit_tokens"), prompt)
        miss = _count(usage.get("prompt_cache_miss_tokens"), prompt)
        if hit is not None and miss is not None and hit + miss != prompt:
            hit = miss = None
        # 仅复用现有用量解析，不启用流式请求，不按正文长度估算推理量。
        output = ModelStreamMetrics()
        output.observe(root)
        self.attempt = {
            "prompt_tokens": prompt, "prompt_cache_hit_tokens": hit, "prompt_cache_miss_tokens": miss,
            "completion_tokens": output.completion_tokens, "reasoning_tokens": output.reasoning_tokens,
        }


class _TimingTrace(ModelDiagnostics):
    """复用传输分段，但不生成服务日志，不导出请求头、标识符或响应。"""

    def log(self, outcome, error_type=None):
        pass

    def end(self):
        # HTTPS 代理可能有两次 TLS 握手，累计实际完成的阶段。
        previous = self.phases.get(self.stage, 0)
        super().end()
        self.phases[self.stage] += previous

    def durations(self):
        stages = ("tcp_connect", "proxy_tunnel", "tls", *HTTP_PHASES.values())
        # 响应头到达并不代表首个 token 已生成。未观察到连接事件也不等于已复用。
        return {**{stage: self.phases.get(stage) for stage in stages}, "ttft": None}


class EvaluationProvider(OpenAICompatibleProvider):
    """每个用例单独统计；每轮含初次生成及该轮可能发生的格式修复。"""

    def __init__(self, **options):
        super().__init__(**options)
        self.begin_case()

    def begin_case(self):
        self.metrics = _EvaluationMetrics()
        self.turns = []
        self._attempts = []

    @contextmanager
    def measure(self, name):
        before = asdict(self.metrics)
        self._attempts = []
        started = monotonic()
        try:
            yield
        finally:
            elapsed = monotonic() - started
            delta = {k: v - before[k] for k, v in asdict(self.metrics).items()}
            if not delta["calls"] or delta["calls"] != delta["usage_samples"]:
                delta["prompt_tokens"] = delta["completion_tokens"] = None
            self.turns.append({
                "turn": name, "total_seconds": round(elapsed, 6),
                "repairs": max(0, delta["calls"] - 1),
                "transport_ms": [timings for timings, _ in self._attempts],
                "usage_by_attempt": [usage for _, usage in self._attempts], **delta,
            })

    async def complete(self, config, system_prompt, messages, timeout_seconds=None, *, diagnostics=None):
        if diagnostics is not None:
            return await super().complete(
                config, system_prompt, messages, timeout_seconds, diagnostics=diagnostics,
            )
        trace = _TimingTrace("eval")
        self.metrics.attempt = None
        try:
            return await super().complete(
                config, system_prompt, messages, timeout_seconds, diagnostics=trace,
            )
        finally:
            self._attempts.append((trace.durations(), self.metrics.attempt))
