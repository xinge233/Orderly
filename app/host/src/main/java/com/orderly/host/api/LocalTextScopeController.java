package com.orderly.host.api;

import com.orderly.host.runtime.LocalTextIndex;
import com.orderly.host.runtime.WorkspaceRuntime;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

/** 仅允许人工显式变更当前进程的索引授权，不作为模型动作注册。 */
@RestController
@RequestMapping("/api/local-text/{moduleId}/scopes")
public final class LocalTextScopeController {
    private final LocalTextIndex index;
    private final WorkspaceRuntime runtime;

    public LocalTextScopeController(LocalTextIndex index, WorkspaceRuntime runtime) {
        this.index = index;
        this.runtime = runtime;
    }

    public record ScopeRequest(String category, String format, Boolean enable, boolean confirmed) {}

    @GetMapping
    public Map<String, Object> scopes(@PathVariable String moduleId) {
        return Map.of("scopes", index.scopes(moduleId));
    }

    @PostMapping
    public Map<String, Object> update(@RequestHeader("X-Orderly-Action") String header,
            @PathVariable String moduleId, @RequestBody ScopeRequest request) {
        if (!"set-local-text-scope".equals(header) || !request.confirmed() || request.enable() == null)
            throw new IllegalArgumentException("请在本机明确确认或撤销正文检索范围");
        index.configure(moduleId, request.category(), request.format(), request.enable(), runtime);
        return scopes(moduleId);
    }
}
