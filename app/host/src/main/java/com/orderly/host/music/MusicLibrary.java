package com.orderly.host.music;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.api.ApiException;
import com.orderly.host.contract.OutputSchemaValidator;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.awt.Desktop;
import java.io.IOException;
import java.io.InputStream;
import java.nio.channels.Channels;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

@Component
public class MusicLibrary {
    private static final Logger LOG = LoggerFactory.getLogger(MusicLibrary.class);
    private static final LinkOption NO_LINKS = LinkOption.NOFOLLOW_LINKS;
    private static final Map<String, String> AUDIO_TYPES = Map.of(
            ".mp3", "audio/mpeg", ".wav", "audio/wav", ".flac", "audio/flac");
    private static final List<String> COVER_EXTENSIONS = List.of(".jpg", ".jpeg", ".png");
    private static final Pattern TRACK_ID = Pattern.compile("[a-f0-9]{64}");
    private static final Comparator<Path> BY_NAME = Comparator
            .comparing((Path path) -> path.getFileName().toString(), String.CASE_INSENSITIVE_ORDER)
            .thenComparing(path -> path.getFileName().toString());
    private static final Preferences DEFAULTS = new Preferences("SEQUENCE", false, false, 70, false);

    private final Path dataDirectory;
    private final Path musicDirectory;
    private final Path stateFile;
    private final ObjectMapper mapper;
    private final JsonNode preferencesSchema;
    private final JsonNode trackUpdateSchema;
    private final String startupId = UUID.randomUUID().toString();

    public MusicLibrary(@Value("${orderly.data-dir:.orderly-data}") String dataDirectory, ObjectMapper mapper)
            throws IOException {
        this.dataDirectory = Path.of(dataDirectory).toAbsolutePath().normalize();
        this.musicDirectory = this.dataDirectory.resolve("music");
        this.stateFile = this.dataDirectory.resolve("music-library.json");
        this.mapper = mapper;
        this.preferencesSchema = loadContract("music-preferences");
        this.trackUpdateSchema = loadContract("music-track-update");
    }

    public synchronized Snapshot snapshot() throws IOException {
        Map<String, Path> files = scan();
        return snapshot(readState(), files);
    }

    @EventListener(ApplicationReadyEvent.class)
    public void initializeDirectory() {
        try {
            ensureMusicDirectory();
        } catch (IOException exception) {
            LOG.warn("无法初始化当前实例的音乐目录");
        }
    }

    public synchronized Snapshot updatePreferences(JsonNode request) throws IOException {
        validate(preferencesSchema, request);
        JsonNode volume = request.get("volume");
        JsonNode limits = preferencesSchema.path("properties").path("volume");
        if (request.size() < preferencesSchema.path("minProperties").intValue() || (volume != null
                && (!volume.canConvertToInt() || volume.intValue() < limits.path("minimum").intValue()
                    || volume.intValue() > limits.path("maximum").intValue()))) {
            throw invalidRequest();
        }
        State current = readState();
        Preferences previous = current.preferences();
        Preferences preferences = new Preferences(
                request.path("mode").asText(previous.mode()),
                request.path("openingEnabled").asBoolean(previous.openingEnabled()),
                request.path("stopAfterOpening").asBoolean(previous.stopAfterOpening()),
                request.path("volume").asInt(previous.volume()),
                request.path("muted").asBoolean(previous.muted()));
        return save(new State(preferences, current.openingTrackId(), current.tracks()), scan());
    }

    public synchronized Snapshot updateTrack(JsonNode request) throws IOException {
        validate(trackUpdateSchema, request);
        String id = request.get("trackId").asText();
        String operation = request.get("operation").asText();
        Map<String, Path> files = scan();
        State state = readState();
        List<SavedTrack> order = reconcile(state.tracks(), files);
        String opening = state.openingTrackId();
        if ("CLEAR_OPENING".equals(operation) && id.equals(opening)) {
            return save(new State(state.preferences(), null, order), files);
        }
        int index = -1;
        for (int offset = 0; offset < order.size(); offset++) {
            if (id.equals(order.get(offset).id())) {
                index = offset;
                break;
            }
        }
        if (index < 0 || !files.containsKey(id)) {
            throw notFound();
        }
        SavedTrack track = order.get(index);
        switch (operation) {
            case "HIDE" -> order.set(index, new SavedTrack(id, true));
            case "RESTORE" -> order.set(index, new SavedTrack(id, false));
            case "MOVE_UP" -> move(order, files, index, -1);
            case "MOVE_DOWN" -> move(order, files, index, 1);
            case "SET_OPENING" -> {
                if (!state.preferences().openingEnabled() || track.hidden()) {
                    throw new ApiException(HttpStatus.CONFLICT, "MUSIC_OPENING_UNAVAILABLE", "请先启用开场歌曲并选择可见歌曲");
                }
                opening = id;
            }
            default -> throw new ApiException(HttpStatus.CONFLICT, "MUSIC_OPENING_CHANGED", "开场歌曲已变更，请刷新列表");
        }
        return save(new State(state.preferences(), opening, order), files);
    }

    public Audio audio(String id) throws IOException {
        Path path = song(id);
        return new Audio(AUDIO_TYPES.get(extension(path)), new FileSystemResource(path) {
            @Override
            public InputStream getInputStream() throws IOException {
                return openMusicFile(path);
            }

            @Override
            public long contentLength() throws IOException {
                return checkedAttributes(path).size();
            }
        });
    }

    public MusicArtwork.Picture cover(String id) throws IOException {
        Path audio = song(id);
        Path sidecar = indexCovers().get(stem(audio).toLowerCase(Locale.ROOT));
        if (sidecar != null && checkedAttributes(sidecar).size() <= MusicArtwork.MAX_IMAGE_BYTES) {
            try (InputStream input = openMusicFile(sidecar)) {
                MusicArtwork.Picture picture = MusicArtwork.picture(input.readNBytes(MusicArtwork.MAX_IMAGE_BYTES + 1));
                if (picture != null) {
                    return picture;
                }
            }
        }
        try (InputStream input = openMusicFile(audio)) {
            var picture = MusicArtwork.embedded(input, extension(audio));
            if (picture != null) {
                return picture;
            }
        }
        throw new ApiException(HttpStatus.NOT_FOUND, "MUSIC_COVER_NOT_FOUND", "这首歌曲没有可用封面");
    }

    public void openDirectory() throws IOException {
        ensureMusicDirectory();
        if (System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("windows")) {
            new ProcessBuilder("explorer.exe", musicDirectory.toString()).start();
            return;
        }
        if (!Desktop.isDesktopSupported() || !Desktop.getDesktop().isSupported(Desktop.Action.OPEN)) {
            throw new ApiException(HttpStatus.NOT_IMPLEMENTED, "MUSIC_OPEN_DIRECTORY_UNAVAILABLE", "当前运行环境无法打开文件夹");
        }
        Desktop.getDesktop().open(musicDirectory.toFile());
    }

    private Snapshot save(State state, Map<String, Path> files) throws IOException {
        requireRealDirectory(dataDirectory);
        Path temporary = stateFile.resolveSibling("music-library.json.tmp");
        try (var output = Files.newOutputStream(temporary,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, StandardOpenOption.WRITE, NO_LINKS)) {
            mapper.writeValue(output, state);
        }
        try {
            Files.move(temporary, stateFile, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (AtomicMoveNotSupportedException exception) {
            Files.move(temporary, stateFile, StandardCopyOption.REPLACE_EXISTING);
        }
        return snapshot(state, files);
    }

    private State readState() throws IOException {
        requireRealDirectory(dataDirectory);
        if (Files.notExists(stateFile, NO_LINKS)) {
            return new State(DEFAULTS, null, List.of());
        }
        try (InputStream input = Files.newInputStream(stateFile, NO_LINKS)) {
            State state = mapper.readValue(input, State.class);
            if (state == null || state.preferences() == null || state.tracks() == null
                    || state.tracks().stream().anyMatch(track -> track == null || !isTrackId(track.id()))
                    || (state.openingTrackId() != null && !isTrackId(state.openingTrackId()))) {
                throw new IOException("音乐设置格式无效");
            }
            validate(preferencesSchema, mapper.valueToTree(state.preferences()));
            return state;
        }
    }

    private Snapshot snapshot(State state, Map<String, Path> files) {
        List<Track> tracks = reconcile(state.tracks(), files).stream().filter(entry -> files.containsKey(entry.id())).map(entry -> {
            Path path = files.get(entry.id());
            return new Track(entry.id(), stem(path), AUDIO_TYPES.get(extension(path)), entry.hidden());
        }).toList();
        return new Snapshot(startupId, state.preferences(), state.openingTrackId(), tracks);
    }

    private static List<SavedTrack> reconcile(List<SavedTrack> saved, Map<String, Path> files) {
        Map<String, SavedTrack> order = new LinkedHashMap<>();
        for (SavedTrack track : saved) {
            order.put(track.id(), track);
        }
        files.keySet().forEach(id -> order.putIfAbsent(id, new SavedTrack(id, false)));
        return new ArrayList<>(order.values());
    }

    private static void move(List<SavedTrack> order, Map<String, Path> files, int index, int step) {
        if (order.get(index).hidden()) {
            return;
        }
        for (int target = index + step; target >= 0 && target < order.size(); target += step) {
            if (!order.get(target).hidden() && files.containsKey(order.get(target).id())) {
                order.set(target, order.set(index, order.get(target)));
                return;
            }
        }
    }

    private Map<String, Path> scan() throws IOException {
        Map<String, Path> result = new LinkedHashMap<>();
        for (Path path : directFiles()) {
            if (AUDIO_TYPES.containsKey(extension(path))) {
                result.put(id(path), path);
            }
        }
        return result;
    }

    private Map<String, Path> indexCovers() throws IOException {
        Map<String, Path> result = new HashMap<>();
        for (Path path : directFiles()) {
            if (COVER_EXTENSIONS.contains(extension(path))) {
                result.putIfAbsent(stem(path).toLowerCase(Locale.ROOT), path);
            }
        }
        return result;
    }

    private List<Path> directFiles() throws IOException {
        requireRealDirectory(dataDirectory);
        if (Files.notExists(musicDirectory, NO_LINKS)) {
            return List.of();
        }
        requireRealDirectory(musicDirectory);
        try (var entries = Files.list(musicDirectory)) {
            return entries.filter(path -> Files.isRegularFile(path, NO_LINKS)).sorted(BY_NAME).toList();
        }
    }

    private void ensureMusicDirectory() throws IOException {
        Files.createDirectories(dataDirectory);
        requireRealDirectory(dataDirectory);
        Files.createDirectories(musicDirectory);
        requireRealDirectory(musicDirectory);
    }

    private static void requireRealDirectory(Path directory) throws IOException {
        if (!Files.isDirectory(directory, NO_LINKS) || !directory.equals(directory.toRealPath())) {
            throw new IOException("音乐数据目录必须是实例数据目录下的本地目录");
        }
    }

    private BasicFileAttributes checkedAttributes(Path path) throws IOException {
        requireRealDirectory(dataDirectory);
        requireRealDirectory(musicDirectory);
        var attributes = Files.readAttributes(path, BasicFileAttributes.class, NO_LINKS);
        if (!attributes.isRegularFile() || !path.equals(path.toRealPath())
                || !musicDirectory.equals(path.getParent())) {
            throw notFound();
        }
        return attributes;
    }

    private InputStream openMusicFile(Path path) throws IOException {
        checkedAttributes(path);
        return Channels.newInputStream(FileChannel.open(path, StandardOpenOption.READ, NO_LINKS));
    }

    private Path song(String id) throws IOException {
        if (!isTrackId(id)) {
            throw notFound();
        }
        Path path = scan().get(id);
        if (path == null) {
            throw notFound();
        }
        checkedAttributes(path);
        return path;
    }

    private JsonNode loadContract(String name) throws IOException {
        try (var input = new ClassPathResource("contracts/" + name + ".schema.json").getInputStream()) {
            return mapper.readTree(input);
        }
    }

    private static void validate(JsonNode schema, JsonNode request) {
        try {
            OutputSchemaValidator.validateHostPayload(schema, request);
        } catch (IllegalArgumentException exception) {
            throw invalidRequest();
        }
    }

    private static ApiException invalidRequest() {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_MUSIC_REQUEST", "音乐设置参数无效");
    }

    private static String id(Path path) {
        try {
            var digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(path.getFileName().toString().getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
    }

    private static boolean isTrackId(String id) {
        return id != null && TRACK_ID.matcher(id).matches();
    }

    private static String extension(Path path) {
        String name = path.getFileName().toString();
        int dot = name.lastIndexOf('.');
        return dot < 0 ? "" : name.substring(dot).toLowerCase(Locale.ROOT);
    }

    private static String stem(Path path) {
        String name = path.getFileName().toString();
        return name.substring(0, name.lastIndexOf('.'));
    }

    private static ApiException notFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "MUSIC_TRACK_NOT_FOUND", "找不到音乐文件，请刷新列表");
    }

    public record Preferences(String mode, boolean openingEnabled, boolean stopAfterOpening, int volume, boolean muted) {}

    public record Track(String id, String title, String mediaType, boolean hidden) {}

    public record Snapshot(String startupId, Preferences preferences, String openingTrackId, List<Track> tracks) {}

    public record Audio(String type, FileSystemResource resource) {}

    record State(Preferences preferences, String openingTrackId, List<SavedTrack> tracks) {}

    record SavedTrack(String id, boolean hidden) {}
}
