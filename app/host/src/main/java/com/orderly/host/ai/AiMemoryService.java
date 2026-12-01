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
    private static final int MAX_EVIDENCE = 32;
    static final int PERMANENT_LIMIT = 15;
    private static final int MAX_PREFERENCE_RULES = 64;
    private static final int MAX_PENDING = 128;
    private static final Duration LONG_WINDOW = Duration.ofDays(90);
    private static final Duration CORRECTION_WINDOW = Duration.ofDays(30);
    private static final Duration PROPOSAL_TTL = Duration.ofMinutes(10);
    private static final String CATEGORY = "资料分类";
    private static final String CATEGORY_PREFIX = CATEGORY + ":";
    private static final String PERMANENT_FILE = "permanent-preferences.md";
    private static final int CHAT_MEMORY_LIMIT = 64;
    private static final int CHAT_MEMORY_VALUE_LIMIT = 500;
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
    private static final Pattern REMEMBER = Pattern.compile(
            "^(?:请|麻烦|帮我)?[，, ]*(只在本次对话|本次对话里|这次对话里|永久|长期|短期|以后都|以后)?[ ]*(?:记住|记下)[：:，, ]*(.+)$"
    );
    private static final Pattern PERSIST_HABIT = Pattern.compile(
            "^(?:以后|今后)都按[：:，, ]*(.+)$"
    );
    private static final Pattern NAME = Pattern.compile("[\\p{IsHan}\\p{L}\\p{N} _-]{1,40}");
    private static final Pattern CHAT_MEMORY_QUESTION = Pattern.compile(
            "(?i)记忆|偏好|习惯|记住|记得|以前|先前|之前|永久|短期|长期|候选|垃圾|memory|preference"
    );
    private static final List<String> KEYS = List.of("日程范围", "总笔记目录", "资料分类", "同名文件");

    private final AiMemoryMarkdownStore storage;
    private final Path directory;
    private final Clock clock;
    private ScheduledExecutorService cleaner;
    private final LinkedHashMap<String, Pending> pending = new LinkedHashMap<>();
    private final LinkedHashMap<String, Temporary> temporary = new LinkedHashMap<>();

    @Autowired
    public AiMemoryService(ObjectMapper json, WorkspaceRuntime runtime) {
        this(json, runtime.dataRoot().resolve("ai"), Clock.systemDefaultZone());
    }

    AiMemoryService(ObjectMapper json, Path directory, Clock clock) {
        this.directory = directory;
        this.clock = clock;
        this.storage = new AiMemoryMarkdownStore(json, new AiMemoryMarkdownStore.IO() {
            @Override
            public byte[] read(String name) throws IOException {
                Path path = memoryPath(name);
                return Files.exists(path, LinkOption.NOFOLLOW_LINKS) ? AiMemoryService.this.read(path) : null;
            }

            @Override
            public void write(String name, byte[] bytes) throws IOException {
                AiMemoryService.this.write(memoryPath(name), bytes);
            }
        });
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
                Map.copyOf(shortEntries), Map.copyOf(candidates), Map.copyOf(state.proposals),
                Map.copyOf(readPreferences(PERMANENT_FILE)), Map.copyOf(validPermanentProposals(state)),
                PERMANENT_LIMIT, new SystemView("1", "系统约束优先。用户偏好只补齐未明确的要求，宿主继续校验权限和确认。"));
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
        State state = load();
        var preferences = readMarkdown();
        String cleaned = value == null || value.isBlank() ? null : validatedValue(key, value);
        String previous = preferences.get(key);
        if (cleaned == null) preferences.remove(key);
        else putRule(preferences, key, cleaned);
        if (!java.util.Objects.equals(previous, cleaned)) {
            state.longEvidence.remove(key);
            state.permanentProposals.remove(key);
            state.notices.values().removeIf(notice -> key.equals(notice.key())
                    && ("long".equals(notice.kind()) || "permanent-proposal".equals(notice.kind())));
            if (cleaned != null) {
                state.longEvidence.put(key, newLongEvidence(cleaned));
                notice(state, "long", key, cleaned, null);
            }
        }
        save(state, Map.of("preferences.md", preferenceBytes("AI 长期偏好", preferences)));
        return view();
    }

    public synchronized View putShortPreference(String key, String value) {
        String cleaned = validatedValue(key, value == null ? "" : value);
        State state = load();
        expire(state);
        Instant now = clock.instant();
        Instant expires = now.plus(SHORT_TTL);
        for (String other : List.copyOf(state.shortTerm.keySet())) {
            if (!other.equals(key) && canonicalKey(other, state.shortTerm.get(other).value())
                    .equals(canonicalKey(key, cleaned))) {
                state.shortTerm.remove(other);
                state.proposals.remove(other);
            }
        }
        if (!state.shortTerm.containsKey(key) && state.shortTerm.size() >= MAX_PREFERENCE_RULES) {
            throw invalid("短期记忆条数已满");
        }
        state.shortTerm.put(key, new ShortRule(cleaned, expires, new LinkedHashMap<>(), now));
        state.proposals.remove(key);
        state.candidates.remove(key);
        state.notices.values().removeIf(notice -> !"long".equals(notice.kind()) && notice.key().equals(key));
        notice(state, "short", key, cleaned, expires);
        save(state);
        return view();
    }

    public synchronized View putPermanent(String key, String value, String replacementKey) {
        requireKey(key);
        State state = load();
        var rules = readPreferences(PERMANENT_FILE);
        if (value == null || value.isBlank()) {
            rules.remove(key);
            state.notices.values().removeIf(notice -> "permanent".equals(notice.kind()) && key.equals(notice.key()));
        } else {
            String cleaned = validatedValue(key, value);
            String previous = matchingRule(rules, key, cleaned);
            setPermanent(rules, key, cleaned, replacementKey);
            if (!cleaned.equals(previous)) notice(state, "permanent", key, cleaned, null);
        }
        prunePermanentNotices(state, rules);
        save(state, Map.of(PERMANENT_FILE, preferenceBytes("AI 永久偏好", rules)));
        return view();
    }

    private void prunePermanentNotices(State state, Map<String, String> rules) {
        state.notices.values().removeIf(notice -> "permanent".equals(notice.kind())
                && !notice.value().equals(rules.get(notice.key())));
    }

    private void setPermanent(Map<String, String> rules, String key, String value, String replacementKey) {
        String existing = matchingKey(rules, key, value);
        if (replacementKey != null && !replacementKey.isBlank()) {
            requireKey(replacementKey);
            if (!rules.containsKey(replacementKey) || existing != null && !existing.equals(replacementKey)) {
                throw invalid("替换目标已变化，请重新选择");
            }
            rules.remove(replacementKey);
        }
        if (existing == null && rules.size() >= PERMANENT_LIMIT) {
            throw new ApiException(HttpStatus.CONFLICT, "AI_MEMORY_PERMANENT_FULL", "永久记忆已满，请选择要替换的一条");
        }
        putRule(rules, key, value);
    }

    public synchronized View reviewPermanent(String key, String expected, String replacementKey, boolean accept) {
        requireKey(key);
        State state = load();
        PermanentProposal proposal = validPermanentProposals(state).get(key);
        requireCurrent(proposal == null ? null : proposal.value(), expected);
        var longRules = readMarkdown();
        var permanent = readPreferences(PERMANENT_FILE);
        if (accept) setPermanent(permanent, key, proposal.value(), replacementKey);
        state.permanentProposals.remove(key);
        state.notices.values().removeIf(notice -> "permanent-proposal".equals(notice.kind()) && key.equals(notice.key()));
        state.longEvidence.remove(key);
        if (accept) {
            longRules.remove(key);
            notice(state, "permanent", key, proposal.value(), null);
            prunePermanentNotices(state, permanent);
            savePreferenceChanges(state, longRules, permanent);
        } else {
            state.longEvidence.put(key, newLongEvidence(proposal.value()));
            save(state);
        }
        return view();
    }

    public synchronized Proposal propose(String message, String previousMessage, String mode, String scope) {
        if (message == null || message.length() > 4000) throw invalid("记忆请求无效");
        var matcher = REMEMBER.matcher(message.strip());
        var habit = PERSIST_HABIT.matcher(message.strip());
        boolean remembers = matcher.matches();
        if (!remembers && !habit.matches()) return null;
        requireScope(mode, scope);
        String requested = remembers ? matcher.group(1) : "长期";
        String body = remembers ? matcher.group(2) : habit.group(1);
        var rule = parseRule(body);
        if (rule == null && body.matches("(?:(?:刚才|上面)(?:的)?(?:那个|那条|规则|偏好)?|这个习惯|这条规则)[。！!]?")
                && previousMessage != null && previousMessage.length() <= 4000) {
            rule = parseRule(previousMessage);
        }
        if (rule == null) throw invalid("请说明要记住的规则，例如「请记住，会议资料归入会议」");
        String value = validatedValue(rule.getKey(), rule.getValue());
        String key = canonicalKey(rule.getKey(), value);
        String level = requested == null ? "short" : switch (requested) {
            case "永久" -> "permanent";
            case "长期", "以后", "以后都" -> "long";
            case "只在本次对话", "本次对话里", "这次对话里" -> "temporary";
            default -> "short";
        };
        State state = load();
        expire(state);
        var longRules = readMarkdown();
        var permanent = readPreferences(PERMANENT_FILE);
        var old = capturedValues(key, value, temporaryRules(mode, scope), shortValues(state), longRules, permanent);
        Instant until = clock.instant().plus(PROPOSAL_TTL);
        var displayedOld = new LinkedHashMap<>(old);
        displayedOld.values().removeIf(java.util.Objects::isNull);
        Instant shortExpiry = clock.instant().plus(SHORT_TTL);
        Proposal card = new Proposal(UUID.randomUUID().toString(), key, value, level,
                "short".equals(level) ? shortExpiry : null, old.get(level), PERMANENT_LIMIT - permanent.size(),
                shortExpiry, Map.copyOf(displayedOld));
        pruneSessionMemory();
        if (pending.size() >= MAX_PENDING) pending.pollFirstEntry();
        pending.put(card.id(), new Pending(card, mode, scope, old, Map.copyOf(permanent), until, null, null));
        return card;
    }

    public synchronized Saved confirmProposal(String id, String level, String replacementKey) {
        pruneSessionMemory();
        Pending proposal = pending.get(id);
        if (proposal == null) throw invalid("记忆卡已失效，请重新提出");
        if (level == null || !List.of("temporary", "short", "long", "permanent").contains(level)) {
            throw invalid("未知记忆层级");
        }
        if (proposal.saved() != null) {
            if (level.equals(proposal.saved().level())
                    && java.util.Objects.equals(replacementKey, proposal.replacement())) return proposal.saved();
            throw invalid("这张记忆卡已经确认");
        }
        String key = proposal.card().key();
        String value = proposal.card().value();
        State state = load();
        expire(state);
        var longRules = readMarkdown();
        var permanent = readPreferences(PERMANENT_FILE);
        Map<String, String> local = temporaryRules(proposal.mode(), proposal.scope());
        var current = capturedValues(key, value, local, shortValues(state), longRules, permanent);
        if (!java.util.Objects.equals(current.get(level), proposal.old().get(level))
                || (replacementKey != null && !java.util.Objects.equals(
                        permanent.get(replacementKey), proposal.permanent().get(replacementKey)))) {
            throw new ApiException(HttpStatus.CONFLICT, "AI_MEMORY_CHANGED", "记忆已更新，请重新提出");
        }
        switch (level) {
            case "short" -> putShortPreference(key, value);
            case "long" -> putPreference(key, value);
            case "permanent" -> putPermanent(key, value, replacementKey);
            case "temporary" -> {
                var updated = new LinkedHashMap<>(local);
                putRule(updated, key, value);
                if (temporary.size() >= MAX_PENDING) temporary.pollFirstEntry();
                temporary.put(proposal.mode() + ":" + proposal.scope(),
                        new Temporary(Map.copyOf(updated), clock.instant().plus(PROPOSAL_TTL)));
            }
            default -> throw invalid("未知记忆层级");
        }
        var result = new Saved(key, value, level);
        pending.put(id, new Pending(proposal.card(), proposal.mode(), proposal.scope(), proposal.old(),
                proposal.permanent(), proposal.until(), result, replacementKey));
        return result;
    }

    public synchronized Map<String, String> chatPreferences(String scope) {
        var result = new LinkedHashMap<String, String>();
        var categories = new ArrayList<String>();
        temporaryRules("chat", scope).forEach((key, value) -> {
            if (isCategory(key)) categories.add(value);
            else result.put(key, value);
        });
        if (!categories.isEmpty()) result.put(CATEGORY, String.join("；", categories));
        return Map.copyOf(result);
    }

    /**
     * 为本轮聊天生成本机记忆的只读宿主视图。
     *
     * <p>普通闲聊只收到开关与条数；用户询问记忆或偏好时才读取有界的值。
     * 长期偏好文件仍由宿主校验和解析，Python 不获得路径或写入能力。</p>
     */
    public synchronized AiContracts.ChatMemoryContext chatContext(String message, String scope) {
        State state = load();
        expire(state);
        boolean relevant = message != null && CHAT_MEMORY_QUESTION.matcher(message).find();
        boolean includeValues = relevant && state.use;
        Map<String, String> temporary = scope == null ? Map.of() : temporaryRules("chat", scope);
        Map<String, String> longTerm = includeValues ? readMarkdown() : Map.of();
        Map<String, String> permanent = includeValues ? readPreferences(PERMANENT_FILE) : Map.of();
        Map<String, AiContracts.ChatMemoryEntry> shortTerm = includeValues
                ? shortEntries(state) : Map.of();
        Map<String, AiContracts.ChatMemoryEntry> candidates = includeValues
                ? candidateEntries(state) : Map.of();
        int temporaryCount = temporary.size();
        int shortTermCount = state.shortTerm.size();
        int longTermCount = longTerm.size();
        int permanentCount = permanent.size();
        int candidateCount = state.candidates.size();
        int proposalCount = state.proposals.size();
        int permanentProposalCount = validPermanentProposals(state).size();
        if (!includeValues) {
            return new AiContracts.ChatMemoryContext(
                    state.use, false, false,
                    temporaryCount, shortTermCount, longTermCount, permanentCount, candidateCount,
                    Map.of(), Map.of(), Map.of(), Map.of(), Map.of(),
                    proposalCount, permanentProposalCount, PERMANENT_LIMIT
            );
        }

        var budget = new int[]{CHAT_MEMORY_LIMIT};
        boolean[] truncated = new boolean[]{false};
        var boundedTemporary = bounded(temporary, budget, truncated);
        var boundedShort = boundedEntries(shortTerm, budget, truncated);
        var boundedLong = bounded(longTerm, budget, truncated);
        var boundedPermanent = bounded(permanent, budget, truncated);
        var boundedCandidates = boundedEntries(candidates, budget, truncated);
        return new AiContracts.ChatMemoryContext(
                true, true, truncated[0],
                temporaryCount, shortTermCount, longTermCount, permanentCount, candidateCount,
                boundedTemporary, boundedShort, boundedLong,
                boundedPermanent, boundedCandidates, proposalCount, permanentProposalCount, PERMANENT_LIMIT
        );
    }

    private Map<String, AiContracts.ChatMemoryEntry> shortEntries(State state) {
        var entries = new LinkedHashMap<String, AiContracts.ChatMemoryEntry>();
        state.shortTerm.forEach((key, rule) -> entries.put(key, new AiContracts.ChatMemoryEntry(
                key, rule.value(), rule.expiresAt(), rule.uses().size()
        )));
        return entries;
    }

    private Map<String, AiContracts.ChatMemoryEntry> candidateEntries(State state) {
        var entries = new LinkedHashMap<String, AiContracts.ChatMemoryEntry>();
        state.candidates.forEach((key, candidate) -> entries.put(key, new AiContracts.ChatMemoryEntry(
                key,
                candidate.value(),
                candidate.sessions().values().stream().max(Instant::compareTo).orElseThrow()
                        .plus(EVIDENCE_TTL),
                candidate.sessions().size()
        )));
        return entries;
    }

    private static Map<String, String> bounded(
            Map<String, String> source, int[] budget, boolean[] truncated
    ) {
        var result = new LinkedHashMap<String, String>();
        for (var entry : source.entrySet()) {
            if (budget[0] <= 0) {
                truncated[0] = true;
                break;
            }
            String value = truncateChatMemory(entry.getValue());
            if (!value.equals(entry.getValue())) truncated[0] = true;
            result.put(truncateChatMemory(entry.getKey()), value);
            budget[0]--;
        }
        return Map.copyOf(result);
    }

    private static Map<String, AiContracts.ChatMemoryEntry> boundedEntries(
            Map<String, AiContracts.ChatMemoryEntry> source, int[] budget, boolean[] truncated
    ) {
        var result = new LinkedHashMap<String, AiContracts.ChatMemoryEntry>();
        for (var entry : source.entrySet()) {
            if (budget[0] <= 0) {
                truncated[0] = true;
                break;
            }
            String value = truncateChatMemory(entry.getValue().value());
            if (!value.equals(entry.getValue().value())) truncated[0] = true;
            result.put(truncateChatMemory(entry.getKey()), new AiContracts.ChatMemoryEntry(
                    truncateChatMemory(entry.getValue().key()),
                    value,
                    entry.getValue().expiresAt(),
                    entry.getValue().evidenceCount()
            ));
            budget[0]--;
        }
        return Map.copyOf(result);
    }

    private static String truncateChatMemory(String value) {
        String safe = value == null ? "" : value;
        int count = safe.codePointCount(0, safe.length());
        if (count <= CHAT_MEMORY_VALUE_LIMIT) return safe;
        return safe.substring(0, safe.offsetByCodePoints(0, CHAT_MEMORY_VALUE_LIMIT)) + "…";
    }

    private Map<String, String> temporaryRules(String mode, String scope) {
        if (scope == null) return Map.of();
        requireScope(mode, scope);
        pruneSessionMemory();
        String id = mode + ":" + scope;
        Temporary local = temporary.get(id);
        if (local == null) return Map.of();
        temporary.put(id, new Temporary(local.rules(), clock.instant().plus(PROPOSAL_TTL)));
        return local.rules();
    }

    private void requireScope(String mode, String scope) {
        if (!("task".equals(mode) || "chat".equals(mode)) || scope == null || !scope.matches("[A-Za-z0-9_-]{8,100}")) {
            throw invalid("记忆会话标识无效");
        }
    }

    private void pruneSessionMemory() {
        Instant now = clock.instant();
        pending.values().removeIf(proposal -> !now.isBefore(proposal.until()));
        temporary.values().removeIf(local -> !now.isBefore(local.until()));
    }

    private Map.Entry<String, String> parseRule(String text) {
        var declared = declaredPreference(text.strip());
        return declared != null ? declared : declaredPreference("以后" + text.strip());
    }

    private Map<String, String> shortValues(State state) {
        var values = new LinkedHashMap<String, String>();
        state.shortTerm.forEach((key, rule) -> values.put(key, rule.value()));
        return values;
    }

    private Map<String, String> capturedValues(
            String key, String value, Map<String, String> local, Map<String, String> shortRules,
            Map<String, String> longRules, Map<String, String> permanent
    ) {
        var captured = new LinkedHashMap<String, String>();
        captured.put("temporary", matchingRule(local, key, value));
        captured.put("short", matchingRule(shortRules, key, value));
        captured.put("long", matchingRule(longRules, key, value));
        captured.put("permanent", matchingRule(permanent, key, value));
        return captured;
    }

    private static String matchingKey(Map<String, String> rules, String key, String value) {
        String canonical = canonicalKey(key, value);
        return rules.entrySet().stream().filter(entry -> canonicalKey(entry.getKey(), entry.getValue()).equals(canonical))
                .map(Map.Entry::getKey).findFirst().orElse(null);
    }

    private static String matchingRule(Map<String, String> rules, String key, String value) {
        String found = matchingKey(rules, key, value);
        return found == null ? null : rules.get(found);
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
        putRule(preferences, key, validatedValue(key, value));
        state.longEvidence.put(key, newLongEvidence(value));
        state.proposals.remove(key);
        state.shortTerm.remove(key);
        state.notices.values().removeIf(notice -> notice.key().equals(key));
        notice(state, "long", key, value, null);
        save(state, Map.of("preferences.md", preferenceBytes("AI 长期偏好", preferences)));
        return view();
    }

    public synchronized Snapshot snapshot(String goal) {
        return snapshot(goal, null);
    }

    /** 同一回合沿用一个已按层级合并的快照。 */
    public synchronized Snapshot snapshot(String goal, String scope) {
        try {
            if (!archiveGoal(goal)) return Snapshot.EMPTY;
            State state = load();
            expire(state);
            var selected = new LinkedHashMap<String, Selected>();
            if (state.use) {
                readMarkdown().forEach((key, value) -> selected.put(canonicalKey(key, value),
                        new Selected(key, value, "long", null)));
                state.shortTerm.forEach((key, rule) -> selected.put(canonicalKey(key, rule.value()),
                        new Selected(key, validatedValue(key, rule.value()), "short", rule.expiresAt())));
                readPreferences(PERMANENT_FILE).forEach((key, value) -> selected.put(canonicalKey(key, value),
                        new Selected(key, value, "permanent", null)));
            }
            temporaryRules("task", scope).forEach((key, value) -> selected.put(canonicalKey(key, value),
                    new Selected(key, value, "temporary", null)));
            var effective = new LinkedHashMap<String, String>();
            var shortRules = new LinkedHashMap<String, RuleRef>();
            var longRules = new LinkedHashMap<String, String>();
            var categories = new ArrayList<String>();
            var levels = List.of("temporary", "permanent", "short", "long");
            for (Selected item : selected.values().stream().sorted(
                    java.util.Comparator.comparingInt(item -> levels.indexOf(item.level()))).toList()) {
                if (isCategory(item.key())) {
                    if (categories.size() >= MAX_PREFERENCE_RULES) continue;
                    categories.add(item.value());
                } else effective.put(item.key(), item.value());
                if (state.upgrade && "short".equals(item.level())) {
                    shortRules.put(item.key(), new RuleRef(item.value(), item.expiresAt()));
                }
                if (state.upgrade && "long".equals(item.level())) longRules.put(item.key(), item.value());
            }
            if (!categories.isEmpty()) effective.put(CATEGORY, String.join("；", categories));
            return new Snapshot(Map.copyOf(effective), Map.copyOf(shortRules), Map.copyOf(longRules));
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
            String ruleKey = key;
            if (isCategory(key)) {
                Candidate legacy = state.candidates.get(CATEGORY);
                ShortRule active = state.shortTerm.get(CATEGORY);
                String legacyValue = legacy != null ? legacy.value() : active == null ? null : active.value();
                if (legacyValue != null && !canonicalKey(CATEGORY, legacyValue).equals(canonicalKey(key, value))) {
                    ruleKey = canonicalKey(key, value);
                }
            }
            recordCorrection(state, ruleKey, value);
            Candidate previous = state.candidates.get(ruleKey);
            var sessions = new LinkedHashMap<String, Instant>();
            if (previous != null && previous.value().equals(value)) sessions.putAll(previous.sessions());
            if (sessions.containsKey(conversationId)) return;
            String observedKey = ruleKey;
            ShortRule active = state.shortTerm.get(observedKey);
            if (active != null && !active.value().equals(value)
                    && canonicalKey(observedKey, active.value()).equals(canonicalKey(observedKey, value))) {
                state.shortTerm.remove(observedKey);
                state.proposals.remove(observedKey);
                state.notices.values().removeIf(notice -> notice.key().equals(observedKey)
                        && ("short".equals(notice.kind()) || "proposal".equals(notice.kind())));
            }
            sessions.put(conversationId, clock.instant());
            if (sessions.size() > MAX_EVIDENCE) sessions.pollFirstEntry();
            if (state.candidates.containsKey(observedKey) || state.candidates.size() < MAX_PREFERENCE_RULES) {
                state.candidates.put(observedKey, new Candidate(value, sessions));
            }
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
        used(matched, Map.of(), Map.of(), executionId, "");
    }

    public synchronized void used(Map<String, RuleRef> matched, Map<String, String> longMatches,
                                  Map<String, String> changed, String executionId, String session) {
        if (matched.isEmpty() && longMatches.isEmpty() && changed.isEmpty()) return;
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
            var preferences = readMarkdown();
            Instant now = clock.instant();
            String day = LocalDate.now(clock).toString();
            longMatches.forEach((key, value) -> {
                if (!value.equals(preferences.get(key)) || session.isBlank()) return;
                LongEvidence evidence = longEvidence(state, key, value);
                evidence.uses().entrySet().removeIf(entry -> entry.getValue().at().isBefore(now.minus(LONG_WINDOW)));
                evidence.uses().putIfAbsent(executionId, new Use(now, day, session));
                if (evidence.uses().size() > 64) {
                    evidence.uses().entrySet().stream().min(Map.Entry.comparingByValue(
                            java.util.Comparator.comparing(Use::at))).map(Map.Entry::getKey)
                            .ifPresent(evidence.uses()::remove);
                }
            });
            changed.forEach((key, value) -> {
                if (value.equals(preferences.get(key))) correctLong(state, key, value);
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
            state.longEvidence.forEach((key, evidence) -> {
                if (evidence.uses().remove(executionId) != null && permanentEligibility(evidence) == null) {
                    removePermanentProposal(state, key);
                }
            });
            save(state);
        });
    }

    private LongEvidence newLongEvidence(String value) {
        return new LongEvidence(value, clock.instant(), null, new LinkedHashMap<>());
    }

    private LongEvidence longEvidence(State state, String key, String value) {
        LongEvidence current = state.longEvidence.get(key);
        if (current == null || !value.equals(current.value())) {
            current = newLongEvidence(value);
            state.longEvidence.put(key, current);
            removePermanentProposal(state, key);
        }
        return current;
    }

    private void recordCorrection(State state, String key, String value) {
        var rules = readMarkdown();
        String existingKey = matchingKey(rules, key, value);
        if (existingKey != null && !value.equals(rules.get(existingKey))) {
            correctLong(state, existingKey, rules.get(existingKey));
        }
    }

    private void correctLong(State state, String key, String value) {
        LongEvidence current = longEvidence(state, key, value);
        state.longEvidence.put(key, new LongEvidence(value, current.stableSince(), clock.instant(), current.uses()));
        removePermanentProposal(state, key);
    }

    private void removePermanentProposal(State state, String key) {
        state.permanentProposals.remove(key);
        state.notices.values().removeIf(notice -> "permanent-proposal".equals(notice.kind()) && key.equals(notice.key()));
    }

    private PermanentProposal permanentEligibility(LongEvidence evidence) {
        Instant now = clock.instant();
        if (now.isBefore(evidence.stableSince().plus(LONG_WINDOW))
                || (evidence.lastCorrection() != null && now.isBefore(evidence.lastCorrection().plus(CORRECTION_WINDOW)))) {
            return null;
        }
        var recent = evidence.uses().values().stream()
                .filter(use -> !use.at().isBefore(now.minus(LONG_WINDOW)) && !use.at().isAfter(now)).toList();
        long days = recent.stream().map(Use::date).distinct().count();
        long sessions = recent.stream().map(Use::session).distinct().count();
        if (recent.size() < 30 || days < 15 || sessions < 10) return null;
        return new PermanentProposal(evidence.value(), recent.size(), days, sessions,
                evidence.stableSince(), evidence.lastCorrection());
    }

    private Map<String, PermanentProposal> validPermanentProposals(State state) {
        var rules = readMarkdown();
        var permanent = readPreferences(PERMANENT_FILE);
        var valid = new LinkedHashMap<String, PermanentProposal>();
        state.permanentProposals.forEach((key, pendingProposal) -> {
            LongEvidence evidence = state.longEvidence.get(key);
            if (evidence != null && pendingProposal.value().equals(rules.get(key))
                    && matchingKey(permanent, key, pendingProposal.value()) == null) {
                PermanentProposal current = permanentEligibility(evidence);
                if (current != null) valid.put(key, current);
            }
        });
        return valid;
    }

    private boolean hasPromotionEvidence(ShortRule rule) {
        return rule.uses().size() >= 5 && rule.uses().values().stream().distinct().count() >= 3;
    }

    synchronized void maintain() {
        State state = load();
        if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) return;
        expire(state);
        pruneSessionMemory();
        if (state.upgrade) {
            var preferences = readMarkdown();
            var permanent = readPreferences(PERMANENT_FILE);
            state.longEvidence.keySet().removeIf(key -> !preferences.containsKey(key));
            preferences.forEach((key, value) -> {
                LongEvidence evidence = longEvidence(state, key, value);
                evidence.uses().values().removeIf(use -> use.at().isBefore(clock.instant().minus(LONG_WINDOW)));
                PermanentProposal promotion = matchingRule(permanent, key, value) == null
                        ? permanentEligibility(evidence) : null;
                if (promotion == null) removePermanentProposal(state, key);
                else if (state.permanentProposals.put(key, promotion) == null) {
                    notice(state, "permanent-proposal", key, value, null);
                }
            });
            state.candidates.entrySet().removeIf(entry -> {
                String key = entry.getKey();
                Candidate candidate = entry.getValue();
                if (candidate.sessions().size() < 3 || state.shortTerm.containsKey(key)) return false;
                String value = validatedValue(key, candidate.value());
                if (!value.equals(matchingRule(preferences, key, value))
                        && !value.equals(matchingRule(permanent, key, value))) {
                    Instant now = clock.instant();
                    Instant expires = now.plus(SHORT_TTL);
                    state.shortTerm.put(key, new ShortRule(candidate.value(), expires, new LinkedHashMap<>(), now));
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
        try {
            return storage.load();
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private void save(State state) {
        save(state, Map.of());
    }

    private void save(State state, Map<String, byte[]> changes) {
        try {
            storage.save(state, changes);
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private LinkedHashMap<String, String> readMarkdown() {
        return readPreferences("preferences.md");
    }

    private LinkedHashMap<String, String> readPreferences(String filename) {
        Path path = memoryPath(filename);
        var preferences = new LinkedHashMap<String, String>();
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return preferences;
        try {
            for (String line : new String(read(path), java.nio.charset.StandardCharsets.UTF_8).lines().toList()) {
                if (!line.startsWith("- ")) continue;
                String text = line.substring(2);
                int delimiter = text.indexOf('：');
                if (delimiter < 0) delimiter = text.indexOf(':');
                if (delimiter < 0) throw invalid("记忆 Markdown 条目格式不受支持");
                String key = text.substring(0, delimiter).strip();
                String value = validatedValue(key, text.substring(delimiter + 1));
                if (preferences.keySet().stream().anyMatch(existing -> canonicalKey(existing, preferences.get(existing))
                        .equals(canonicalKey(key, value)))) {
                    throw invalid("记忆 Markdown 含有重复规则");
                }
                preferences.put(key, value);
            }
            int limit = PERMANENT_FILE.equals(filename) ? PERMANENT_LIMIT : MAX_PREFERENCE_RULES;
            if (preferences.size() > limit) throw invalid("记忆 Markdown 超出条数上限");
            return preferences;
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private void savePreferenceChanges(State state, Map<String, String> longRules, Map<String, String> permanent) {
        save(state, Map.of("preferences.md", preferenceBytes("AI 长期偏好", longRules),
                PERMANENT_FILE, preferenceBytes("AI 永久偏好", permanent)));
    }

    private byte[] preferenceBytes(String title, Map<String, String> preferences) {
        var markdown = new StringBuilder("# ").append(title).append('\n');
        preferences.forEach((key, value) -> markdown.append("- ").append(key).append("：")
                .append(value).append('\n'));
        return markdown.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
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
            int limit = fileLimit(path);
            byte[] bytes = stream.readNBytes(limit + 1);
            if (bytes.length > limit) throw unavailable();
            return bytes;
        }
    }

    private int fileLimit(Path path) {
        return AiMemoryMarkdownStore.JOURNAL.equals(path.getFileName().toString())
                ? AiMemoryMarkdownStore.JOURNAL_LIMIT : AiMemoryMarkdownStore.FILE_LIMIT;
    }

    private void write(Path path, byte[] bytes) throws IOException {
        if (bytes.length > fileLimit(path)) throw unavailable();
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
        boolean valid = switch (isCategory(key) ? CATEGORY : key) {
            case "日程范围" -> text.matches("(?:[1-9]|[12][0-9]|30)");
            case "同名文件" -> "禁止覆盖".equals(text);
            case "资料分类" -> {
                String[] parts = text.split("=", -1);
                yield parts.length == 2 && validName(parts[0]) && validName(parts[1])
                        && (!key.startsWith(CATEGORY_PREFIX) || canonicalKey(CATEGORY, text).equals(key));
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

    private static boolean isCategory(String key) {
        return CATEGORY.equals(key) || key.startsWith(CATEGORY_PREFIX);
    }

    private static String canonicalKey(String key, String value) {
        return isCategory(key) ? CATEGORY_PREFIX + value.split("=", 2)[0] : key;
    }

    private static void putRule(Map<String, String> rules, String key, String value) {
        rules.entrySet().removeIf(entry -> !key.equals(entry.getKey())
                && canonicalKey(key, value).equals(canonicalKey(entry.getKey(), entry.getValue())));
        if (!rules.containsKey(key) && rules.size() >= MAX_PREFERENCE_RULES) throw invalid("记忆条数已满");
        rules.put(key, value);
    }

    private static void requireKey(String key) {
        if (key == null || (!KEYS.contains(key) && !(key.startsWith(CATEGORY_PREFIX)
                && validName(key.substring(CATEGORY_PREFIX.length()))))) throw invalid("未知偏好字段");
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
        public LinkedHashMap<String, LongEvidence> longEvidence = new LinkedHashMap<>();
        public LinkedHashMap<String, PermanentProposal> permanentProposals = new LinkedHashMap<>();
    }

    public record Candidate(String value, Map<String, Instant> sessions) {}
    public record ShortRule(String value, Instant expiresAt, Map<String, String> uses, Instant effectiveAt) {
        public ShortRule(String value, Instant expiresAt, Map<String, String> uses) {
            this(value, expiresAt, uses, null);
        }
    }
    public record Notice(String id, String kind, String key, String value, Instant expiresAt) {}
    public record Greeting(Notice latest, int count) {}
    public record EntryView(String value, Instant expiresAt, int evidenceCount) {}
    public record View(boolean use, boolean upgrade, boolean greeting, Map<String, String> preferences,
                       Map<String, EntryView> shortTerm, Map<String, EntryView> candidates,
                       Map<String, String> proposals, Map<String, String> permanent,
                       Map<String, PermanentProposal> permanentProposals, int permanentLimit, SystemView system) {}
    public record RuleRef(String value, Instant expiresAt) {}
    public record Snapshot(Map<String, String> effective, Map<String, RuleRef> shortRules,
                           Map<String, String> longRules) {
        static final Snapshot EMPTY = new Snapshot(Map.of(), Map.of(), Map.of());
    }

    public record Proposal(String id, String key, String value, String level, Instant expiresAt,
                           String previous, int remaining, Instant shortExpiresAt,
                           Map<String, String> previousByLevel) {}
    public record Saved(String key, String value, String level) {}
    private record Pending(Proposal card, String mode, String scope, Map<String, String> old,
                           Map<String, String> permanent, Instant until, Saved saved, String replacement) {}
    private record Temporary(Map<String, String> rules, Instant until) {}
    private record Selected(String key, String value, String level, Instant expiresAt) {}
    public record SystemView(String version, String summary) {}
    public record Use(Instant at, String date, String session) {}
    public record LongEvidence(String value, Instant stableSince, Instant lastCorrection, Map<String, Use> uses) {}
    public record PermanentProposal(String value, long uses, long days, long sessions, Instant stableSince,
                                    Instant lastCorrection) {}
}
