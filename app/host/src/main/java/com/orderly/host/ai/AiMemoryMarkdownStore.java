package com.orderly.host.ai;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import com.fasterxml.jackson.databind.ObjectWriter;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** 本地 AI 记忆存储。每个数据目录由一个宿主服务实例串行访问。 */
final class AiMemoryMarkdownStore {
    static final String JOURNAL = "memory.pending";
    static final int FILE_LIMIT = 2 * 1024 * 1024;

    static final String STATE = "memory.json";
    private static final String SHORT = "short-term-preferences.md";
    private static final String CANDIDATES = "memory-candidates.md";
    private static final String PREFERENCES = "preferences.md";
    private static final String PERMANENT = "permanent-preferences.md";
    static final List<String> MARKDOWN_FILES = List.of(SHORT, CANDIDATES, PREFERENCES, PERMANENT);
    static final List<String> LAYOUT_FILES = List.of(STATE, SHORT, CANDIDATES, PREFERENCES, PERMANENT, JOURNAL);
    private static final List<String> JOURNAL_FILES = List.of(STATE, SHORT, CANDIDATES, PREFERENCES, PERMANENT);
    private static final int JOURNAL_VERSION = 1;
    private static final int JOURNAL_HEADER_SIZE = Integer.BYTES * (1 + JOURNAL_FILES.size());
    static final int JOURNAL_LIMIT = JOURNAL_HEADER_SIZE + JOURNAL_FILES.size() * FILE_LIMIT;

    private static final String SHORT_USES = "shortTermUses";
    private static final String FENCE = "```\n";
    private static final String SHORT_HEADER = "# AI 短期偏好\n\n```json\n";
    private static final String CANDIDATE_HEADER = "# AI 记忆候选\n\n```json\n";
    private static final byte[] IDLE = new byte[0];

    interface IO {
        /** 校验固定路径及其边界，有界读取。文件不存在时返回 null。 */
        byte[] read(String name) throws IOException;

        /** 校验目标和同目录临时路径，在发布前写完临时文件并原子替换目标。 */
        void write(String name, byte[] bytes) throws IOException;
    }

    private final ObjectMapper json;
    private final ObjectReader reader;
    private final ObjectWriter writer;
    private final IO io;

    AiMemoryMarkdownStore(ObjectMapper json, IO io) {
        this.json = json;
        this.reader = json.reader().with(
                DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
                DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY,
                DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS);
        this.writer = json.writerWithDefaultPrettyPrinter().without(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        this.io = io;
    }

    synchronized AiMemoryService.State load() throws IOException {
        recover();
        byte[] stateBytes = read(STATE);
        byte[] shortBytes = read(SHORT);
        byte[] candidateBytes = read(CANDIDATES);
        ObjectNode state = stateBytes == null ? json.createObjectNode() : parseObject(stateBytes, STATE);
        if (state.has(SHORT_USES)) {
            return assemble(state, shortBytes, candidateBytes);
        }
        if ((shortBytes != null && shortBytes.length != 0)
                || (candidateBytes != null && candidateBytes.length != 0)) {
            throw new IOException("Missing split AI memory metadata");
        }
        var legacy = json.treeToValue(state, AiMemoryService.State.class);
        if (stateBytes != null) {
            save(legacy);
        }
        return legacy;
    }

    void save(AiMemoryService.State state) throws IOException {
        save(state, Map.of());
    }

    synchronized void save(AiMemoryService.State state, Map<String, byte[]> preferences) throws IOException {
        var permanentUpdates = new LinkedHashMap<String, byte[]>();
        for (var entry : preferences.entrySet()) {
            String name = entry.getKey();
            if (!PREFERENCES.equals(name) && !PERMANENT.equals(name)) {
                throw new IOException("Unsupported AI memory preference file");
            }
            permanentUpdates.put(name, requireContents(name, entry.getValue()).clone());
        }

        ObjectNode metadata = parseObject(writer.writeValueAsBytes(state), STATE);
        ObjectNode shortTerm = requireObject(metadata.remove("shortTerm"), SHORT);
        ObjectNode candidates = requireObject(metadata.remove("candidates"), CANDIDATES);
        var uses = json.createObjectNode();
        var rules = shortTerm.fields();
        while (rules.hasNext()) {
            var entry = rules.next();
            ObjectNode rule = requireObject(entry.getValue(), SHORT);
            uses.set(entry.getKey(), requireObject(rule.remove("uses"), STATE));
        }
        metadata.set(SHORT_USES, uses);

        var updates = new LinkedHashMap<String, byte[]>();
        updates.put(STATE, requireContents(STATE, writer.writeValueAsBytes(metadata)));
        updates.put(SHORT, requireContents(SHORT, markdown(SHORT_HEADER, shortTerm)));
        updates.put(CANDIDATES, requireContents(CANDIDATES, markdown(CANDIDATE_HEADER, candidates)));
        updates.putAll(permanentUpdates);
        assemble(metadata, updates.get(SHORT), updates.get(CANDIDATES));

        recover();
        Map<String, byte[]> changes = changes(updates);
        if (changes.isEmpty()) {
            return;
        }
        // 此文件只在事务未完成时保存待发布的字节。提交后原子清空。
        io.write(JOURNAL, journal(updates));
        publish(changes);
    }

    private AiMemoryService.State assemble(ObjectNode metadata, byte[] shortBytes, byte[] candidateBytes)
            throws IOException {
        var state = metadata.deepCopy();
        if (state.has("shortTerm") || state.has("candidates")) {
            throw new IOException("Duplicate AI memory data");
        }
        ObjectNode uses = requireObject(state.remove(SHORT_USES), STATE);
        ObjectNode shortTerm = parseMarkdown(SHORT, SHORT_HEADER, shortBytes);
        ObjectNode candidates = parseMarkdown(CANDIDATES, CANDIDATE_HEADER, candidateBytes);
        var rules = shortTerm.fields();
        while (rules.hasNext()) {
            var entry = rules.next();
            ObjectNode rule = requireObject(entry.getValue(), SHORT);
            requireEntry(rule, "expiresAt", SHORT);
            requireTextValues(uses.get(entry.getKey()), STATE);
            rule.set("uses", uses.get(entry.getKey()));
        }
        if (uses.size() != shortTerm.size()) {
            throw new IOException("Mismatched short-term AI memory evidence");
        }
        for (JsonNode entry : candidates) {
            ObjectNode candidate = requireObject(entry, CANDIDATES);
            requireEntry(candidate, "sessions", CANDIDATES);
            requireTextValues(candidate.get("sessions"), CANDIDATES);
        }
        state.set("shortTerm", shortTerm);
        state.set("candidates", candidates);
        return json.treeToValue(state, AiMemoryService.State.class);
    }

    private static void requireEntry(ObjectNode entry, String detail, String name) throws IOException {
        boolean shortEntry = "expiresAt".equals(detail);
        boolean hasEffectiveAt = shortEntry && entry.has("effectiveAt");
        if (entry.size() != (hasEffectiveAt ? 3 : 2) || !entry.path("value").isTextual() || !entry.has(detail)
                || (shortEntry && !entry.path(detail).isTextual())
                || (hasEffectiveAt && !entry.path("effectiveAt").isTextual() && !entry.path("effectiveAt").isNull())) {
            throw new IOException("Invalid AI memory entry in " + name);
        }
    }

    private static void requireTextValues(JsonNode node, String name) throws IOException {
        for (JsonNode value : requireObject(node, name)) {
            if (!value.isTextual()) {
                throw new IOException("Invalid evidence in " + name);
            }
        }
    }

    private byte[] markdown(String header, ObjectNode contents) throws IOException {
        if (contents.isEmpty()) return IDLE;
        return (header + writer.writeValueAsString(contents) + "\n" + FENCE).getBytes(StandardCharsets.UTF_8);
    }

    private ObjectNode parseMarkdown(String name, String header, byte[] bytes) throws IOException {
        byte[] verified = requireContents(name, bytes);
        if (verified.length == 0) return json.createObjectNode();
        String contents = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(verified))
                .toString().replace("\r\n", "\n");
        if (!contents.startsWith(header) || !contents.endsWith(FENCE)) {
            throw new IOException("Invalid AI memory Markdown in " + name);
        }
        return requireObject(reader.readTree(contents.substring(header.length(), contents.length() - FENCE.length())),
                name);
    }

    private ObjectNode parseObject(byte[] bytes, String name) throws IOException {
        return requireObject(reader.readTree(bytes), name);
    }

    private static ObjectNode requireObject(JsonNode node, String name) throws IOException {
        if (!(node instanceof ObjectNode object)) {
            throw new IOException("Expected an AI memory object in " + name);
        }
        return object;
    }

    private byte[] read(String name) throws IOException {
        byte[] bytes = io.read(name);
        int limit = JOURNAL.equals(name) ? JOURNAL_LIMIT : FILE_LIMIT;
        if (bytes != null && bytes.length > limit) {
            throw new IOException("AI memory file exceeds its size limit: " + name);
        }
        return bytes;
    }

    private static byte[] requireContents(String name, byte[] bytes) throws IOException {
        if (bytes == null || bytes.length > FILE_LIMIT) {
            throw new IOException("Missing or oversized AI memory file: " + name);
        }
        return bytes;
    }

    private Map<String, byte[]> changes(Map<String, byte[]> updates) throws IOException {
        var changes = new LinkedHashMap<String, byte[]>();
        for (String name : JOURNAL_FILES) {
            if (updates.containsKey(name) && !Arrays.equals(read(name), updates.get(name))) {
                changes.put(name, updates.get(name));
            }
        }
        return changes;
    }

    private void publish(Map<String, byte[]> changes) throws IOException {
        for (var change : changes.entrySet()) {
            io.write(change.getKey(), change.getValue());
        }
        io.write(JOURNAL, IDLE);
    }

    private static byte[] journal(Map<String, byte[]> updates) {
        int size = JOURNAL_HEADER_SIZE + updates.values().stream().mapToInt(bytes -> bytes.length).sum();
        ByteBuffer buffer = ByteBuffer.allocate(size).putInt(JOURNAL_VERSION);
        for (String name : JOURNAL_FILES) {
            byte[] bytes = updates.get(name);
            buffer.putInt(bytes == null ? -1 : bytes.length);
            if (bytes != null) {
                buffer.put(bytes);
            }
        }
        return buffer.array();
    }

    private void recover() throws IOException {
        byte[] pending = read(JOURNAL);
        if (pending == null || pending.length == 0) {
            return;
        }
        ByteBuffer buffer = ByteBuffer.wrap(pending);
        if (buffer.remaining() < JOURNAL_HEADER_SIZE || buffer.getInt() != JOURNAL_VERSION) {
            throw new IOException("Invalid AI memory transaction");
        }
        var updates = new LinkedHashMap<String, byte[]>();
        for (String name : JOURNAL_FILES) {
            if (buffer.remaining() < Integer.BYTES) {
                throw new IOException("Truncated AI memory transaction");
            }
            int length = buffer.getInt();
            if (length == -1 && (PREFERENCES.equals(name) || PERMANENT.equals(name))) {
                continue;
            }
            if (length < 0 || length > FILE_LIMIT || length > buffer.remaining()) {
                throw new IOException("Invalid AI memory transaction contents");
            }
            byte[] contents = new byte[length];
            buffer.get(contents);
            updates.put(name, contents);
        }
        if (buffer.hasRemaining()) {
            throw new IOException("Unexpected data in AI memory transaction");
        }
        assemble(parseObject(updates.get(STATE), STATE), updates.get(SHORT), updates.get(CANDIDATES));
        publish(changes(updates));
    }
}
