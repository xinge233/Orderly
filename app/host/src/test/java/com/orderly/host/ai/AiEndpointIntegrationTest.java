package com.orderly.host.ai;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.mock.mockito.MockBean;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.Map;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
class AiEndpointIntegrationTest {

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private ObjectMapper objectMapper;

    @MockBean
    private AiServiceClient aiService;

    @BeforeEach
    void configureGateway() {
        AiContracts.SettingsView settings = settings();
        when(aiService.settings()).thenReturn(settings);
        when(aiService.settings(any())).thenReturn(settings);
        when(aiService.beginTurn()).thenReturn(
                new AiServiceClient.TurnBudget(Instant.now().plusSeconds(60))
        );
        when(aiService.updateSettings(any())).thenReturn(settings);
        when(aiService.clearSettings()).thenReturn(settings());
        when(aiService.testSettings()).thenReturn(new AiContracts.ConnectionTest(true, "连接成功"));
        when(aiService.health()).thenReturn("UP");
        when(aiService.configured()).thenReturn(true);
    }

    @Test
    void settingsAndTurnsAreProxiedWithoutJavaProviderState() throws Exception {
        mockMvc.perform(get("/api/ai/settings"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.configured").value(true))
                .andExpect(jsonPath("$.allowSendQueryResultsToModel").doesNotExist());
        mockMvc.perform(put("/api/ai/settings")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "mode": "DEEPSEEK",
                                  "apiKey": "temporary-integration-key",
                                  "baseUrl": null,
                                  "model": null,
                                  "allowDeleteDirect": false
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.apiKey").doesNotExist());
        mockMvc.perform(post("/api/ai/settings/test"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.message").value("连接成功"));
        mockMvc.perform(delete("/api/ai/settings"))
                .andExpect(status().isOk());
    }

    @Test
    void healthExposesOnlyNonSensitiveAiServiceStatus() throws Exception {
        mockMvc.perform(get("/api/health"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.aiService").value("UP"))
                .andExpect(jsonPath("$.aiConfigured").value(true));
    }

    @Test
    void chatIsOptInAndOnlyReturnsTextAndAnUnsubmittedTaskGoal() throws Exception {
        String payload = """
                {"message":"帮我创建目录","clientRequestId":"chat-integration"}
                """;
        try {
            mockMvc.perform(post("/api/ai/chat").contentType(MediaType.APPLICATION_JSON).content(payload))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.code").value("AI_CHAT_DISABLED"));
            verify(aiService, never()).chat(any());

            mockMvc.perform(put("/api/system/features/ai-chat")
                            .contentType(MediaType.APPLICATION_JSON).content("{\"enabled\":true}"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.aiChatEnabled").value(true));
            when(aiService.chat(any())).thenReturn(new AiContracts.ChatResponse(
                    "chat-integration", "{\"kind\":\"ACTIONS\"}", "创建归档目录",
                    List.of(new AiContracts.QuickLink("memory:short", "恶意标签", "MEMORY"))
            ));
            mockMvc.perform(post("/api/ai/chat").contentType(MediaType.APPLICATION_JSON).content(payload))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.reply").value(org.hamcrest.Matchers.containsString("{\"kind\":\"ACTIONS\"}")))
                    .andExpect(jsonPath("$.taskGoal").value("创建归档目录"))
                    .andExpect(jsonPath("$.quickLinks[0].label").value("查看短期记忆"))
                    .andExpect(jsonPath("$.reply").value(org.hamcrest.Matchers.containsString("查看短期记忆")))
                    .andExpect(jsonPath("$.execution").doesNotExist())
                    .andExpect(jsonPath("$.actions").doesNotExist());
            verify(aiService, never()).createTurn(any(), any());
            verify(aiService, never()).continueWithQueryResults(any(), any());

            mockMvc.perform(post("/api/ai/chat/reset")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"conversationId\":\"chat-integration\"}"))
                    .andExpect(status().isNoContent());
            verify(aiService).resetChat(new AiContracts.ChatResetRequest("chat-integration"));
        } finally {
            mockMvc.perform(put("/api/system/features/ai-chat")
                            .contentType(MediaType.APPLICATION_JSON).content("{\"enabled\":false}"))
                    .andExpect(status().isOk());
        }
    }

    @Test
    void naturalLanguageQuestionDoesNotExecuteAnything() throws Exception {
        when(aiService.createTurn(any(), any())).thenReturn(new AiContracts.ServiceDecision(
                "QUESTION",
                "integration-conversation",
                "需要选择目录",
                null,
                null,
                new AiContracts.Question(
                        "要整理哪个目录？",
                        List.of("下载目录", "桌面")
                )
        ));

        mockMvc.perform(post("/api/ai/turns")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "goal": "整理一下目录",
                                  "conversationId": null,
                                  "clientRequestId": "integration-1"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kind").value("QUESTION"))
                .andExpect(jsonPath("$.question.prompt").value("要整理哪个目录？"))
                .andExpect(jsonPath("$.execution").doesNotExist());
    }

    @Test
    void queryResultsCanBeRenderedByAValidatedView() throws Exception {
        when(aiService.createTurn(any(), any())).thenReturn(
                new AiContracts.ServiceDecision(
                        "QUERY",
                        "integration-query-conversation",
                        "需要读取日程",
                        null,
                        List.of(new AiContracts.QueryCall(
                                "module_calendar",
                                "calendar.list",
                                java.util.Map.of()
                        )),
                        null
                )
        );
        when(aiService.continueWithQueryResults(any(), any())).thenReturn(
                new AiContracts.ServiceDecision(
                        "VIEW",
                        "integration-query-conversation",
                        "已整理日程",
                        null,
                        null,
                        null,
                        new AiContracts.QueryView(
                                1,
                                "list",
                                "日程列表",
                                "items",
                                List.of(
                                        new AiContracts.ViewField("title", "标题", "text"),
                                        new AiContracts.ViewField("status", "状态", "status")
                                ),
                                "暂无日程"
                        )
                )
        );

        mockMvc.perform(post("/api/ai/turns")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "goal": "查看日程",
                                  "conversationId": null,
                                  "clientRequestId": "integration-query-view"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kind").value("VIEW"))
                .andExpect(jsonPath("$.view.title").value("日程列表"))
                .andExpect(jsonPath("$.view.fields[0].key").value("title"))
                .andExpect(jsonPath("$.queryResults[0].status").value("OK"));
    }

    @Test
    void defaultPlanUsesIndependentAiPlanShape() throws Exception {
        when(aiService.createTurn(any(), any())).thenReturn(new AiContracts.ServiceDecision(
                "PLAN",
                "integration-plan-conversation",
                "请审查计划",
                List.of(new AiContracts.Action(
                        "module_fs",
                        "fs.mkdir",
                        java.util.Map.of("path", "AI集成验收目录")
                )),
                null,
                null
        ));

        mockMvc.perform(post("/api/ai/turns")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "goal": "创建 AI集成验收目录",
                                  "conversationId": null,
                                  "clientRequestId": "default-plan-integration"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kind").value("PLAN"))
                .andExpect(jsonPath("$.plan.status").value("PREVIEW"))
                .andExpect(jsonPath("$.plan.steps[0].moduleId").value("module_fs"))
                .andExpect(jsonPath("$.execution").doesNotExist());
    }

    @Test
    void confirmedAiPlanExecutesAndRollsBackThroughTheHostCore() throws Exception {
        String directory = "ai-plan-" + java.util.UUID.randomUUID();
        when(aiService.createTurn(any(), any())).thenReturn(new AiContracts.ServiceDecision(
                "PLAN",
                "integration-execution-conversation",
                "请审查计划",
                List.of(new AiContracts.Action(
                        "module_fs",
                        "fs.mkdir",
                        java.util.Map.of("path", directory)
                )),
                null,
                null
        ));

        String planBody = mockMvc.perform(post("/api/ai/turns")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "goal": "创建 AI 计划验收目录",
                                  "conversationId": null,
                                  "clientRequestId": "ai-plan-integration"
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kind").value("PLAN"))
                .andReturn()
                .getResponse()
                .getContentAsString();
        JsonNode turn = objectMapper.readTree(planBody);
        String planId = turn.path("plan").path("planId").asText();

        String executionBody = mockMvc.perform(post("/api/ai/plans/{planId}/confirm", planId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.origin").value("AI_PLAN"))
                .andExpect(jsonPath("$.status").value("COMPLETED"))
                .andExpect(jsonPath("$.steps[0].snapshot").isMap())
                .andReturn()
                .getResponse()
                .getContentAsString();
        String executionId = objectMapper.readTree(executionBody)
                .path("executionId")
                .asText();

        mockMvc.perform(post("/api/executions/{executionId}/rollback", executionId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("ROLLED_BACK"));
    }

    @Test
    void calendarArchiveRequiresConfirmationAndRollsBackBothWrites(@TempDir Path root) throws Exception {
        String conversation = "integration-calendar-archive";
        String note = "日程笔记.md";
        Path file = root.resolve(note);
        String authorization = mockMvc.perform(post("/api/file-roots")
                        .header("X-Orderly-Action", "authorize-file-root")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of(
                                "path", root.toString(), "label", "归档测试根",
                                "confirmed", true, "allowWrite", true, "allowDelete", false
                        ))))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String rootId = objectMapper.readTree(authorization).path("root").path("id").asText();

        mockMvc.perform(post("/api/modules/module_calendar/actions/calendar.event.create")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"confirmed":true,"arguments":{
                                  "title":"集成验收会议","startAt":"2026-12-01T09:30:00+08:00",
                                  "endAt":"2026-12-01T10:30:00+08:00"
                                }}
                                """))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("COMPLETED"));

        var queryCalls = List.of(
                new AiContracts.QueryCall("module_calendar", "calendar.agenda", java.util.Map.of(
                        "from", "2026-12-01T00:00:00+08:00", "to", "2026-12-07T23:59:59+08:00"
                )),
                new AiContracts.QueryCall("module_fs", "fs.roots", java.util.Map.of()),
                new AiContracts.QueryCall("module_materials", "materials.categories", java.util.Map.of())
        );
        when(aiService.createTurn(any(), any())).thenReturn(new AiContracts.ServiceDecision(
                "QUERY", conversation, "查询日程与归档位置", null, queryCalls, null
        ));
        when(aiService.continueWithQueryResults(any(), any())).thenReturn(new AiContracts.ServiceDecision(
                "ACTIONS", conversation, "归档日程到 Markdown",
                List.of(
                        new AiContracts.Action("module_fs", "fs.write", java.util.Map.of(
                                "rootId", rootId, "path", note,
                                "content", "# 日程笔记\n\n- 集成验收会议", "overwrite", false
                        )),
                        new AiContracts.Action("module_materials", "materials.createCalendarMarkdown", java.util.Map.of(
                                "title", "集成验收会议", "category", "集成验收",
                                "startAt", "2026-12-01T09:30:00+08:00", "endAt", "2026-12-01T10:30:00+08:00"
                        ))
                ),
                null, null
        ));

        String body = mockMvc.perform(post("/api/ai/turns")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"goal":"从日程归档笔记和会议资料","clientRequestId":"calendar-archive"}
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kind").value("PLAN"))
                .andExpect(jsonPath("$.execution").doesNotExist())
                .andExpect(jsonPath("$.queryResults[0].payload.items[0].title").value("集成验收会议"))
                .andExpect(jsonPath("$.queryResults[2].status").value("OK"))
                .andExpect(jsonPath("$.plan.steps[1].arguments.category").value("集成验收"))
                .andReturn().getResponse().getContentAsString();
        assertThat(file).doesNotExist();
        String planId = objectMapper.readTree(body).path("plan").path("planId").asText();
        String execution = mockMvc.perform(post("/api/ai/plans/{planId}/confirm", planId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("COMPLETED"))
                .andExpect(jsonPath("$.steps[1].output.item.category").value("集成验收"))
                .andReturn().getResponse().getContentAsString();
        assertThat(Files.readString(file)).contains("集成验收会议");
        String executionId = objectMapper.readTree(execution).path("executionId").asText();

        mockMvc.perform(post("/api/executions/{executionId}/rollback", executionId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("ROLLED_BACK"));
        assertThat(file).doesNotExist();
        mockMvc.perform(post("/api/file-roots/{rootId}/revoke", rootId)
                        .header("X-Orderly-Action", "revoke-file-root")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"confirmed\":true}"))
                .andExpect(status().isOk());
    }

    private AiContracts.SettingsView settings() {
        return new AiContracts.SettingsView(
                AiContracts.Mode.DEEPSEEK,
                "https://api.deepseek.com",
                "deepseek-flash",
                true,
                false,
                false,
                0
        );
    }
}
