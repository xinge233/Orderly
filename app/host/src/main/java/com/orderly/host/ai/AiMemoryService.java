package com.orderly.host.ai;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.api.ApiException;
import com.orderly.host.runtime.WorkspaceRuntime;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/** 本机偏好与升级证据。该服务不保存原始对话，也不调用模型。 */
@Service
public class AiMemoryService {
    private static final Duration EVIDENCE_TTL = Duration.ofDays(30);
    private static final Duration SHORT_TTL = Duration.ofDays(14);
    private static final int FILE_LIMIT = 256 * 1024;
    private static final int MAX_EVIDENCE = 32;
    private static final int MAX_NOTICES = 64;
    private static final Pattern DECLARATION = Pattern.compile(
            "^(?:以后|今后|我习惯|我通常)\\s*(?:默认)?\\s*(日程范围|总笔记目录|资料分类|同名文件)\\s*[:：]\\s*(.+?)[。！!]?$"
    );
    private static final Pattern ARCHIVE_DAYS_DECLARATION = Pattern.compile(
            "^(?:以后|今后|我习惯|我通常)[，, ]*(?:默认)?[ ]*(?:归档|导出)未来[ ]*([0-9]{1,2})[ ]*天(?:的)?日程[。！!]?$"
    );
    private static final Pattern CATEGORY_DECLARATION = Pattern.compile(
            "^(?:以后|今后|我习惯|我通常)[，, ]*(?:默认)?[ ]*(.{1,40}?)资料归(?:到|入)[「“‘]?([^」”’。！!]{1,40})[」”’]?[。！!]?$"
    );
    private static final Pattern NAME = Pattern.compile("[\\p{IsHan}\\p{L}\\p{N} _-]{1,40}");
    private static final List<String> KEYS = List.of("日程范围", "总笔记目录", "资料分类", "同名文件");

    private final ObjectMapper json;
    private final Path directory;
    private final Clock clock;
    private ScheduledExecutorService cleaner;

    @Autowired
    public AiMemoryService(ObjectMapper json, WorkspaceRuntime runtime) {
        this(json, runtime.dataRoot().resolve("ai"), Clock.systemDefaultZone());
    }

    AiMemoryService(ObjectMapper json, Path directory, Clock clock) {
        this.json = json;
        this.directory = directory;
        this.clock = clock;
    }

    @PostConstruct
    public void start() {
        safely(this::maintain);
        cleaner = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, "orderly-ai-memory");
            thread.setDaemon(true);
            return thread;
        });
        cleaner.scheduleWithFixedDelay(() -> safely(this::maintain), 1, 1, TimeUnit.HOURS);
    }

    @PreDestroy
    public void stop() {
        if (cleaner != null) cleaner.shutdownNow();
        safely(this::maintain);
    }

    public synchronized View view() {
        State state = load();
        expire(state);
        var shortEntries = new LinkedHashMap<String, EntryView>();
        state.shortTerm.forEach((key, rule) -> shortEntries.put(
                key, new EntryView(rule.value(), rule.expiresAt(), rule.uses().size())
        ));
        var candidates = new LinkedHashMap<String, EntryView>();
        state.candidates.forEach((key, candidate) -> candidates.put(key, new EntryView(
                candidate.value(),
                candidate.sessions().values().stream().max(Instant::compareTo).orElseThrow().plus(EVIDENCE_TTL),
                candidate.sessions().size()
        )));
        return new View(state.use, state.upgrade, state.greeting, readMarkdown(),
                Map.copyOf(shortEntries), Map.copyOf(candidates), Map.copyOf(state.proposals));
    }

    public synchronized View settings(boolean use, boolean upgrade, boolean greeting) {
        State state = load();
        state.use = use;
        state.upgrade = upgrade;
        state.greeting = greeting;
        save(state);
        return view();
    }

    public synchronized View putPreference(String key, String value) {
        requireKey(key);
        var preferences = readMarkdown();
        State state = load();
        if (value == null || value.isBlank()) preferences.remove(key);
        else {
            String cleaned = validatedValue(key, value);
            if (!cleaned.equals(preferences.put(key, cleaned))) {
                notice(state, "long", key, cleaned, null);
            }
        }
        if (!preferences.containsKey(key)) {
            state.notices.values().removeIf(notice -> "long".equals(notice.kind()) && notice.key().equals(key));
        }
        writeMarkdown(preferences);
        save(state);
        return view();
    }

    public synchronized View putShortPreference(String key, String value) {
        String cleaned = validatedValue(key, value == null ? "" : value);
        State state = load();
        expire(state);
        Instant expires = clock.instant().plus(SHORT_TTL);
        state.shortTerm.put(key, new ShortRule(cleaned, expires, new LinkedHashMap<>()));
        state.proposals.remove(key);
        state.candidates.remove(key);
        state.notices.values().removeIf(notice -> !"long".equals(notice.kind()) && notice.key().equals(key));
        notice(state, "short", key, cleaned, expires);
        save(state);
        return view();
    }

    public synchronized View remove(String kind, String key, String expected) {
        requireKey(key);
        if (kind == null) throw invalid("未知记忆类型");
        State state = load();
        expire(state);
        String current = switch (kind) {
            case "short" -> state.shortTerm.containsKey(key) ? state.shortTerm.get(key).value() : null;
            case "candidate" -> state.candidates.containsKey(key) ? state.candidates.get(key).value() : null;
            case "proposal" -> state.proposals.get(key);
            default -> throw invalid("未知记忆类型");
        };
        requireCurrent(current, expected);
        switch (kind) {
            case "short" -> {
                state.shortTerm.remove(key);
                state.proposals.remove(key);
                state.candidates.remove(key);
                state.notices.values().removeIf(notice -> !"long".equals(notice.kind()) && notice.key().equals(key));
            }
            case "candidate" -> state.candidates.remove(key);
            case "proposal" -> {
                state.proposals.remove(key);
                ShortRule active = state.shortTerm.get(key);
                if (active != null) active.uses().clear();
            }
            default -> throw invalid("未知记忆类型");
        }
        state.notices.values().removeIf(notice -> notice.kind().equals(kind) && notice.key().equals(key));
        save(state);
        return view();
    }

    public synchronized View accept(String key, String expected) {
        requireKey(key);
        State state = load();
        expire(state);
        String value = state.proposals.get(key);
        requireCurrent(value, expected);
        var preferences = readMarkdown();
        preferences.put(key, validatedValue(key, value));
        writeMarkdown(preferences);
        state.proposals.remove(key);
        state.shortTerm.remove(key);
        state.notices.values().removeIf(notice -> notice.key().equals(key));
        notice(state, "long", key, value, null);
        save(state);
        return view();
    }

    /** 只在新回合开始时取快照。解析失败时，普通 AI 回合仍能继续。 */
    public synchronized Snapshot snapshot(String goal) {
        try {
            State state = load();
            if (!state.use || !archiveGoal(goal)) return Snapshot.EMPTY;
            expire(state);
            var effective = readMarkdown();
            var shortRules = new LinkedHashMap<String, RuleRef>();
            state.shortTerm.forEach((key, rule) -> {
                String value = validatedValue(key, rule.value());
                effective.put(key, value);
                if (state.upgrade) shortRules.put(key, new RuleRef(value, rule.expiresAt()));
            });
            return new Snapshot(Map.copyOf(effective), Map.copyOf(shortRules));
        } catch (RuntimeException failure) {
            reportFailure();
            return Snapshot.EMPTY;
        }
    }

    /** 只识别明确声明，按独立会话留存证据。 */
    public synchronized void observe(String goal, String conversationId) {
        if (conversationId == null || conversationId.isBlank()) return;
        var declared = declaredPreference(goal.strip());
        if (declared == null) return;
        String key = declared.getKey();
        String value;
        try {
            value = validatedValue(key, declared.getValue());
        } catch (ApiException ignored) {
            return;
        }
        safely(() -> {
            State state = load();
            if (!state.upgrade) return;
            expire(state);
            Candidate previous = state.candidates.get(key);
            var sessions = new LinkedHashMap<String, Instant>();
            if (previous != null && previous.value().equals(value)) sessions.putAll(previous.sessions());
            if (sessions.containsKey(conversationId)) return;
            ShortRule active = state.shortTerm.get(key);
            if (active != null && !active.value().equals(value)) {
                state.shortTerm.remove(key);
                state.proposals.remove(key);
                state.notices.values().removeIf(notice -> notice.key().equals(key));
            }
            sessions.put(conversationId, clock.instant());
            if (sessions.size() > MAX_EVIDENCE) sessions.pollFirstEntry();
            state.candidates.put(key, new Candidate(value, sessions));
            save(state);
        });
    }

    private Map.Entry<String, String> declaredPreference(String goal) {
        var explicit = DECLARATION.matcher(goal);
        if (explicit.matches()) return Map.entry(explicit.group(1), explicit.group(2));
        var days = ARCHIVE_DAYS_DECLARATION.matcher(goal);
        if (days.matches()) return Map.entry("日程范围", days.group(1));
        var category = CATEGORY_DECLARATION.matcher(goal);
        if (category.matches()) return Map.entry("资料分类", category.group(1) + "=" + category.group(2));
        return null;
    }

    public synchronized void used(Map<String, RuleRef> matched, String executionId) {
        if (matched.isEmpty()) return;
        safely(() -> {
            State state = load();
            if (!state.upgrade || !state.use) return;
            expire(state);
            matched.forEach((key, reference) -> {
                ShortRule rule = state.shortTerm.get(key);
                if (rule == null || !rule.value().equals(reference.value())
                        || !rule.expiresAt().equals(reference.expiresAt()) || rule.uses().size() >= MAX_EVIDENCE) return;
                rule.uses().putIfAbsent(executionId, LocalDate.now(clock).toString());
            });
            save(state);
        });
    }

    public synchronized void undoUse(String executionId) {
        if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) return;
        safely(() -> {
            State state = load();
            state.shortTerm.forEach((key, rule) -> {
                if (rule.uses().remove(executionId) != null && !hasPromotionEvidence(rule)) {
                    state.proposals.remove(key);
                    state.notices.values().removeIf(notice -> "proposal".equals(notice.kind())
                            && notice.key().equals(key));
                }
            });
            save(state);
        });
    }

    private boolean hasPromotionEvidence(ShortRule rule) {
        return rule.uses().size() >= 5 && rule.uses().values().stream().distinct().count() >= 3;
    }

    synchronized void maintain() {
        State state = load();
        if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) return;
        expire(state);
        if (state.upgrade) {
            var preferences = readMarkdown();
            state.candidates.entrySet().removeIf(entry -> {
                String key = entry.getKey();
                Candidate candidate = entry.getValue();
                if (candidate.sessions().size() < 3 || state.shortTerm.containsKey(key)) return false;
                String value = validatedValue(key, candidate.value());
                if (!value.equals(preferences.get(key))) {
                    Instant expires = clock.instant().plus(SHORT_TTL);
                    state.shortTerm.put(key, new ShortRule(candidate.value(), expires, new LinkedHashMap<>()));
                    notice(state, "short", key, candidate.value(), expires);
                }
                return true;
            });
            state.shortTerm.forEach((key, rule) -> {
                if (hasPromotionEvidence(rule) && state.proposals.putIfAbsent(key, rule.value()) == null) {
                    notice(state, "proposal", key, rule.value(), null);
                }
            });
        }
        save(state);
    }

    public synchronized Greeting greeting() {
        State state = load();
        expire(state);
        if (!state.greeting || state.notices.isEmpty()) return new Greeting(null, 0);
        var notices = new ArrayList<>(state.notices.values());
        return new Greeting(notices.getLast(), notices.size());
    }

    public synchronized void acknowledge(String id) {
        State state = load();
        if (!state.notices.containsKey(id)) return;
        var ids = new ArrayList<>(state.notices.keySet());
        ids.subList(0, ids.indexOf(id) + 1).forEach(state.notices::remove);
        save(state);
    }

    private void expire(State state) {
        Instant now = clock.instant();
        state.shortTerm.values().removeIf(rule -> !now.isBefore(rule.expiresAt()));
        state.candidates.values().forEach(candidate -> candidate.sessions().values()
                .removeIf(at -> !now.isBefore(at.plus(EVIDENCE_TTL))));
        state.candidates.values().removeIf(candidate -> candidate.sessions().isEmpty());
        state.notices.values().removeIf(notice -> notice.expiresAt() != null && !now.isBefore(notice.expiresAt()));
    }

    private void notice(State state, String kind, String key, String value, Instant expiresAt) {
        String id = UUID.randomUUID().toString();
        state.notices.put(id, new Notice(id, kind, key, value, expiresAt));
        if (state.notices.size() > MAX_NOTICES) state.notices.pollFirstEntry();
    }

    private boolean archiveGoal(String goal) {
        return goal.contains("日程") && (goal.contains("归档") || goal.contains("导出")
                || goal.contains("笔记") || goal.contains("资料"));
    }

    private State load() {
        Path path = memoryPath("memory.json");
        try {
            if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return new State();
            return json.readValue(read(path), State.class);
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private void save(State state) {
        try {
            write(memoryPath("memory.json"), json.writerWithDefaultPrettyPrinter().writeValueAsBytes(state));
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private LinkedHashMap<String, String> readMarkdown() {
        Path path = memoryPath("preferences.md");
        var preferences = new LinkedHashMap<String, String>();
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return preferences;
        try {
            for (String line : new String(read(path), java.nio.charset.StandardCharsets.UTF_8).lines().toList()) {
                if (!line.startsWith("- ")) continue;
                String[] pair = line.substring(2).split("[:：]", 2);
                if (pair.length == 2 && KEYS.contains(pair[0].strip())) {
                    preferences.put(pair[0].strip(), validatedValue(pair[0].strip(), pair[1]));
                }
            }
            return preferences;
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private void writeMarkdown(Map<String, String> preferences) {
        var markdown = new StringBuilder("# AI 长期偏好\n");
        preferences.forEach((key, value) -> markdown.append("- ").append(key).append("：")
                .append(value).append('\n'));
        try {
            write(memoryPath("preferences.md"), markdown.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private Path memoryPath(String file) {
        Path path = directory.resolve(file);
        try {
            if (Files.exists(directory, LinkOption.NOFOLLOW_LINKS)
                    && !directory.toRealPath().equals(directory.getParent().toRealPath().resolve(directory.getFileName()))) {
                throw unavailable();
            }
            if (Files.exists(path, LinkOption.NOFOLLOW_LINKS)
                    && (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                    || !path.toRealPath().equals(directory.toRealPath().resolve(path.getFileName())))) {
                throw unavailable();
            }
            return path;
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private byte[] read(Path path) throws IOException {
        try (var stream = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
            byte[] bytes = stream.readNBytes(FILE_LIMIT + 1);
            if (bytes.length > FILE_LIMIT) throw unavailable();
            return bytes;
        }
    }

    private void write(Path path, byte[] bytes) throws IOException {
        if (bytes.length > FILE_LIMIT) throw unavailable();
        Files.createDirectories(directory);
        Path temp = memoryPath(path.getFileName() + ".tmp");
        // 发布失败时保留旧目标。下次写入复用同一个临时文件。
        Files.write(temp, bytes, LinkOption.NOFOLLOW_LINKS,
                java.nio.file.StandardOpenOption.CREATE,
                java.nio.file.StandardOpenOption.TRUNCATE_EXISTING,
                java.nio.file.StandardOpenOption.WRITE);
        Files.move(temp, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }

    private static String validatedValue(String key, String value) {
        requireKey(key);
        String text = value.strip();
        boolean valid = switch (key) {
            case "日程范围" -> text.matches("(?:[1-9]|[12][0-9]|30)");
            case "同名文件" -> "禁止覆盖".equals(text);
            case "资料分类" -> {
                String[] parts = text.split("=", -1);
                yield parts.length == 2 && validName(parts[0]) && validName(parts[1]);
            }
            default -> validName(text);
        };
        if (!valid) throw invalid("偏好值格式不受支持");
        return text;
    }

    private static boolean validName(String value) {
        return NAME.matcher(value).matches() && !value.isBlank()
                && !value.matches("(?i).*(api[ _-]?key|token|password|密钥|凭据).*")
                && !value.matches("(?i).*[a-z0-9]{16,}.*")
                && !value.matches(".*(?:不再|不要|不把|取消|忽略|删除|覆盖).*");
    }

    private static void requireKey(String key) {
        if (key == null || !KEYS.contains(key)) throw invalid("未知偏好字段");
    }

    private static void requireCurrent(String actual, String expected) {
        if (actual == null || !actual.equals(expected)) {
            throw new ApiException(HttpStatus.CONFLICT, "AI_MEMORY_CHANGED", "记忆已更新，请重新打开记忆设置");
        }
    }

    private static ApiException invalid(String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, "AI_MEMORY_INVALID", message);
    }

    private static ApiException unavailable() {
        return new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "AI_MEMORY_UNAVAILABLE", "本地 AI 记忆无法读取或保存");
    }

    private static void safely(Runnable operation) {
        try {
            operation.run();
        } catch (RuntimeException failure) {
            reportFailure();
        }
    }

    private static void reportFailure() {
        LoggerFactory.getLogger(AiMemoryService.class).warn("本地 AI 记忆操作失败");
    }

    public static class State {
        public boolean use;
        public boolean upgrade;
        public boolean greeting = true;
        public LinkedHashMap<String, Candidate> candidates = new LinkedHashMap<>();
        public LinkedHashMap<String, ShortRule> shortTerm = new LinkedHashMap<>();
        public LinkedHashMap<String, String> proposals = new LinkedHashMap<>();
        public LinkedHashMap<String, Notice> notices = new LinkedHashMap<>();
    }

    public record Candidate(String value, Map<String, Instant> sessions) {}
    public record ShortRule(String value, Instant expiresAt, Map<String, String> uses) {}
    public record Notice(String id, String kind, String key, String value, Instant expiresAt) {}
    public record Greeting(Notice latest, int count) {}
    public record EntryView(String value, Instant expiresAt, int evidenceCount) {}
    public record View(boolean use, boolean upgrade, boolean greeting, Map<String, String> preferences,
                       Map<String, EntryView> shortTerm, Map<String, EntryView> candidates,
                       Map<String, String> proposals) {}
    public record RuleRef(String value, Instant expiresAt) {}
    public record Snapshot(Map<String, String> effective, Map<String, RuleRef> shortRules) {
        static final Snapshot EMPTY = new Snapshot(Map.of(), Map.of());
    }
}
