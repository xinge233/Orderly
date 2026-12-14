package com.orderly.host.api;

import com.orderly.host.runtime.LocalRuleService;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

/** 浏览器变更受同源过滤和显式确认保护。请求不得附带或重写待执行动作。 */
@RestController
@RequestMapping("/api/local-rules/{owner}")
public final class LocalRuleController {
    private final LocalRuleService rules;
    public LocalRuleController(LocalRuleService rules) { this.rules = rules; }
    public record Change(String operation, String planId, boolean confirmed) {}

    @GetMapping
    public Map<String, Object> list(@PathVariable String owner) {
        return rules.list(owner);
    }

    @PostMapping("/{id}")
    public Map<String, Object> change(@PathVariable String owner, @PathVariable String id,
            @RequestHeader("X-Orderly-Action") String header, @RequestBody Change change) {
        if (!"manage-local-rule".equals(header) || !change.confirmed()) {
            throw new IllegalArgumentException("请在本机确认这次规则操作");
        }
        return rules.change(owner, id, change.operation(), change.planId());
    }
}
