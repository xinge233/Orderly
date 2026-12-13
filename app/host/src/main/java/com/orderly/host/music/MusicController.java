package com.orderly.host.music;

import com.fasterxml.jackson.databind.JsonNode;
import com.orderly.host.api.ApiError;
import com.orderly.host.api.ApiException;
import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;

@RestController
@RequestMapping("/api/music")
public class MusicController {
    private final MusicLibrary library;

    public MusicController(MusicLibrary library) {
        this.library = library;
    }

    @GetMapping
    public ResponseEntity<MusicLibrary.Snapshot> snapshot() throws IOException {
        return local(MediaType.APPLICATION_JSON).body(library.snapshot());
    }

    @PutMapping("/preferences")
    public MusicLibrary.Snapshot preferences(@RequestBody JsonNode request) throws IOException {
        return library.updatePreferences(request);
    }

    @PostMapping("/tracks")
    public MusicLibrary.Snapshot track(@RequestBody JsonNode request) throws IOException {
        return library.updateTrack(request);
    }

    @PostMapping("/open-directory")
    public ResponseEntity<Void> openDirectory(@RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action)
            throws IOException {
        if (!"open-music-directory".equals(action)) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_MUSIC_REQUEST", "缺少打开音乐文件夹的操作请求头");
        }
        library.openDirectory();
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/tracks/{id}/audio")
    public ResponseEntity<Resource> audio(@PathVariable String id) throws IOException {
        var audio = library.audio(id);
        return local(MediaType.parseMediaType(audio.type())).body(audio.resource());
    }

    @GetMapping("/tracks/{id}/cover")
    public ResponseEntity<byte[]> cover(@PathVariable String id) throws IOException {
        var picture = library.cover(id);
        return local(MediaType.parseMediaType(picture.type())).body(picture.bytes());
    }

    @ExceptionHandler(IOException.class)
    public ResponseEntity<ApiError> handleIoFailure() {
        return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                .body(ApiError.of("MUSIC_STORAGE_UNAVAILABLE", "无法读取或保存音乐，请检查音乐目录和实例数据权限"));
    }

    private static ResponseEntity.BodyBuilder local(MediaType type) {
        return ResponseEntity.ok().contentType(type).cacheControl(CacheControl.noStore())
                .header("Cross-Origin-Resource-Policy", "same-origin").header("X-Content-Type-Options", "nosniff");
    }
}
