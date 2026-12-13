package com.orderly.host.music;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.api.ApiExceptionHandler;
import com.orderly.host.api.BrowserMutationOriginFilter;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HexFormat;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class MusicControllerTest {
    private static final byte[] AUDIO = {1, 2, 3, 4, 5};
    private static final byte[] COVER = HexFormat.of().parseHex("89504e470d0a1a0a");

    @TempDir
    Path data;
    private final ObjectMapper mapper = new ObjectMapper();
    private MusicLibrary library;
    private MockMvc mvc;
    private Path music;

    @BeforeEach
    void setUp() throws Exception {
        library = new MusicLibrary(data.toString(), mapper);
        library.initializeDirectory();
        music = data.resolve("music");
        Files.write(music.resolve("晨光.mp3"), AUDIO);
        Files.write(music.resolve("晨光.png"), COVER);
        Files.write(music.resolve("夜航.flac"), AUDIO);
        Files.write(music.resolve("雨声.wav"), AUDIO);
        Files.writeString(music.resolve("说明.txt"), "ignore");
        mvc = MockMvcBuilders.standaloneSetup(new MusicController(library))
                .addFilters(new BrowserMutationOriginFilter())
                .setControllerAdvice(new ApiExceptionHandler())
                .build();
    }

    @Test
    void sameOriginMediaSupportsRangesAndCoverFallback() throws Exception {
        mvc.perform(get("/api/music")).andExpect(status().isOk())
                .andExpect(jsonPath("$.tracks.length()").value(3))
                .andExpect(jsonPath("$.preferences.openingEnabled").value(false));
        String id = trackId("晨光");
        mvc.perform(get("/api/music/tracks/{id}/audio", id).header("Range", "bytes=1-2"))
                .andExpect(status().isPartialContent())
                .andExpect(header().string("Content-Range", "bytes 1-2/5"))
                .andExpect(header().string("Cross-Origin-Resource-Policy", "same-origin"))
                .andExpect(content().bytes(new byte[]{2, 3}));
        mvc.perform(get("/api/music/tracks/{id}/audio", id).header("Range", "bytes=9-10"))
                .andExpect(status().isRequestedRangeNotSatisfiable());
        mvc.perform(get("/api/music/tracks/{id}/cover", id))
                .andExpect(status().isOk()).andExpect(content().contentType(MediaType.IMAGE_PNG))
                .andExpect(content().bytes(COVER));
        mvc.perform(get("/api/music/tracks/{id}/cover", trackId("雨声"))).andExpect(status().isNotFound());
        mvc.perform(get("/api/music/tracks/{id}/audio", "ignored")).andExpect(status().isNotFound());
    }

    @Test
    void hiddenTracksRetainTheirOrderAndFilesAcrossChangesAndRestarts() throws Exception {
        String id = trackId("晨光");
        Path moved = data.resolve("测试暂存.mp3");
        update("HIDE", id).andExpect(status().isOk());
        Files.move(music.resolve("晨光.mp3"), moved);
        String target = library.snapshot().tracks().getLast().id();
        update("MOVE_UP", target).andExpect(status().isOk());
        Files.move(moved, music.resolve("晨光.mp3"));
        var reopened = new MusicLibrary(data.toString(), mapper);
        var hidden = reopened.snapshot().tracks();
        var stored = hidden.stream().filter(track -> track.id().equals(id)).findFirst().orElseThrow();
        assertTrue(stored.hidden());
        update("RESTORE", id).andExpect(status().isOk())
                .andExpect(jsonPath("$.tracks[" + hidden.indexOf(stored) + "].id").value(id))
                .andExpect(jsonPath("$.tracks[" + hidden.indexOf(stored) + "].hidden").value(false));
        assertArrayEquals(AUDIO, Files.readAllBytes(music.resolve("晨光.mp3")));
        assertArrayEquals(COVER, Files.readAllBytes(music.resolve("晨光.png")));
    }

    @Test
    void musicPreferencesValidateChangesAndGuardOpeningSelection() throws Exception {
        String id = trackId("晨光");
        update("SET_OPENING", id).andExpect(status().isConflict());
        mvc.perform(put("/api/music/preferences").header("Origin", "http://example.test")
                .contentType(MediaType.APPLICATION_JSON).content("{\"openingEnabled\":true}"))
                .andExpect(status().isForbidden());
        mvc.perform(put("/api/music/preferences").contentType(MediaType.APPLICATION_JSON).content("{\"volume\":101}"))
                .andExpect(status().isBadRequest());
        mvc.perform(put("/api/music/preferences").contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isBadRequest());
        mvc.perform(put("/api/music/preferences").contentType(MediaType.APPLICATION_JSON)
                .content("{\"openingEnabled\":true,\"stopAfterOpening\":true,\"mode\":\"REVERSE\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.preferences.volume").value(70));
        update("SET_OPENING", id).andExpect(status().isOk()).andExpect(jsonPath("$.openingTrackId").value(id));
        update("HIDE", id).andExpect(status().isOk()).andExpect(jsonPath("$.openingTrackId").value(id));
        update("SET_OPENING", id).andExpect(status().isConflict());
    }

    private String trackId(String title) throws Exception {
        return library.snapshot().tracks().stream().filter(track -> track.title().equals(title))
                .findFirst().orElseThrow().id();
    }

    private ResultActions update(String operation, String id) throws Exception {
        return mvc.perform(post("/api/music/tracks").contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(new TrackUpdate(operation, id))));
    }

    record TrackUpdate(String operation, String trackId) {}
}
