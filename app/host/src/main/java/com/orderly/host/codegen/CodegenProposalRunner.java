package com.orderly.host.codegen;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.ai.AiServiceClient;
import com.orderly.host.api.ApiException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.BufferedInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.regex.Pattern;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.security.GeneralSecurityException;

/**
 * Runs the system module's own Python proposal builder as a bounded child process.
 *
 * <p>The module owns prompts and output normalization. This runner only passes the
 * current text snapshot, loopback AI service address and a stream-only IPC token, then
 * parses the declarative result. It does not read model keys or write project files.</p>
 */
@Component
public class CodegenProposalRunner {

    private static final Logger LOGGER = LoggerFactory.getLogger(CodegenProposalRunner.class);
    private static final int MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
    private static final Duration TIMEOUT = Duration.ofSeconds(100);
    private static final Pattern USAGE_SIGNAL = Pattern.compile(
            "ORDERLY_CODEGEN_USAGE=([0-9]{1,9}),([1-9][0-9]{0,9})(?:,(live|estimated)|,([0-9]{1,9}))?");
    private static final String STAGE_PREFIX = "ORDERLY_CODEGEN_STAGE=";
    private static final String PREVIEW_PREFIX = "ORDERLY_CODEGEN_PREVIEW=";
    private static final String IPC_TOKEN = "ORDERLY_AI_IPC_TOKEN";

    private static String streamToken(String token, String diagnosticId, Map<String, Object> request) {
        if (token.isEmpty()) return "";
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(token.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            String scope = String.join("\n", "orderly:model-stream", diagnosticId,
                    Objects.toString(request.get("modelSource"), "global"),
                    Objects.toString(request.get("modelSettingsVersion"), ""));
            return HexFormat.of().formatHex(mac.doFinal(scope.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException exception) {
            throw new IllegalStateException("无法生成模型流 IPC 凭据", exception);
        }
    }

    private static final String OUTPUT_SIGNAL = "ORDERLY_CODEGEN_OUTPUT";
    private static final String HEARTBEAT_SIGNAL = "ORDERLY_CODEGEN_HEARTBEAT";
    private static final Map<String, String> STAGE_MESSAGES = Map.ofEntries(
            Map.entry("context_budget", "必要上下文和附件超过模型输入上限，请缩小目标或减少附件"),
            Map.entry("proposal_kind_invalid", "模型返回了无效的提案结果类型或原因"),
            Map.entry("proposal_step_size", "单个候选文件超过 400 KiB"),
            Map.entry("proposal_total_size", "候选文件正文总量超过 900000 字节"),
            Map.entry("attachments", "附件与目标模块上下文超过模型输入限制"),
            Map.entry("ipc_connect", "无法连接本机 AI 服务"),
            Map.entry("ipc_timeout", "等待本机 AI 服务超时"),
            Map.entry("ipc_auth", "本机 AI 服务拒绝内部请求鉴权"),
            Map.entry("ipc_validation", "本机 AI 服务拒绝生成请求格式或大小"),
            Map.entry("ipc_response", "本机 AI 服务未返回有效结果"),
            Map.entry("settings_changed", "AI 设置已变更，请重新选择模型和思考强度后提交"),
            Map.entry("model_selection_invalid", "模型或思考强度已不可用，请刷新模型列表后重新选择"),
            Map.entry("model_catalog_unavailable", "无法确认模型列表，请刷新后重新提交"),
            Map.entry("transport", "模型网络请求失败"),
            Map.entry("tcp_connect", "建立模型网络连接失败"),
            Map.entry("proxy_tunnel", "建立模型代理隧道失败"),
            Map.entry("tls", "建立模型加密连接失败"),
            Map.entry("request_headers", "发送模型请求头失败"),
            Map.entry("request_body", "发送模型请求体失败"),
            Map.entry("response_headers", "等待模型响应头失败"),
            Map.entry("response_body", "读取模型结果失败"),
            Map.entry("output_limit_invalid", "输出上限超过 DeepSeek API 的最大值 393,216 token，请在 AI 设置中调低"),
            Map.entry("output_limit_rejected", "模型服务拒绝了带有输出上限的请求，请核对模型支持的上限和参数，或留空使用默认上限"),
            Map.entry("output_truncated", "模型达到输出或上下文长度上限，未生成完整提案。可缩小需求、降低思考强度，或在 AI 设置中调整输出上限"),
            Map.entry("response_validation", "模型服务返回错误或无效结果"),
            Map.entry("first_output_timeout", "等待模型开始输出超时"),
            Map.entry("output_idle_timeout", "模型停止输出后等待超时"),
            Map.entry("proposal_json_invalid", "模型提案不是有效的 JSON 对象"),
            Map.entry("proposal_summary_missing", "模型提案缺少 summary"),
            Map.entry("proposal_module_id_missing", "模型提案缺少 moduleId"),
            Map.entry("proposal_steps_missing", "模型提案缺少 steps 文件步骤"),
            Map.entry("proposal_steps_type", "模型提案的 steps 应为数组"),
            Map.entry("proposal_steps_empty", "模型提案的 steps 为空"),
            Map.entry("proposal_steps_limit", "模型提案的 steps 超过 48 项"),
            Map.entry("proposal", "模块生成器无法生成有效提案")
    );

    private final ObjectMapper objectMapper;
    private final AiServiceClient aiService;
    private final Path script;
    private final String aiServiceUrl;

    public CodegenProposalRunner(
            ObjectMapper objectMapper,
            AiServiceClient aiService,
            @Value("${orderly.module-source-dir:Module}") String moduleSourceDirectory,
            @Value("${orderly.ai-service.url:http://127.0.0.1:18080}") String aiServiceUrl
    ) {
        this.objectMapper = objectMapper;
        this.aiService = aiService;
        this.script = Path.of(moduleSourceDirectory)
                .toAbsolutePath()
                .normalize()
                .resolve("module_system_codegen")
                .resolve("ai")
                .resolve("codegen_agent.py");
        this.aiServiceUrl = aiServiceUrl;
    }

    private Map<String, Object> withModelVersion(Map<String, Object> request) {
        if (request.containsKey("modelSettingsVersion")) {
            return request;
        }
        Map<String, Object> modelRequest = new LinkedHashMap<>(request);
        modelRequest.put("modelSettingsVersion", aiService.settings(Duration.ofSeconds(3)).settingsVersion());
        return modelRequest;
    }

    /**
     * Executes one module-local proposal request.
     *
     * @param request declarative prompt context assembled by the host service
     * @param onOutput callback for the first model output
     * @param diagnosticId generated by the host and shared with the model transport
     * @param onUsage callback for validated numeric model usage
     * @param onPreview callback for bounded model preview descriptions
     * @return parsed JSON proposal
     */
    public JsonNode propose(Map<String, Object> request, Runnable onOutput, String diagnosticId,
                            Consumer<ModelUsage> onUsage, Consumer<JsonNode> onPreview) {
        long started = System.nanoTime();
        if (!Files.isRegularFile(script, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(script)) {
            throw failure(diagnosticId, started, "agent_setup", HttpStatus.SERVICE_UNAVAILABLE,
                    "CODEGEN_AGENT_MISSING", "模块生成器 Python AI 文件缺失");
        }
        Map<String, Object> modelRequest = withModelVersion(request);
        List<String> command = runnerCommand();
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(
                script.getParent().getParent().getParent().getParent().toFile()
        );
        builder.redirectErrorStream(false);
        Map<String, String> environment = builder.environment();
        environment.computeIfPresent(IPC_TOKEN, (name, token) -> streamToken(token, diagnosticId, modelRequest));
        environment.put("ORDERLY_AI_SERVICE_URL", aiServiceUrl);
        environment.put("ORDERLY_CODEGEN_DIAGNOSTIC_ID", diagnosticId);
        environment.put("PYTHONIOENCODING", "utf-8");
        environment.put("PYTHONUTF8", "1");

        Process process;
        try {
            process = builder.start();
        } catch (IOException exception) {
            throw failure(diagnosticId, started, "agent_start", HttpStatus.SERVICE_UNAVAILABLE,
                    "CODEGEN_AGENT_UNAVAILABLE", "无法启动模块生成器 Python AI");
        }

        CompletableFuture<byte[]> stdout = readBounded(process.getInputStream());
        AtomicLong lastSignal = new AtomicLong(System.nanoTime());
        CompletableFuture<AgentExit> stderr = readSignals(process.getErrorStream(), lastSignal, onOutput, onUsage, onPreview);
        try {
            byte[] input = objectMapper.writeValueAsBytes(modelRequest);
            process.getOutputStream().write(input);
            process.getOutputStream().close();
            while (!process.waitFor(1, TimeUnit.SECONDS)) {
                if (System.nanoTime() - lastSignal.get() >= TIMEOUT.toNanos()) {
                    stopProcess(process);
                    throw failure(diagnosticId, started, "agent_timeout", HttpStatus.GATEWAY_TIMEOUT,
                            "CODEGEN_AGENT_TIMEOUT", "等待模块生成器 AI 超时");
                }
            }
            byte[] output = stdout.get(5, TimeUnit.SECONDS);
            AgentExit agentExit = stderr.get(5, TimeUnit.SECONDS);
            if (process.exitValue() != 0) {
                String stage = agentExit.stage();
                String errorType = agentExit.errorType();
                String message = STAGE_MESSAGES.getOrDefault(stage, "模块生成器 AI 执行失败");
                if (!errorType.isEmpty()) {
                    LOGGER.warn("codegen_model_error diagnosticId={} stage={} errorType={}", diagnosticId, stage, errorType);
                    message += " · " + errorType;
                }
                throw failure(diagnosticId, started, stage, HttpStatus.BAD_GATEWAY,
                        "output_truncated".equals(stage) ? "CODEGEN_OUTPUT_TRUNCATED" : "CODEGEN_AGENT_FAILED", message);
            }
            JsonNode result = objectMapper.readTree(output);
            if (result == null || !result.isObject()) {
                throw failure(diagnosticId, started, "proposal", HttpStatus.BAD_GATEWAY,
                        "CODEGEN_INVALID_PROPOSAL", "模块生成器 AI 未返回 JSON 对象");
            }
            LOGGER.info("codegen_proposal diagnosticId={} outcome=success stepCount={} elapsedMs={}",
                    diagnosticId, result.path("steps").size(), elapsed(started));
            return result;
        } catch (ApiException exception) {
            throw exception;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            stopProcess(process);
            throw failure(diagnosticId, started, "agent_interrupted", HttpStatus.SERVICE_UNAVAILABLE,
                    "CODEGEN_AGENT_INTERRUPTED", "模块生成器 AI 已中断");
        } catch (Exception exception) {
            stopProcess(process);
            throw failure(diagnosticId, started, "agent_exchange", HttpStatus.BAD_GATEWAY,
                    "CODEGEN_INVALID_PROPOSAL", "无法读取模块生成器的有效结果");
        } finally {
            stdout.cancel(true);
            stderr.cancel(true);
        }
    }

    private List<String> runnerCommand() {
        String aiExecutable = System.getenv("ORDERLY_AI_EXECUTABLE");
        if (aiExecutable != null && !aiExecutable.isBlank()) {
            Path candidate = Path.of(aiExecutable);
            if (Files.isRegularFile(candidate, LinkOption.NOFOLLOW_LINKS)) {
                return List.of(
                        candidate.toString(),
                        "--module-script",
                        script.toString()
                );
            }
        }
        String configured = System.getenv("ORDERLY_PYTHON_EXECUTABLE");
        if (configured != null && !configured.isBlank()) {
            Path candidate = Path.of(configured);
            if (Files.isRegularFile(candidate, LinkOption.NOFOLLOW_LINKS)) {
                return List.of(candidate.toString(), script.toString());
            }
        }
        return List.of("python", script.toString());
    }

    private CompletableFuture<byte[]> readBounded(java.io.InputStream stream) {
        return CompletableFuture.supplyAsync(() -> {
            try (stream) {
                byte[] buffer = new byte[8192];
                List<byte[]> chunks = new ArrayList<>();
                int total = 0;
                int read;
                while ((read = stream.read(buffer)) >= 0) {
                    if (read == 0) {
                        continue;
                    }
                    total += read;
                    if (total > MAX_OUTPUT_BYTES) {
                        throw new IllegalStateException("生成器输出超过大小限制");
                    }
                    chunks.add(java.util.Arrays.copyOf(buffer, read));
                }
                byte[] result = new byte[total];
                int offset = 0;
                for (byte[] chunk : chunks) {
                    System.arraycopy(chunk, 0, result, offset, chunk.length);
                    offset += chunk.length;
                }
                return result;
            } catch (IOException exception) {
                throw new IllegalStateException("读取生成器输出失败", exception);
            }
        });
    }

    private static final java.util.Set<String> MODEL_ERROR_TYPES = java.util.Set.of(
            "ReadError", "RemoteProtocolError", "LocalProtocolError", "ConnectError",
            "ProxyError", "ReadTimeout", "ConnectTimeout", "WriteTimeout",
            "WriteError", "CloseError", "DecodingError", "TimeoutError",
            "ProviderError", "ValueError", "ModelOutputTruncated", "ModelOutputLimitRejected",
            "InvalidModelResponse", "HTTPStatus"
    );

    private record AgentExit(String stage, String errorType) {}

    private CompletableFuture<AgentExit> readSignals(java.io.InputStream stream, AtomicLong lastSignal,
                                                  Runnable onOutput, Consumer<ModelUsage> onUsage, Consumer<JsonNode> onPreview) {
        return CompletableFuture.supplyAsync(() -> {
            try (var input = new BufferedInputStream(stream)) {
                byte[] lineBytes = new byte[16385];
                int length = 0;
                int next;
                AgentExit exit = new AgentExit("agent_exit", "");
                while ((next = input.read()) != -1) {
                    if (next != '\n') {
                        if (length < lineBytes.length) {
                            lineBytes[length++] = (byte) next;
                        }
                        continue;
                    }
                    if (length < lineBytes.length) {
                        String line = new String(lineBytes, 0, length, StandardCharsets.UTF_8).strip();
                        if (HEARTBEAT_SIGNAL.equals(line) || OUTPUT_SIGNAL.equals(line)) {
                            lastSignal.set(System.nanoTime());
                            if (OUTPUT_SIGNAL.equals(line)) {
                                onOutput.run();
                            }
                        } else if (line.startsWith("ORDERLY_CODEGEN_USAGE=")) {
                            var match = USAGE_SIGNAL.matcher(line);
                            if (match.matches()) {
                                onUsage.accept(new ModelUsage(Integer.parseInt(match.group(1)),
                                        Long.parseLong(match.group(2)), match.group(3) != null,
                                        "estimated".equals(match.group(3)),
                                        match.group(4) == null ? null : Integer.valueOf(match.group(4))));
                            }
                        } else if (line.startsWith(PREVIEW_PREFIX)) {
                            JsonNode frame = parsePreviewSignal(line.substring(PREVIEW_PREFIX.length()));
                            if (frame != null) onPreview.accept(frame);
                        } else if (line.startsWith(STAGE_PREFIX)) {
                            String[] reported = line.substring(STAGE_PREFIX.length()).split(":", 2);
                            if (STAGE_MESSAGES.containsKey(reported[0])) {
                                String type = reported.length == 2 && MODEL_ERROR_TYPES.contains(reported[1])
                                        ? reported[1] : "";
                                exit = new AgentExit(reported[0], type);
                            }
                        }
                    }
                    length = 0;
                }
                return exit;
            } catch (IOException exception) {
                throw new IllegalStateException("读取生成器状态失败", exception);
            }
        });
    }

    private JsonNode parsePreviewSignal(String payload) {
        try {
            return objectMapper.readTree(java.util.Base64.getDecoder().decode(payload));
        } catch (IOException | IllegalArgumentException exception) {
            return null;
        }
    }

    public record ModelUsage(int completionTokens, long durationMs, boolean live, boolean estimated,
                             Integer reasoningTokens) {
        public ModelUsage(int completionTokens, long durationMs) {
            this(completionTokens, durationMs, false, false, null);
        }
    }

    private void stopProcess(Process process) {
        process.descendants().forEach(ProcessHandle::destroyForcibly);
        process.destroyForcibly();
    }

    private ApiException failure(String id, long started, String stage, HttpStatus status, String code, String message) {
        LOGGER.warn("codegen_proposal diagnosticId={} outcome=failure stage={} code={} elapsedMs={}",
                id, stage, code, elapsed(started));
        return new ApiException(status, code, message + "。诊断 ID " + id, Map.of("diagnosticId", id));
    }

    private long elapsed(long started) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
    }
}
