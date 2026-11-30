package com.orderly.host.ai;

import com.fasterxml.jackson.databind.JsonNode;
import com.orderly.host.api.ApiException;
import com.orderly.host.system.SystemFeatureService;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** 仅转发文本对话。任务建议由用户另行提交给现有任务入口。 */
@RestController
@RequestMapping("/api/ai/chat")
public class AiChatController {
    private final AiServiceClient aiService;
    private final SystemFeatureService features;

    public AiChatController(AiServiceClient aiService, SystemFeatureService features) {
        this.aiService = aiService;
        this.features = features;
    }

    @PostMapping
    public AiContracts.ChatResponse chat(@RequestBody JsonNode request) {
        features.requireAiChatEnabled();
        if (request == null || !request.isObject() || !valid(request.get("message"), 4000)
                || !valid(request.get("clientRequestId"), 200)
                || request.size() != (request.has("conversationId") ? 3 : 2)) {
            throw invalid();
        }
        JsonNode conversation = request.get("conversationId");
        if (conversation != null && !conversation.isNull() && !valid(conversation, 200)) {
            throw invalid();
        }
        return aiService.chat(new AiContracts.ChatRequest(
                request.get("message").asText(),
                conversation == null || conversation.isNull() ? null : conversation.asText(),
                request.get("clientRequestId").asText()
        ));
    }

    @PostMapping("/reset")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void reset(@RequestBody JsonNode request) {
        if (request == null || !request.isObject() || request.size() != 1
                || !valid(request.get("conversationId"), 200)) {
            throw invalid();
        }
        aiService.resetChat(new AiContracts.ChatResetRequest(request.get("conversationId").asText()));
    }

    private boolean valid(JsonNode node, int limit) {
        if (node == null || !node.isTextual()) return false;
        String value = node.asText();
        return !value.isBlank() && value.codePointCount(0, value.length()) <= limit;
    }

    private ApiException invalid() {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_AI_CHAT", "AI 聊天请求格式非法");
    }
}
