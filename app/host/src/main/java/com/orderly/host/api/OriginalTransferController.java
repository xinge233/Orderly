package com.orderly.host.api;

import com.orderly.host.execution.AiActionService;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.runtime.OriginalReview;
import com.orderly.host.runtime.OriginalTransfers;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** 只接受声明过的原件动作。确认端仅收一次性标识，不再接收可变的来源或目标。 */
@RestController
@RequestMapping("/api/original-transfers")
public final class OriginalTransferController {
    private final OriginalTransfers transfers;
    private final AiActionService actions;
    private final Map<String, Pending> pending = new HashMap<>();

    public OriginalTransferController(OriginalTransfers transfers, AiActionService actions) {
        this.transfers = transfers;
        this.actions = actions;
    }

    public record Prepare(String moduleId, String actionId, Map<String, Object> arguments) {}
    public record Confirm(boolean confirmed) {}
    private record Pending(String owner, AiActionService.ActionCall call, OriginalReview review) {}

    @PostMapping
    public synchronized Map<String, Object> preview(@RequestHeader("X-Orderly-Action") String header,
                                                    @RequestBody Prepare body) {
        if (!"preview-original-transfer".equals(header) || body.moduleId() == null || body.moduleId().isBlank()
                || body.actionId() == null || body.actionId().isBlank()) {
            throw new IllegalArgumentException("请从本机模块发起原件传递");
        }
        pending.values().removeIf(item -> !Instant.now().isBefore(item.review().expiresAt()));
        if (pending.size() >= 128) throw new IllegalArgumentException("待确认请求过多，请稍后重试");
        var call = transfers.localCall(body.actionId(), body.arguments());
        String token = UUID.randomUUID().toString();
        var review = transfers.review(token, List.of(call), body.moduleId());
        if (review == null) throw new IllegalArgumentException("该动作不是原件传递");
        pending.put(token, new Pending(body.moduleId(), call, review));
        return Map.of("token", token, "description", review.description(0, ""), "expiresAt", review.expiresAt());
    }

    @PostMapping("/{token}/confirm")
    public ExecutionRecord confirm(@RequestHeader("X-Orderly-Action") String header, @PathVariable String token,
                                   @RequestBody Confirm body) {
        if (!"confirm-original-transfer".equals(header) || !body.confirmed()) {
            throw new IllegalArgumentException("原件传递需要本机用户确认");
        }
        Pending item;
        synchronized (this) {
            item = pending.remove(token);
        }
        if (item == null) throw new ApiException(HttpStatus.CONFLICT, "ORIGINAL_REVIEW_EXPIRED", "请重新预览原件传递");
        var call = item.call();
        return transfers.confirm(item.review(), token, item.owner(),
                () -> actions.executeModuleControl(call.moduleId(), call.actionId(), call.arguments(), true));
    }
}
