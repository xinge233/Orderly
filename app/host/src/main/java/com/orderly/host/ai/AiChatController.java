package com.orderly.host.ai;

import com.fasterxml.jackson.databind.JsonNode;
import com.orderly.host.api.ApiException;
import com.orderly.host.runtime.ChatAttachmentExtractor;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.RequestHeader;

import java.io.IOException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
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

    private final AiMemoryService memory;
    private final AiProductContext productContext;

    public AiChatController(AiServiceClient aiService, SystemFeatureService features, AiMemoryService memory,
                            AiProductContext productContext) {
        this.aiService = aiService;
        this.features = features;
        this.memory = memory;
        this.productContext = productContext;
    }

    @PostMapping
    public AiContracts.ChatResponse chat(@RequestBody JsonNode request) {
        features.requireAiChatEnabled();
        if (request == null || !request.isObject() || !valid(request.get("message"), 4000)
                || !valid(request.get("clientRequestId"), 200)
                || request.size() != 2 + (request.has("conversationId") ? 1 : 0)
                    + (request.has("memoryContextId") ? 1 : 0)
                    + (request.has("attachmentContext") ? 1 : 0)) {
            throw invalid();
        }
        JsonNode conversation = request.get("conversationId");
        if (conversation != null && !conversation.isNull() && !valid(conversation, 200)) {
            throw invalid();
        }
        JsonNode scope = request.get("memoryContextId");
        if (scope != null && !valid(scope, 100)) throw invalid();
        var attachments = request.has("attachmentContext")
                ? parseAttachments(request.get("attachmentContext")) : null;
        String message = request.get("message").asText();
        AiContracts.ChatResponse response = aiService.chat(new AiContracts.ChatRequest(
                message,
                conversation == null || conversation.isNull() ? null : conversation.asText(),
                request.get("clientRequestId").asText(),
                memory.chatPreferences(scope == null ? null : scope.asText()),
                productContext.capture(message),
                attachments
        ));
        if (attachments == null) memory.observe(message, "chat:" + response.conversationId());
        return response;
    }

    @PostMapping(value = "/attachment-preview", consumes = "application/octet-stream")
    public ResponseEntity<ChatAttachmentExtractor.Preview> preview(
            @RequestHeader("X-Orderly-Chat-File") String encodedName, HttpServletRequest request) throws IOException {
        features.requireAiChatEnabled();
        String name;
        try {
            name = URLDecoder.decode(encodedName, StandardCharsets.UTF_8);
        } catch (IllegalArgumentException exception) {
            throw invalid();
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(ChatAttachmentExtractor.extract(name, request.getInputStream()));
    }

    private AiContracts.ChatAttachmentContext parseAttachments(JsonNode node) {
        if (!node.isObject() || node.size() != 2) throw invalid();
        JsonNode version = node.path("settingsVersion");
        JsonNode files = node.path("files");
        if (!version.isIntegralNumber() || !version.canConvertToLong()
                || version.asLong() < 1 || version.asLong() > 9007199254740991L
                || !files.isArray() || files.isEmpty() || files.size() > 3) throw invalid();
        var attachments = new ArrayList<AiContracts.ChatAttachment>();
        int size = 0;
        for (JsonNode file : files) {
            if (!file.isObject() || file.size() != 3
                    || !file.path("name").isTextual()
                    || !ChatAttachmentExtractor.validName(file.path("name").asText())
                    || !valid(file.get("text"), ChatAttachmentExtractor.MAX_TEXT)
                    || !file.path("truncated").isBoolean()) throw invalid();
            String content = file.path("text").asText();
            size += content.codePointCount(0, content.length());
            if (size > 16000 || content.indexOf(0) >= 0) throw invalid();
            attachments.add(new AiContracts.ChatAttachment(file.path("name").asText(),
                    content, file.path("truncated").asBoolean()));
        }
        return new AiContracts.ChatAttachmentContext(version.asLong(), attachments);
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
