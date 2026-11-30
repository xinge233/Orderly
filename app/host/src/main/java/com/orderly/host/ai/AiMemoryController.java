package com.orderly.host.ai;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** 本机设置和开屏问候。 */
@RestController
@RequestMapping("/api/ai/memory")
public class AiMemoryController {
    private final AiMemoryService memory;

    public AiMemoryController(AiMemoryService memory) {
        this.memory = memory;
    }

    @GetMapping
    public AiMemoryService.View view() {
        return memory.view();
    }

    @PutMapping("/settings")
    public AiMemoryService.View settings(@RequestBody Settings request) {
        return memory.settings(request.use(), request.upgrade(), request.greeting());
    }

    @PutMapping("/preference")
    public AiMemoryService.View preference(@RequestBody Preference request) {
        return memory.putPreference(request.key(), request.value());
    }

    @PutMapping("/short")
    public AiMemoryService.View shortPreference(@RequestBody Preference request) {
        return memory.putShortPreference(request.key(), request.value());
    }

    @PostMapping("/entry")
    public AiMemoryService.View entry(@RequestBody Entry request) {
        return "accept".equals(request.kind())
                ? memory.accept(request.key(), request.value())
                : memory.remove(request.kind(), request.key(), request.value());
    }

    @GetMapping("/greeting")
    public AiMemoryService.Greeting greeting() {
        return memory.greeting();
    }

    @PostMapping("/greeting/seen")
    public void seen(@RequestBody Seen request) {
        memory.acknowledge(request.id());
    }

    public record Settings(boolean use, boolean upgrade, boolean greeting) {}
    public record Preference(String key, String value) {}
    public record Entry(String kind, String key, String value) {}
    public record Seen(String id) {}
}
