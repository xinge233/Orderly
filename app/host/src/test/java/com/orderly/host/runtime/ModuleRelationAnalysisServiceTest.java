package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.ai.AiContracts;
import com.orderly.host.ai.AiServiceClient;
import com.orderly.host.api.ApiException;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.ModuleContract;
import com.orderly.host.contract.QueryContract;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.OrderlyModule;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ModuleRelationAnalysisServiceTest {

    @Test
    void analyzesOnlyCanonicalActiveMaterialsAndReturnsValidatedCandidateEdges() {
        ModuleSummaryService summaries = mock(ModuleSummaryService.class);
        when(summaries.summarize("module_materials", "files/a/file.md", false))
                .thenReturn(new ModuleSummaryService.Summary(
                        "资料 A 讨论系统架构。",
                        ModuleSummaryService.CacheStatus.HIT
                ));
        when(summaries.summarize("module_materials", "files/b/file.md", false))
                .thenReturn(new ModuleSummaryService.Summary(
                        "资料 B 讨论同一系统架构。",
                        ModuleSummaryService.CacheStatus.MISS
                ));
        AtomicReference<AiContracts.ModelCompletionRequest> captured = new AtomicReference<>();
        AiServiceClient aiService = mock(AiServiceClient.class);
        when(aiService.settings()).thenReturn(settings(true));
        when(aiService.completeModel(any())).thenAnswer(invocation -> {
            captured.set(invocation.getArgument(0));
            return new AiContracts.ModelCompletionView("""
                    {"edges":[{
                      "sourceItemId":"a",
                      "targetItemId":"b",
                      "relationType":"same_topic",
                      "confidence":0.86,
                      "reason":"两份资料讨论同一系统架构。"
                    }]}
                    """);
        });
        ModuleRelationAnalysisService service = service(
                summaries,
                aiService,
                List.of(material("a", "课程"), material("b", "课程"))
        );

        ModuleRelationAnalysisService.AnalysisResponse response = service.analyze(
                "module_materials",
                request("课程", "a", "b")
        );

        assertThat(response.analyzedCount()).isEqualTo(2);
        assertThat(response.edges()).singleElement().satisfies(edge -> {
            assertThat(edge.sourceItemId()).isEqualTo("a");
            assertThat(edge.targetItemId()).isEqualTo("b");
            assertThat(edge.relationType()).isEqualTo("same_topic");
            assertThat(edge.directed()).isFalse();
        });
        assertThat(captured.get().systemPrompt()).contains("只能使用输入中已有的资料 ID");
        String sent = captured.get().messages().getFirst().content();
        assertThat(sent)
                .contains("\"summary\":\"资料 A 讨论系统架构。\"")
                .doesNotContain("files/a/file.md", "files/b/file.md");
    }

    @Test
    void rejectsEdgesThatReferenceMaterialsSkippedBeforeModelCall() {
        ModuleSummaryService summaries = mock(ModuleSummaryService.class);
        when(summaries.summarize("module_materials", "files/a/file.md", false))
                .thenReturn(new ModuleSummaryService.Summary(
                        "受控摘要 A",
                        ModuleSummaryService.CacheStatus.HIT
                ));
        when(summaries.summarize("module_materials", "files/b/file.md", false))
                .thenReturn(new ModuleSummaryService.Summary(
                        "受控摘要 B",
                        ModuleSummaryService.CacheStatus.HIT
                ));
        when(summaries.summarize("module_materials", "files/c/file.md", false))
                .thenThrow(new ApiException(
                        org.springframework.http.HttpStatus.UNSUPPORTED_MEDIA_TYPE,
                        "SUMMARY_FORMAT_UNSUPPORTED",
                        "该文件格式暂不支持摘要"
                ));
        AiServiceClient aiService = mock(AiServiceClient.class);
        when(aiService.settings()).thenReturn(settings(true));
        when(aiService.completeModel(any())).thenReturn(
                new AiContracts.ModelCompletionView("""
                        {"edges":[{
                          "sourceItemId":"a",
                          "targetItemId":"c",
                          "relationType":"related",
                          "confidence":0.5,
                          "reason":"错误引用跳过资料"
                        }]}
                        """)
        );
        ModuleRelationAnalysisService service = service(
                summaries,
                aiService,
                List.of(material("a", "课程"), material("b", "课程"), material("c", "课程"))
        );

        assertThatThrownBy(() -> service.analyze(
                "module_materials",
                request("课程", "a", "b", "c")
        )).isInstanceOfSatisfying(ApiException.class, exception -> {
            assertThat(exception.status().value()).isEqualTo(502);
            assertThat(exception.code()).isEqualTo("RELATION_ANALYSIS_INVALID_RESPONSE");
        });
    }

    @Test
    void rejectsMaterialsOutsideTheRequestedCategoryBeforeReadingContent() {
        ModuleSummaryService summaries = mock(ModuleSummaryService.class);
        AiServiceClient aiService = mock(AiServiceClient.class);
        when(aiService.settings()).thenReturn(settings(true));
        ModuleRelationAnalysisService service = service(
                summaries,
                aiService,
                List.of(material("a", "课程"), material("b", "工作"))
        );

        assertThatThrownBy(() -> service.analyze(
                "module_materials",
                request("课程", "a", "b")
        )).isInstanceOfSatisfying(ApiException.class, exception -> {
            assertThat(exception.status().value()).isEqualTo(400);
            assertThat(exception.code()).isEqualTo("INVALID_RELATION_ANALYSIS_REQUEST");
        });
        verifyNoInteractions(summaries);
        verify(aiService, never()).completeModel(any());
    }

    @Test
    void treatsNullCategoryAsAllActiveMaterialsWithoutUsingACategorySentinel() {
        ModuleSummaryService summaries = mock(ModuleSummaryService.class);
        when(summaries.summarize(any(), any(), anyBoolean()))
                .thenReturn(new ModuleSummaryService.Summary(
                        "受控摘要",
                        ModuleSummaryService.CacheStatus.HIT
                ));
        AiServiceClient aiService = mock(AiServiceClient.class);
        when(aiService.settings()).thenReturn(settings(true));
        when(aiService.completeModel(any())).thenReturn(
                new AiContracts.ModelCompletionView("""
                        {"edges":[{
                          "sourceItemId":"a",
                          "targetItemId":"b",
                          "relationType":"related",
                          "confidence":0.5,
                          "reason":"跨分类共同主题"
                        }]}
                        """)
        );
        ModuleRelationAnalysisService service = service(
                summaries,
                aiService,
                List.of(material("a", "课程"), material("b", "全部资料"))
        );

        ModuleRelationAnalysisService.AnalysisResponse response = service.analyze(
                "module_materials",
                request(null, "a", "b")
        );

        assertThat(response.analyzedCount()).isEqualTo(2);
        assertThat(response.edges()).hasSize(1);
    }

    @Test
    void rejectsModelEdgesOutsideTheConfirmedRequest() {
        ModuleSummaryService summaries = mock(ModuleSummaryService.class);
        when(summaries.summarize(any(), any(), anyBoolean()))
                .thenReturn(new ModuleSummaryService.Summary(
                        "受控摘要",
                        ModuleSummaryService.CacheStatus.HIT
                ));
        AiServiceClient aiService = mock(AiServiceClient.class);
        when(aiService.settings()).thenReturn(settings(true));
        when(aiService.completeModel(any())).thenReturn(
                new AiContracts.ModelCompletionView("""
                        {"edges":[{
                          "sourceItemId":"a",
                          "targetItemId":"outside",
                          "relationType":"related",
                          "confidence":0.5,
                          "reason":"越界关系"
                        }]}
                        """)
        );
        ModuleRelationAnalysisService service = service(
                summaries,
                aiService,
                List.of(material("a", "课程"), material("b", "课程"))
        );

        assertThatThrownBy(() -> service.analyze(
                "module_materials",
                request("课程", "a", "b")
        )).isInstanceOfSatisfying(ApiException.class, exception -> {
            assertThat(exception.status().value()).isEqualTo(502);
            assertThat(exception.code()).isEqualTo("RELATION_ANALYSIS_INVALID_RESPONSE");
        });
    }

    @Test
    void requiresExplicitConfirmationBeforeReadingAnyMaterial() {
        ModuleSummaryService summaries = mock(ModuleSummaryService.class);
        AiServiceClient aiService = mock(AiServiceClient.class);
        ModuleRelationAnalysisService service = service(
                summaries,
                aiService,
                List.of(material("a", "课程"), material("b", "课程"))
        );

        assertThatThrownBy(() -> service.analyze(
                "module_materials",
                new ModuleRelationAnalysisService.AnalysisRequest(
                        "课程",
                        false,
                        List.of("a", "b")
                )
        )).isInstanceOfSatisfying(ApiException.class, exception -> {
            assertThat(exception.status().value()).isEqualTo(400);
            assertThat(exception.code()).isEqualTo("INVALID_RELATION_ANALYSIS_REQUEST");
        });
        verifyNoInteractions(summaries, aiService);
    }

    private ModuleRelationAnalysisService service(
            ModuleSummaryService summaries,
            AiServiceClient aiService,
            List<Map<String, Object>> materials
    ) {
        ContractCatalog catalog = mock(ContractCatalog.class);
        ModuleControlService moduleControl = mock(ModuleControlService.class);
        WorkspaceRuntime runtime = mock(WorkspaceRuntime.class);
        ModuleRuntime moduleRuntime = mock(ModuleRuntime.class);
        ModuleContract module = mock(ModuleContract.class);
        QueryContract listQuery = new QueryContract(
                "materials.list",
                "资料列表",
                "只读资料列表",
                List.of()
        );
        OrderlyModule executor = mock(OrderlyModule.class);
        when(module.queries()).thenReturn(List.of(listQuery));
        when(moduleControl.withEnabledBusinessModule(eq("module_materials"), any())).thenAnswer(
                invocation -> {
                    @SuppressWarnings("unchecked")
                    Function<ModuleContract, Object> operation =
                            (Function<ModuleContract, Object>) invocation.getArgument(1);
                    return operation.apply(module);
                }
        );
        when(catalog.requireExecutor("module_materials")).thenReturn(executor);
        when(runtime.bindModule("module_materials")).thenReturn(moduleRuntime);
        when(executor.query("materials.list", Map.of(), moduleRuntime)).thenReturn(Map.of(
                "items", materials,
                "count", materials.size()
        ));
        return new ModuleRelationAnalysisService(
                summaries,
                aiService,
                new ObjectMapper(),
                catalog,
                moduleControl,
                runtime
        );
    }

    private ModuleRelationAnalysisService.AnalysisRequest request(
            String category,
            String... itemIds
    ) {
        return new ModuleRelationAnalysisService.AnalysisRequest(
                category,
                true,
                List.of(itemIds)
        );
    }

    private Map<String, Object> material(String id, String category) {
        return Map.of(
                "id", id,
                "storagePath", "files/" + id + "/file.md",
                "title", "资料 " + id,
                "category", category,
                "tags", List.of("架构"),
                "status", "ACTIVE"
        );
    }

    private AiContracts.SettingsView settings(boolean configured) {
        return new AiContracts.SettingsView(
                AiContracts.Mode.DEEPSEEK,
                configured ? "https://api.deepseek.com" : "",
                configured ? "deepseek-flash" : "",
                configured,
                false,
                false,
                1
        );
    }
}
