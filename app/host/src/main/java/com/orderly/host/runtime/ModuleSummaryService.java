package com.orderly.host.runtime;

import com.orderly.host.ai.AiContracts;
import com.orderly.host.ai.AiServiceClient;
import com.orderly.host.api.ApiException;
import com.orderly.host.moduledata.ModuleDataService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;

/**
 * 为模块自有资料生成短摘要。
 *
 * <p>只接受模块工作区内已登记的资源路径；正文由宿主在本机抽取并截断，模型只接收
 * 受控文本与固定摘要指令。图片仅使用本机 OCR，OCR 不可用时失败关闭，不上传原图。
 * 摘要只返回当前调用方，不写入事件、审计、模块设置或执行记录。</p>
 */
@Service
public class ModuleSummaryService {

    private static final int MAX_INPUT_CHARS = 24_000;
    private static final int MAX_SUMMARY_CHARS = 240;
    private static final int MAX_STORAGE_PATH_CHARS = 1_024;
    private static final int CACHE_MAX_ENTRIES = 256;
    private static final long CACHE_TTL_NANOS = Duration.ofMinutes(30).toNanos();
    private static final String SUMMARY_PROMPT_VERSION = "1";
    private static final String EXTRACTOR_VERSION = "1";
    private static final Pattern STORAGE_PATH = Pattern.compile(
            "^(?!/)(?!.*\\.\\.)[A-Za-z0-9][A-Za-z0-9._/-]*$"
    );
    private static final List<Pattern> UNSAFE_SUMMARY_PATTERNS = List.of(
            Pattern.compile("(?i)\\b(?:bearer\\s+[a-z0-9._-]{8,}|sk-[a-z0-9_-]{8,})\\b"),
            Pattern.compile(
                    "(?i)(?:api[ _-]?key|access[ _-]?token|password|secret|"
                            + "密码|密钥|凭据)\\s*(?:[：:=]|是|为)"
            ),
            Pattern.compile("(?i)(?:https?://|file:///|[a-z]:[\\\\/]|\\\\\\\\|(?<![\\w])/(?:[\\w.-]+/)+)"),
            Pattern.compile("(?i)\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b"),
            Pattern.compile("\\b[A-Za-z0-9_+/=-]{32,}\\b")
    );
    private static final String SYSTEM_PROMPT_RESOURCE =
            "prompts/资料摘要提示词.md";

    private final ModuleDataService moduleData;
    private final AiServiceClient aiService;
    private final LongSupplier nanoClock;
    private final String systemPrompt;
    private final Map<CacheKey, CachedSummary> cache = new LinkedHashMap<>(16, 0.75f, true);
    private final Map<CacheKey, CompletableFuture<String>> inFlight = new ConcurrentHashMap<>();

    @Autowired
    public ModuleSummaryService(ModuleDataService moduleData, AiServiceClient aiService) {
        this(moduleData, aiService, System::nanoTime, loadSystemPrompt());
    }

    ModuleSummaryService(
            ModuleDataService moduleData,
            AiServiceClient aiService,
            LongSupplier nanoClock
    ) {
        this(moduleData, aiService, nanoClock, loadSystemPrompt());
    }

    ModuleSummaryService(
            ModuleDataService moduleData,
            AiServiceClient aiService,
            LongSupplier nanoClock,
            String systemPrompt
    ) {
        this.moduleData = moduleData;
        this.aiService = aiService;
        this.nanoClock = nanoClock;
        this.systemPrompt = requirePrompt(systemPrompt);
    }

    /**
     * 使用当前内存中的 AI 配置为一份模块资料生成短摘要。
     *
     * @param moduleId 已启用业务模块 ID
     * @param storagePath 模块工作区内的相对资源路径
     * @return 不包含路径或正文的短摘要
     */
    public Summary summarize(String moduleId, String storagePath) {
        return summarize(moduleId, storagePath, false);
    }

    /**
     * 使用当前内存中的 AI 配置生成摘要，并优先复用同一内容与模型配置的结果。
     *
     * @param forceRegenerate 为 true 时绕过已有结果，但仍合并相同键的并发计算
     */
    public Summary summarize(String moduleId, String storagePath, boolean forceRegenerate) {
        requireContractPath(storagePath);
        AiContracts.SettingsView settings = aiService.settings();
        if (!settings.configured()) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "AI_NOT_CONFIGURED",
                    "请先在设置中配置 AI API，再生成资料摘要"
            );
        }

        ModuleDataService.ModuleDataAsset asset = moduleData.open(moduleId, storagePath);
        String contentDigest = sha256(asset.file());
        CacheKey key = new CacheKey(
                moduleId,
                storagePath,
                contentDigest,
                settings.settingsVersion(),
                String.valueOf(settings.mode()),
                settings.baseUrl(),
                settings.model(),
                SUMMARY_PROMPT_VERSION + ":" + EXTRACTOR_VERSION
        );
        if (!forceRegenerate) {
            String cached = cachedSummary(key);
            if (cached != null) {
                return new Summary(cached, CacheStatus.HIT);
            }
        }

        CompletableFuture<String> owned = new CompletableFuture<>();
        CompletableFuture<String> existing = inFlight.putIfAbsent(key, owned);
        if (existing != null) {
            return new Summary(
                    await(existing),
                    forceRegenerate ? CacheStatus.REFRESH : CacheStatus.MISS
            );
        }

        try {
            String summary = generate(asset, contentDigest);
            storeSummary(key, summary);
            owned.complete(summary);
            return new Summary(
                    summary,
                    forceRegenerate ? CacheStatus.REFRESH : CacheStatus.MISS
            );
        } catch (RuntimeException | Error exception) {
            owned.completeExceptionally(exception);
            throw exception;
        } finally {
            inFlight.remove(key, owned);
        }
    }

    private String generate(
            ModuleDataService.ModuleDataAsset asset,
            String contentDigest
    ) {
        FileContentExtractor.ExtractedText extracted = extract(asset);
        String content = boundedInput(extracted.content());
        if (content.isBlank()) {
            throw new ApiException(
                    HttpStatus.UNPROCESSABLE_ENTITY,
                    "SUMMARY_CONTENT_EMPTY",
                    "文件中没有提取到可摘要的文本"
            );
        }
        if (!contentDigest.equals(sha256(asset.file()))) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "SUMMARY_FILE_CHANGED",
                    "资料在生成摘要期间发生变化，请重新生成"
            );
        }

        AiContracts.ModelCompletionView completion = aiService.completeModel(
                new AiContracts.ModelCompletionRequest(
                        systemPrompt,
                        List.of(new AiContracts.ModelMessage(
                                "user",
                                "资料正文：\n" + content
                        )),
                        45.0
                )
        );
        String summary = boundedSummary(completion.content());
        if (summary.isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_GATEWAY,
                    "SUMMARY_EMPTY_RESPONSE",
                    "模型没有返回可用摘要，请稍后重试"
            );
        }
        requireSafeSummary(summary);
        return summary;
    }

    private static String loadSystemPrompt() {
        try (InputStream input = ModuleSummaryService.class
                .getClassLoader()
                .getResourceAsStream(SYSTEM_PROMPT_RESOURCE)) {
            if (input == null) {
                throw new IllegalStateException(
                        "缺少资料摘要提示词资源：" + SYSTEM_PROMPT_RESOURCE
                );
            }
            return requirePrompt(
                    new String(input.readAllBytes(), StandardCharsets.UTF_8)
            );
        } catch (IOException exception) {
            throw new IllegalStateException(
                    "无法读取资料摘要提示词资源：" + SYSTEM_PROMPT_RESOURCE,
                    exception
            );
        }
    }

    private static String requirePrompt(String prompt) {
        String normalized = prompt == null ? "" : prompt.trim();
        if (normalized.isEmpty()) {
            throw new IllegalStateException("资料摘要提示词不能为空");
        }
        return normalized;
    }

    private String cachedSummary(CacheKey key) {
        long now = nanoClock.getAsLong();
        synchronized (cache) {
            CachedSummary cached = cache.get(key);
            if (cached == null) {
                return null;
            }
            if (cached.expiresAtNanos() <= now) {
                cache.remove(key);
                return null;
            }
            return cached.summary();
        }
    }

    private void storeSummary(CacheKey key, String summary) {
        long now = nanoClock.getAsLong();
        synchronized (cache) {
            cache.entrySet().removeIf(entry -> entry.getValue().expiresAtNanos() <= now);
            cache.put(key, new CachedSummary(summary, now + CACHE_TTL_NANOS));
            while (cache.size() > CACHE_MAX_ENTRIES) {
                var eldest = cache.entrySet().iterator();
                if (!eldest.hasNext()) {
                    break;
                }
                eldest.next();
                eldest.remove();
            }
        }
    }

    private String await(CompletableFuture<String> completion) {
        try {
            return completion.join();
        } catch (CompletionException exception) {
            Throwable cause = exception.getCause();
            if (cause instanceof RuntimeException runtimeException) {
                throw runtimeException;
            }
            if (cause instanceof Error error) {
                throw error;
            }
            throw new IllegalStateException("并发摘要任务失败", cause);
        }
    }

    private String sha256(Path file) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream input = Files.newInputStream(file)) {
                byte[] buffer = new byte[16 * 1024];
                int read;
                while ((read = input.read(buffer)) >= 0) {
                    if (read > 0) {
                        digest.update(buffer, 0, read);
                    }
                }
            }
            return HexFormat.of().formatHex(digest.digest());
        } catch (IOException exception) {
            throw new ApiException(
                    HttpStatus.UNPROCESSABLE_ENTITY,
                    "SUMMARY_EXTRACTION_FAILED",
                    "无法读取该文件正文以生成摘要"
            );
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("运行环境缺少 SHA-256", exception);
        }
    }

    private void requireContractPath(String storagePath) {
        if (storagePath == null
                || storagePath.length() > MAX_STORAGE_PATH_CHARS
                || !STORAGE_PATH.matcher(storagePath).matches()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_MODULE_SUMMARY_REQUEST",
                    "资料摘要路径不符合模块资源契约"
            );
        }
    }

    private void requireSafeSummary(String summary) {
        for (Pattern pattern : UNSAFE_SUMMARY_PATTERNS) {
            if (pattern.matcher(summary).find()) {
                throw new ApiException(
                        HttpStatus.BAD_GATEWAY,
                        "SUMMARY_UNSAFE_OUTPUT",
                        "模型摘要包含敏感路径或凭据样式内容，已拒绝返回"
                );
            }
        }
    }

    private FileContentExtractor.ExtractedText extract(
            ModuleDataService.ModuleDataAsset asset
    ) {
        try {
            return FileContentExtractor.extract(asset.file());
        } catch (IllegalArgumentException exception) {
            String message = exception.getMessage() == null ? "" : exception.getMessage();
            if (message.contains("本地 OCR 不可用")) {
                throw new ApiException(
                        HttpStatus.UNPROCESSABLE_ENTITY,
                        "LOCAL_OCR_UNAVAILABLE",
                        "本地 OCR 不可用，无法生成图片摘要；原图不会上传"
                );
            }
            if (message.contains("暂不提供正文提取")) {
                throw new ApiException(
                        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
                        "SUMMARY_FORMAT_UNSUPPORTED",
                        "该文件格式暂不支持摘要"
                );
            }
            throw new ApiException(
                    HttpStatus.UNPROCESSABLE_ENTITY,
                    "SUMMARY_EXTRACTION_FAILED",
                    "无法提取该文件正文以生成摘要"
            );
        } catch (RuntimeException exception) {
            String message = exception.getMessage() == null ? "" : exception.getMessage();
            if (message.contains("本地 OCR")) {
                throw new ApiException(
                        HttpStatus.UNPROCESSABLE_ENTITY,
                        "LOCAL_OCR_FAILED",
                        "本地 OCR 处理失败，无法生成图片摘要；原图不会上传"
                );
            }
            throw new ApiException(
                    HttpStatus.UNPROCESSABLE_ENTITY,
                    "SUMMARY_EXTRACTION_FAILED",
                    "无法提取该文件正文以生成摘要"
            );
        }
    }

    private String boundedInput(String content) {
        String normalized = content == null
                ? ""
                : content.replace("\u0000", "").trim();
        if (normalized.codePointCount(0, normalized.length()) <= MAX_INPUT_CHARS) {
            return normalized;
        }
        int end = normalized.offsetByCodePoints(0, MAX_INPUT_CHARS);
        return normalized.substring(0, end).trim();
    }

    private String boundedSummary(String content) {
        String normalized = content == null
                ? ""
                : content
                        .replace("\u0000", "")
                        .replaceAll("\\s+", " ")
                        .trim();
        normalized = normalized
                .replaceFirst("^(?:摘要|总结)\\s*[：:]\\s*", "")
                .trim();
        if (normalized.codePointCount(0, normalized.length()) <= MAX_SUMMARY_CHARS) {
            return normalized;
        }
        int end = normalized.offsetByCodePoints(0, MAX_SUMMARY_CHARS);
        return normalized.substring(0, end).trim() + "…";
    }

    /** 缓存状态只描述本次请求是否复用宿主内存结果，不暴露缓存键或文件指纹。 */
    public enum CacheStatus {
        HIT,
        MISS,
        REFRESH
    }

    /** 摘要响应只包含简短文本和缓存状态，不包含原始路径、文件内容或缓存键。 */
    public record Summary(String summary, CacheStatus cacheStatus) {
    }

    private record CacheKey(
            String moduleId,
            String storagePath,
            String contentDigest,
            long settingsVersion,
            String mode,
            String baseUrl,
            String model,
            String computationVersion
    ) {
    }

    private record CachedSummary(String summary, long expiresAtNanos) {
    }
}
