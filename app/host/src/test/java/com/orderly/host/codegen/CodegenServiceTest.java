package com.orderly.host.codegen;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.api.ApiException;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.ModuleUiAsset;
import com.orderly.host.modulecontrol.ModulePreferencesService;
import com.orderly.host.modulecontrol.ModuleRefreshService;
import com.orderly.host.event.ExecutionJournal;
import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.host.theme.ThemeCatalog;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.http.HttpStatus;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class CodegenServiceTest {

    @TempDir
    Path tempDir;

    @Test
    void installedMirrorUsesOnlyTheSelectedBusinessModuleAndClosesForTheLastOwner() throws Exception {
        TestContext context = contextWithTheme();
        String id = "module_example";
        String key = "installed-" + id;
        Path jar = Files.writeString(context.modules().resolve("registered-example.jar"), "registered artifact");
        Files.writeString(context.modules().resolve("another.jar"), "unrelated artifact");
        String controlId = "module_system_control";
        Path control = Files.writeString(context.modules().resolve(controlId + ".jar"), "control artifact");
        ContractCatalog catalog = mock(ContractCatalog.class);
        ModulePreferencesService preferences = mock(ModulePreferencesService.class);
        ModuleRefreshService moduleRefresh = mock(ModuleRefreshService.class);
        CodegenPreviewService preview = mock(CodegenPreviewService.class);
        when(catalog.moduleArtifact(id)).thenReturn(Optional.of(new ContractCatalog.ModuleArtifact(
                id, jar, jar.getFileName().toString(), Files.size(jar), Files.getLastModifiedTime(jar).toMillis())));
        when(catalog.moduleArtifact(controlId)).thenReturn(Optional.of(new ContractCatalog.ModuleArtifact(
                controlId, control, control.getFileName().toString(), Files.size(control), Files.getLastModifiedTime(control).toMillis())));
        when(moduleRefresh.matchesLoadedArtifact(eq(controlId), any())).thenReturn(true);
        when(preview.start(eq(key), any(), any(), any())).thenAnswer(invocation -> {
            Path modules = invocation.getArgument(1);
            try (var paths = Files.list(modules)) {
                assertThat(paths.toList()).containsExactlyInAnyOrder(modules.resolve(id + ".jar"), modules.resolve(controlId + ".jar"));
            }
            assertThat(Files.readString(modules.resolve(id + ".jar"))).isEqualTo("registered artifact");
            assertThat((Path) invocation.getArgument(3)).isEqualTo(
                    context.runtime().dataRoot().resolve("codegen/builds").resolve(key).resolve("data"));
            return new CodegenPreviewService.PreviewHandle("http://127.0.0.1:4567/", 4567, 1234);
        });
        var service = new CodegenService(context.mapper(), context.runtime(), catalog, preferences, moduleRefresh,
                mock(ThemeCatalog.class), mock(ExecutionJournal.class), mock(CodegenProposalRunner.class),
                preview, context.moduleSource().toString(), context.themes().toString(), context.modules().toString());
        UUID first = UUID.randomUUID();
        UUID second = UUID.randomUUID();
        try {
            assertThatThrownBy(() -> service.openInstalledPreview("module_system_codegen", first))
                    .isInstanceOf(ApiException.class);
            assertThatThrownBy(() -> service.openInstalledPreview(id, first))
                    .isInstanceOfSatisfying(ApiException.class,
                            error -> assertThat(error.code()).isEqualTo("CODEGEN_INSTALLED_PREVIEW_UNAVAILABLE"));
            when(preferences.isEnabled(id)).thenReturn(true);
            assertThatThrownBy(() -> service.openInstalledPreview(id, first))
                    .isInstanceOfSatisfying(ApiException.class,
                            error -> assertThat(error.code()).isEqualTo("CODEGEN_INSTALLED_PREVIEW_NO_UI"));
            when(catalog.readUiAsset(id, "module.json"))
                    .thenReturn(Optional.of(new ModuleUiAsset("application/json", new byte[]{})));
            assertThatThrownBy(() -> service.openInstalledPreview(id, first))
                    .isInstanceOfSatisfying(ApiException.class,
                            error -> assertThat(error.code()).isEqualTo("CODEGEN_INSTALLED_PREVIEW_CHANGED"));
            when(moduleRefresh.matchesLoadedArtifact(eq(id), any())).thenReturn(true);
            var mirror = service.openInstalledPreview(id, first);
            assertThat(mirror.moduleId()).isEqualTo(id);
            assertThat(mirror.sessionId()).isEqualTo(key);
            when(preview.isRunning(key)).thenReturn(true);
            assertThat(service.openInstalledPreview(id, second)).isEqualTo(mirror);
            service.closeInstalledPreview(id, UUID.randomUUID());
            service.closeInstalledPreview(id, first);
            verify(preview, never()).stop(key);
            service.closeInstalledPreview(id, second);
            verify(preview).stop(key);
            verify(preview).start(eq(key), any(), any(), any());
        } finally {
            service.shutdown();
        }
    }

    @Test
    void generationTaskReportsLiveModelWaitAndHandsOffToCandidate() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch reply = new CountDownLatch(1);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            entered.countDown();
            assertThat(reply.await(5, TimeUnit.SECONDS)).isTrue();
            invocation.<Runnable>getArgument(1).run();
            invocation.<java.util.function.Consumer<CodegenProposalRunner.ModelUsage>>getArgument(3)
                    .accept(new CodegenProposalRunner.ModelUsage(120, 3000));
            return context.mapper().readTree("""
                    {"summary":"motion candidate","steps":[
                      {"path":"motion.css","content":".candidate { transition: none; }"}
                    ]}
                    """);
        });
        CodegenService service = service(context, runner, mock(CodegenPreviewService.class));
        UUID id = UUID.randomUUID();
        var request = request("motion", "framework", "paper");
        try {
            var accepted = service.startGeneration(id, request);
            assertThat(accepted.stage()).isEqualTo(CodegenService.GenerationStage.PREPARING);
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            var waiting = service.generationTask(id.toString());
            assertThat(waiting.stage()).isEqualTo(CodegenService.GenerationStage.WAITING_FOR_MODEL);
            assertThat(waiting.sessionId()).isEmpty();
            assertThat(service.startGeneration(id, request)).isEqualTo(waiting);
            assertThatThrownBy(() -> service.startGeneration(id, request("motion", "framework", "other")))
                    .isInstanceOfSatisfying(ApiException.class,
                            error -> assertThat(error.code()).isEqualTo("CODEGEN_TASK_ID_CONFLICT"));
            assertThatThrownBy(() -> service.startGeneration(UUID.randomUUID(), request))
                    .isInstanceOfSatisfying(ApiException.class,
                            error -> assertThat(error.status()).isEqualTo(HttpStatus.CONFLICT));
            reply.countDown();
            var completed = awaitGeneration(service, id);
            assertThat(completed.status()).isEqualTo(CodegenService.GenerationStatus.GENERATED);
            assertThat(completed.stage()).isEqualTo(CodegenService.GenerationStage.VALIDATING);
            assertThat(completed.events()).extracting(CodegenService.ProgressEvent::sequence)
                    .containsExactly(1, 2, 3, 4, 5);
            assertThat(completed.events().get(2).stage()).isEqualTo(CodegenService.GenerationStage.MODEL_OUTPUT);
            assertThat(completed.modelUsage()).isEqualTo(new CodegenProposalRunner.ModelUsage(120, 3000));
            assertThat(service.session(completed.sessionId()).buildStatus()).isEqualTo("READY");
        } finally {
            reply.countDown();
            service.shutdown();
        }
    }

    @Test
    void streamsPlanItemsAndBuildsOnlyWhenRequested() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        var published = new CountDownLatch(1);
        var finish = new CountDownLatch(1);
        var item = new CodegenService.PlanItem("Add timer", "Render the elapsed time");
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            Map<String, Object> payload = invocation.getArgument(0);
            if (payload.containsKey("planSchema")) {
                assertThat(payload).doesNotContainKey("proposalSchema");
                var callback = invocation.<java.util.function.Consumer<com.fasterxml.jackson.databind.JsonNode>>getArgument(4);
                callback.accept(context.mapper().readTree("""
                        {"planItem":{"title":"Add timer","detail":"Render the elapsed time"}}
                        """));
                published.countDown();
                assertThat(finish.await(5, TimeUnit.SECONDS)).isTrue();
                return context.mapper().valueToTree(Map.of("plan", List.of(item)));
            }
            assertThat(payload).containsEntry("plan", List.of(item)).containsKey("proposalSchema");
            return context.mapper().readTree("""
                    {"kind":"NO_CANDIDATE","reason":"INSUFFICIENT_CONTEXT"}
                    """);
        });
        var service = service(context, runner, mock(CodegenPreviewService.class));
        UUID plan = UUID.randomUUID();
        UUID build = UUID.randomUUID();
        try {
            service.startPlan(plan, moduleRequest("", null, "Create a timer"));
            assertThat(published.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(service.generationTask(plan.toString()).plan()).containsExactly(item);
            assertThatThrownBy(() -> service.buildPlan(build, plan.toString())).isInstanceOf(ApiException.class);
            finish.countDown();
            assertThat(awaitGeneration(service, plan).status()).isEqualTo(CodegenService.GenerationStatus.PLANNED);
            assertThat(service.sessions()).isEmpty();
            service.buildPlan(build, plan.toString());
            var completed = awaitGeneration(service, build);
            assertThat(completed.status()).isEqualTo(CodegenService.GenerationStatus.NO_CANDIDATE);
            assertThat(service.buildPlan(build, plan.toString())).isEqualTo(completed);
        } finally {
            finish.countDown();
            service.shutdown();
        }
    }


    @Test
    void rejectsBuildUntilReplannedAndKeepsClearedContextOutOfNewRequests() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        var mapper = context.mapper();
        var original = new CodegenService.PlanItem("Archived title", "Archived detail");
        var replacement = new CodegenService.PlanItem("Replacement", "Keep only the approved behavior");
        var payloads = new java.util.concurrent.CopyOnWriteArrayList<Map<String, Object>>();
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            Map<String, Object> payload = invocation.getArgument(0);
            payloads.add(payload);
            if (payload.containsKey("planRevision") && payloads.size() == 2) {
                throw new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_AGENT_FAILED", "Model unavailable");
            }
            return mapper.valueToTree(Map.of("plan", List.of(payloads.size() == 1 ? original : replacement)));
        });
        var service = service(context, runner, mock(CodegenPreviewService.class));
        var request = moduleRequest("", null, "Archived original prompt");
        UUID initial = UUID.randomUUID();
        UUID failedRevision = UUID.randomUUID();
        UUID successRevision = UUID.randomUUID();
        var revise = mapper.readTree("{\"instruction\":\"replace the rejected step\"}");
        try {
            service.startPlan(initial, request);
            assertThat(awaitGeneration(service, initial).status()).isEqualTo(CodegenService.GenerationStatus.PLANNED);
            String initialId = initial.toString();
            assertThat(service.planHistory().activePlanId()).isEqualTo(initialId);
            assertThatThrownBy(() -> service.reviewPlan(initialId,
                    mapper.readTree("{\"index\":0.5,\"comment\":\"bad\",\"rejected\":true}")))
                    .isInstanceOf(ApiException.class);
            var review = mapper.readTree("{\"index\":0,\"comment\":\"Archived review\",\"rejected\":true}");
            service.reviewPlan(initialId, review);
            assertThatThrownBy(() -> service.buildPlan(UUID.randomUUID(), initialId))
                    .isInstanceOfSatisfying(ApiException.class, error -> assertThat(error.code()).isEqualTo("CODEGEN_PLAN_REJECTED"));
            assertThatThrownBy(() -> service.startGeneration(UUID.randomUUID(), request))
                    .isInstanceOfSatisfying(ApiException.class, error -> assertThat(error.code()).isEqualTo("CODEGEN_PLAN_REJECTED"));
            assertThatThrownBy(() -> service.generate(request))
                    .isInstanceOfSatisfying(ApiException.class, error -> assertThat(error.code()).isEqualTo("CODEGEN_PLAN_REJECTED"));
            assertThat(payloads).hasSize(1);

            service.revisePlan(failedRevision, initialId, revise);
            assertThat(awaitGeneration(service, failedRevision).status()).isEqualTo(CodegenService.GenerationStatus.FAILED);
            assertThat(service.planHistory().activePlanId()).isEqualTo(initialId);
            assertThat(service.planHistory().versions().getFirst().reviews()).containsExactly(
                    new CodegenService.PlanReview(0, "Archived review", true));

            service.revisePlan(successRevision, initialId, revise);
            var revised = awaitGeneration(service, successRevision);
            assertThat(revised.status()).isEqualTo(CodegenService.GenerationStatus.PLANNED);
            assertThat(service.revisePlan(successRevision, initialId, revise)).isEqualTo(revised);
            assertThat(service.planHistory().versions()).hasSize(2);
            assertThat(service.planHistory().versions().getFirst().parentId()).isEqualTo(initialId);
            assertThatThrownBy(() -> service.buildPlan(UUID.randomUUID(), initialId)).isInstanceOf(ApiException.class);
            String revisionId = successRevision.toString();
            var cleared = service.clearPlan(mapper.valueToTree(Map.of("planTaskId", revisionId, "draft", "Archived draft",
                    "attachments", List.of(new CodegenService.Attachment("notes.txt", "Archived attachment")))));
            assertThat(cleared.activePlanId()).isEmpty();
            assertThat(cleared.versions().getFirst().draft()).isEqualTo("Archived draft");
            assertThatThrownBy(() -> service.buildPlan(UUID.randomUUID(), revisionId)).isInstanceOf(ApiException.class);
            assertThatThrownBy(() -> service.revisePlan(UUID.randomUUID(), revisionId, revise)).isInstanceOf(ApiException.class);

            UUID fresh = UUID.randomUUID();
            service.startPlan(fresh, moduleRequest("", null, "Fresh request"));
            assertThat(awaitGeneration(service, fresh).status()).isEqualTo(CodegenService.GenerationStatus.PLANNED);
            assertThat(mapper.writeValueAsString(payloads.getLast()))
                    .contains("Fresh request").doesNotContain("Archived", "planRevision", "approvedPlan");
            assertThat(mapper.writeValueAsString(payloads.get(2).get("planRevision")))
                    .contains("Archived review", "Archived title", "replace the rejected step");
            var reopened = service(context, runner, mock(CodegenPreviewService.class));
            try {
                assertThat(reopened.planHistory().activePlanId()).isEmpty();
                assertThat(reopened.planHistory().versions()).hasSize(3);
                assertThat(reopened.planHistory().versions().get(1).attachments())
                        .containsExactly(new CodegenService.Attachment("notes.txt", "Archived attachment"));
                assertThatThrownBy(() -> reopened.startPlan(initial, request)).isInstanceOf(ApiException.class);
            } finally {
                reopened.shutdown();
            }
        } finally {
            service.shutdown();
        }
    }

    @Test
    void exposesOnlyValidatedPreviewStagesBeforeCreatingACandidate() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        var layout = context.mapper().readTree("""
                {"stage":"LAYOUT","layout":{"title":"番茄钟","layout":"dashboard","sections":[]}}
                """);
        var style = context.mapper().readTree("""
                {"stage":"STYLE","layout":{"title":"番茄钟","layout":"dashboard","sections":[]},
                 "style":{"palette":"blue","density":"compact"}}
                """);
        var invalid = context.mapper().readTree("""
                {"stage":"LAYOUT","layout":{"title":"不可显示","layout":"dashboard","sections":[],
                 "html":"<iframe></iframe>"}}
                """);
        var published = new CountDownLatch(1);
        var finish = new CountDownLatch(1);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            Map<String, Object> payload = invocation.getArgument(0);
            assertThat(payload).containsEntry("interactivePreview", true);
            var callback = invocation.<java.util.function.Consumer<com.fasterxml.jackson.databind.JsonNode>>getArgument(4);
            callback.accept(invalid);
            callback.accept(style);
            callback.accept(layout);
            callback.accept(style);
            published.countDown();
            assertThat(finish.await(5, TimeUnit.SECONDS)).isTrue();
            return context.mapper().readTree("""
                    {"kind":"NO_CANDIDATE","reason":"INSUFFICIENT_CONTEXT"}
                    """);
        });
        var service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            UUID task = UUID.randomUUID();
            var request = new CodegenService.GenerateRequest("module", "生成番茄钟", "", "", "paper",
                    List.of(), List.of(), List.of(), List.of(), null, null, List.of(), false, null, true);
            service.startGeneration(task, request);
            assertThat(published.await(5, TimeUnit.SECONDS)).isTrue();
            var live = service.generationTask(task.toString());
            assertThat(live.status()).isEqualTo(CodegenService.GenerationStatus.RUNNING);
            assertThat(live.previewFrames()).containsExactly(layout, style);
            assertThat(service.sessions()).isEmpty();
            finish.countDown();
            assertThat(awaitGeneration(service, task).previewFrames()).containsExactly(layout, style);
        } finally {
            finish.countDown();
            service.shutdown();
        }
    }

    @Test
    void validatesAttachmentConsentAndContentBeforeStarting() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        var service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            var unconfirmed = new CodegenService.GenerateRequest("module", "创建模块", "", "", "paper",
                    List.of(), List.of(), List.of(), List.of(),
                    null, null, List.of(new CodegenService.Attachment("需求.md", "参考内容")), false, 1L,
                    false, null, "module");
            assertThatThrownBy(() -> service.startGeneration(UUID.randomUUID(), unconfirmed))
                    .isInstanceOfSatisfying(ApiException.class, error -> assertThat(error.status()).isEqualTo(HttpStatus.BAD_REQUEST));
            var missingSource = new CodegenService.GenerateRequest("module", "创建模块", "", "", "paper",
                    List.of(), List.of(), List.of(), List.of(),
                    null, null, List.of(new CodegenService.Attachment("需求.md", "参考内容")), true, 1L);
            assertThatThrownBy(() -> service.startGeneration(UUID.randomUUID(), missingSource))
                    .isInstanceOfSatisfying(ApiException.class, error ->
                            assertThat(error.getMessage()).contains("需要确认模型来源"));
            var badJson = new CodegenService.GenerateRequest("module", "创建模块", "", "", "paper",
                    List.of(), List.of(), List.of(), List.of(),
                    null, null, List.of(new CodegenService.Attachment("需求.json", "{} {}")), true, 1L,
                    false, null, "module");
            assertThatThrownBy(() -> service.startGeneration(UUID.randomUUID(), badJson))
                    .isInstanceOfSatisfying(ApiException.class, error -> assertThat(error.status()).isEqualTo(HttpStatus.BAD_REQUEST));
        } finally {
            service.shutdown();
        }
    }

    @Test
    void noCandidateHasNoSessionAndUsesAnAllowlistedReason() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(context.mapper().readTree(
                "{\"kind\":\"NO_CANDIDATE\",\"reason\":\"TARGET_UNCLEAR\"}"));
        var service = service(context, runner, mock(CodegenPreviewService.class));
        var request = request("motion", "framework", "paper");
        try {
            UUID id = UUID.randomUUID();
            service.startGeneration(id, request);
            var task = awaitGeneration(service, id);
            assertThat(task.status()).isEqualTo(CodegenService.GenerationStatus.NO_CANDIDATE);
            assertThat(task.sessionId()).isEmpty();
            assertThat(task.message()).contains("无法确定修改目标");
            assertThat(service.startGeneration(id, request)).isEqualTo(task);
            assertThat(service.sessions()).isEmpty();
            assertThatThrownBy(() -> service.generate(request)).isInstanceOfSatisfying(ApiException.class,
                    error -> assertThat(error.code()).isEqualTo("CODEGEN_NO_CANDIDATE"));
            var raw = new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_INVALID_PROPOSAL",
                    "模块生成路径不在允许范围：private-input-sentinel");
            assertThat(CodegenService.publicProposalFailure(raw).getMessage())
                    .contains("路径").doesNotContain("private-input-sentinel");
            when(runner.propose(any(), any(), any(), any(), any())).thenReturn(context.mapper().readTree("""
                    {"kind":"CANDIDATE","moduleId":"","summary":"合法摘要",
                     "steps":[{"path":"motion.css","content":".candidate {}"}]}
                    """));
            assertThatThrownBy(() -> service.generate(request)).isInstanceOfSatisfying(ApiException.class,
                    error -> {
                        assertThat(error.code()).isEqualTo("CODEGEN_INVALID_PROPOSAL");
                        assertThat(error.getMessage()).contains("契约不符");
                    });
            assertThat(service.sessions()).isEmpty();
        } finally {
            service.shutdown();
        }
    }

    @Test
    void generationTaskReportsTimeoutAndRejectedProposalAtTheirStages() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        String diagnosticId = UUID.randomUUID().toString();
        when(runner.propose(any(), any(), any(), any(), any()))
                .thenThrow(new ApiException(HttpStatus.GATEWAY_TIMEOUT, "CODEGEN_AGENT_TIMEOUT", "private detail"))
                .thenThrow(new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_AGENT_FAILED",
                        "建立模型代理隧道失败。诊断 ID " + diagnosticId, Map.of("diagnosticId", diagnosticId)))
                .thenReturn(context.mapper().createObjectNode());
        CodegenService service = service(context, runner, mock(CodegenPreviewService.class));
        var request = request("motion", "framework", "paper");
        try {
            UUID timeoutId = UUID.randomUUID();
            service.startGeneration(timeoutId, request);
            var timeout = awaitGeneration(service, timeoutId);
            assertThat(timeout.status()).isEqualTo(CodegenService.GenerationStatus.FAILED);
            assertThat(timeout.stage()).isEqualTo(CodegenService.GenerationStage.WAITING_FOR_MODEL);
            assertThat(timeout.message()).contains("超时").doesNotContain("private detail");
            UUID proxyFailureId = UUID.randomUUID();
            service.startGeneration(proxyFailureId, request);
            var proxyFailure = awaitGeneration(service, proxyFailureId);
            assertThat(proxyFailure.stage()).isEqualTo(CodegenService.GenerationStage.WAITING_FOR_MODEL);
            assertThat(proxyFailure.message()).contains("代理隧道", diagnosticId);
            UUID rejectedId = UUID.randomUUID();
            service.startGeneration(rejectedId, request);
            var rejected = awaitGeneration(service, rejectedId);
            assertThat(rejected.status()).isEqualTo(CodegenService.GenerationStatus.FAILED);
            assertThat(rejected.stage()).isEqualTo(CodegenService.GenerationStage.VALIDATING);
            assertThat(rejected.sessionId()).isEmpty();
            assertThat(service.sessions()).isEmpty();
        } finally {
            service.shutdown();
        }
    }

    @Test
    void cancellingModelOutputInterruptsWorkerAndDiscardsLateProposal() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        var output = new CountDownLatch(1);
        var interrupted = new CountDownLatch(1);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            invocation.<Runnable>getArgument(1).run();
            output.countDown();
            try {
                new CountDownLatch(1).await(5, TimeUnit.SECONDS);
            } catch (InterruptedException exception) {
                interrupted.countDown();
            }
            return context.mapper().readTree("""
                    {"summary":"late proposal","steps":[{"path":"motion.css","content":".late { opacity: 1; }"}]}
                    """);
        });
        var service = service(context, runner, mock(CodegenPreviewService.class));
        UUID id = UUID.randomUUID();
        var request = request("motion", "framework", "paper");
        try {
            service.startGeneration(id, request);
            assertThat(output.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(service.generationTask(id.toString()).stage()).isEqualTo(CodegenService.GenerationStage.MODEL_OUTPUT);
            var cancelled = service.cancelGeneration(id.toString());
            assertThat(cancelled.status()).isEqualTo(CodegenService.GenerationStatus.CANCELLED);
            assertThat(interrupted.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(service.cancelGeneration(id.toString())).isEqualTo(cancelled);
            assertThat(service.startGeneration(id, request)).isEqualTo(cancelled);
            assertThat(service.sessions()).isEmpty();
        } finally {
            service.shutdown();
        }
    }

    @Test
    void rejectsUnrelatedCodegenInputBeforeCallingTheModel() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        var service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            for (String prompt : List.of("1", "１。", "嗯", "测试", "优化一下")) {
                var req = moduleRequest("", null, prompt);
                assertThatThrownBy(() -> service.startPlan(UUID.randomUUID(), req))
                        .isInstanceOf(ApiException.class).hasMessageContaining("请说明要改什么");
                assertThatThrownBy(() -> service.startGeneration(UUID.randomUUID(), req))
                        .isInstanceOf(ApiException.class).hasMessageContaining("请说明要改什么");
            }
            verify(runner, never()).propose(any(), any(), any(), any(), any());
            assertThat(service.planHistory().versions()).isEmpty();
        } finally {
            service.shutdown();
        }
    }

    @Test
    void clarificationDoesNotSavePlanOrCandidateUntilAnswer() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(call -> {
            Map<String, Object> payload = call.getArgument(0);
            assertThat(payload).containsEntry("prompt", "加搜索");
            if (!payload.containsKey("clarifications")) {
                return context.mapper().createObjectNode().put("question", "按什么字段搜索？");
            }
            var history = context.mapper().valueToTree(payload.get("clarifications"));
            assertThat(history.path(0).path("question").asText()).isEqualTo("按什么字段搜索？");
            assertThat(history.path(0).path("answer").asText()).isEqualTo("名称");
            return context.mapper().valueToTree(Map.of("plan",
                    List.of(new CodegenService.PlanItem("搜索", "按名称筛选"))));
        });
        var service = service(context, runner, mock(CodegenPreviewService.class));
        UUID first = UUID.randomUUID();
        UUID answer = UUID.randomUUID();
        try {
            service.startPlan(first, moduleRequest("", null, "加搜索"));
            var question = awaitGeneration(service, first);
            assertThat(question.status()).isEqualTo(CodegenService.GenerationStatus.NEEDS_CLARIFICATION);
            assertThat(question.message()).isEqualTo("按什么字段搜索？");
            assertThat(question.plan()).isEmpty();
            assertThat(question.sessionId()).isEmpty();
            assertThat(service.planHistory().versions()).isEmpty();
            assertThat(service.sessions()).isEmpty();
            var body = context.mapper().createObjectNode().put("answer", "名称");
            service.answerQuestion(answer, first.toString(), body);
            assertThat(awaitGeneration(service, answer).status()).isEqualTo(CodegenService.GenerationStatus.PLANNED);
            assertThat(service.planHistory().activePlanId()).isEqualTo(answer.toString());
            assertThat(service.planHistory().versions()).hasSize(1);
        } finally {
            service.shutdown();
        }
    }

    private CodegenService.GenerationTaskView awaitGeneration(CodegenService service, UUID id)
            throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            var task = service.generationTask(id.toString());
            if (task.status() != CodegenService.GenerationStatus.RUNNING) {
                return task;
            }
            Thread.sleep(25);
        }
        throw new AssertionError("generation task did not finish");
    }

    @Test
    void rejectsGeneratedModuleCssThatDependsOnShellSidebarLayout() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "module_candidate",
                  "summary": "wrong shell layout",
                  "steps": [{
                    "title": "style",
                    "path": "src/main/resources/orderly-ui/module.css",
                    "content": ".candidate { margin-left: var(--sidebar-expanded-width); }"
                  }]
                }
                """));
        CodegenService service = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );

        assertThatThrownBy(() -> service.generate(new CodegenService.GenerateRequest(
                "module",
                "create a module",
                "",
                "",
                "paper",
                List.of(),
                List.of(),
                List.of(),
                List.of()
        )))
                .isInstanceOf(com.orderly.host.api.ApiException.class)
                .hasMessageContaining("不得依赖宿主侧栏或应用壳布局")
                .hasMessageContaining("--sidebar-expanded-width");
    }

    @Test
    void candidateRejectsSystemMotionPreferenceBeforeCreatingSession() throws Exception {
        var context = contextWithTheme();
        var runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(context.mapper().readTree("""
                {"moduleId":"module_candidate","summary":"candidate","steps":[
                    {"path":"src/main/resources/orderly-ui/module.css",
                     "content":"@media (PREFERS-REDUCED-MOTION: reduce) {.timer {animation:none}}"}
                ]}
                """));
        var service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            var request = new CodegenService.GenerateRequest("module", "create a timer", "", "", "paper",
                    List.of(), List.of(), List.of(), List.of());
            assertThatThrownBy(() -> service.generate(request))
                    .isInstanceOfSatisfying(ApiException.class, error -> {
                        assertThat(error.code()).isEqualTo("CODEGEN_INVALID_PROPOSAL");
                        assertThat(error.getMessage()).contains("候选 CSS 不得使用系统动效偏好",
                                "src/main/resources/orderly-ui/module.css");
                    });
            assertThat(service.sessions()).isEmpty();
        } finally {
            service.shutdown();
        }
    }

    @Test
    void generateRequestKeepsMotionAnnotationsAndNodeCatalog() {
        List<Map<String, Object>> nodes = List.of(Map.of(
                "node", "motion-node-1",
                "tag", "article",
                "selector", "[data-orderly-motion-node=\"motion-node-1\"]",
                "sourceHint", "module.js:182"
        ));
        List<Map<String, Object>> annotations = List.of(Map.of(
                "annotationId", "annotation-1",
                "kind", "rect",
                "points", List.of(List.of(0.1, 0.2), List.of(0.4, 0.5)),
                "nodes", nodes
        ));

        CodegenService.GenerateRequest request = new CodegenService.GenerateRequest(
                "motion",
                "move selected card",
                "module_demo",
                "module",
                "paper",
                List.of(),
                List.of(),
                nodes,
                annotations
        );

        assertThat(request.motionNodes()).containsExactlyElementsOf(nodes);
        assertThat(request.motionAnnotations()).containsExactlyElementsOf(annotations);
    }

    @Test
    void rejectsMotionAnnotationCoordinatesOutsideNormalizedViewport() throws Exception {
        TestContext context = contextWithTheme();
        CodegenService service = service(
                context,
                mock(CodegenProposalRunner.class),
                mock(CodegenPreviewService.class)
        );

        assertThatThrownBy(() -> service.generate(new CodegenService.GenerateRequest(
                "motion",
                "move selected area",
                "",
                "framework",
                "paper",
                List.of(),
                List.of(),
                List.of(),
                List.of(Map.of(
                        "annotationId", "annotation-1",
                        "kind", "rect",
                        "points", List.of(List.of(-0.1, 0.2), List.of(0.4, 0.5))
                ))
        )))
                .isInstanceOf(com.orderly.host.api.ApiException.class)
                .hasMessageContaining("坐标必须位于 0 至 1");
    }

    @Test
    void rollsBackSelectedStepAndAllLaterSteps() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "",
                  "summary": "change theme motion",
                  "steps": [
                    {
                      "title": "motion",
                      "path": "motion.css",
                      "content": ".new-motion { transition: none; }"
                    },
                    {
                      "title": "tokens",
                      "path": "tokens.css",
                      "content": ":root { --codegen-test: 1; }"
                    }
                  ]
                }
                """));
        CodegenPreviewService preview = mock(CodegenPreviewService.class);
        CodegenService service = service(context, runner, preview);

        CodegenService.SessionView generated = service.generate(
                request("motion", "framework", "paper")
        );
        awaitBuild(service, generated.sessionId());

        CodegenService.SessionView rolledBack = service.rollbackStep(
                generated.sessionId(),
                generated.steps().getFirst().stepId()
        );

        assertThat(rolledBack.status()).isEqualTo("ROLLED_BACK");
        assertThat(rolledBack.buildStatus()).isEqualTo("ROLLED_BACK");
        assertThat(rolledBack.buildMessage()).isEqualTo("所有步骤已回滚。");
        assertThat(rolledBack.steps())
                .extracting(CodegenService.StepView::status)
                .containsOnly("ROLLED_BACK");
        Path workspace = tempDir.resolve(".orderly-data/codegen/workspaces")
                .resolve(generated.sessionId())
                .resolve("source");
        assertThat(Files.readString(
                workspace.resolve("motion.css")
        )).contains("original-motion");
        assertThat(Files.readString(
                workspace.resolve("tokens.css")
        )).contains("original-token");
    }

    @Test
    void appliesReviewedThemeVersionAndMarksItPendingRestart() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "",
                  "summary": "change motion",
                  "steps": [{
                    "title": "motion",
                    "path": "motion.css",
                    "content": ".candidate { opacity: 1; }"
                  }]
                }
                """));
        CodegenPreviewService preview = mock(CodegenPreviewService.class);
        when(preview.start(any(), any(), any(), any())).thenReturn(
                new CodegenPreviewService.PreviewHandle(
                        "http://127.0.0.1:18081/",
                        18081,
                        1
                )
        );
        CodegenService service = service(context, runner, preview);

        CodegenService.SessionView generated = service.generate(
                request("motion", "framework", "paper")
        );
        awaitBuild(service, generated.sessionId());
        service.preview(generated.sessionId());
        CodegenService.SessionView applied = service.apply(generated.sessionId());

        assertThat(applied.status()).isEqualTo("APPLIED");
        assertThat(applied.applyVersionId()).isNotBlank();
        assertThat(applied.previewStatus()).isEqualTo("STOPPED");
        assertThat(service.versions()).singleElement()
                .extracting(CodegenService.CodegenVersion::status)
                .isEqualTo("PENDING_RESTART");
        assertThat(Files.readString(
                tempDir.resolve("themes/paper/motion.css")
        )).contains(".candidate");
        assertThat(tempDir.resolve(".orderly-data/trash/codegen")).exists();
    }

    @Test
    void normalizesThemeRelativeFrameworkMotionPaths() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "",
                  "summary": "change motion",
                  "steps": [
                    {
                      "title": "motion",
                      "path": "themes/paper/motion.css",
                      "content": ".candidate { transition: none; }"
                    },
                    {
                      "title": "tokens",
                      "path": "paper/tokens.css",
                      "content": ":root { --candidate-token: 1; }"
                    }
                  ]
                }
                """));
        CodegenService service = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );

        CodegenService.SessionView generated = service.generate(
                request("motion", "framework", "paper")
        );
        awaitBuild(service, generated.sessionId());

        assertThat(generated.steps())
                .extracting(CodegenService.StepView::path)
                .containsExactly("motion.css", "tokens.css");
        Path workspace = tempDir.resolve(".orderly-data/codegen/workspaces")
                .resolve(generated.sessionId())
                .resolve("source");
        assertThat(Files.readString(workspace.resolve("motion.css")))
                .contains(".candidate");
        assertThat(Files.readString(workspace.resolve("tokens.css")))
                .contains("--candidate-token");
    }

    @Test
    void rollbackMovesNewFilesIntoProjectTrash() throws Exception {
        TestContext context = contextWithoutTokens();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "",
                  "summary": "add tokens",
                  "steps": [{
                    "title": "tokens",
                    "path": "tokens.css",
                    "content": ":root { --candidate-token: 1; }"
                  }]
                }
                """));
        CodegenService service = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );

        CodegenService.SessionView generated = service.generate(
                request("motion", "framework", "paper")
        );
        awaitBuild(service, generated.sessionId());
        CodegenService.SessionView rolledBack = service.rollbackStep(
                generated.sessionId(),
                generated.steps().getFirst().stepId()
        );

        assertThat(rolledBack.status()).isEqualTo("ROLLED_BACK");
        Path workspace = tempDir.resolve(".orderly-data/codegen/workspaces")
                .resolve(generated.sessionId())
                .resolve("source");
        assertThat(workspace.resolve("tokens.css")).doesNotExist();
        Path trash = tempDir.resolve(".orderly-data/trash/codegen")
                .resolve(generated.sessionId());
        assertThat(trash).exists();
        try (var files = Files.walk(trash)) {
            assertThat(files
                    .filter(Files::isRegularFile)
                    .map(path -> {
                        try {
                            return Files.readString(path);
                        } catch (Exception exception) {
                            throw new AssertionError(exception);
                        }
                    })
                    .toList())
                    .anySatisfy(content ->
                            assertThat(content).contains("--candidate-token"));
        }
    }

    @Test
    void resetsPersistedPreviewStateWhenHostRestarts() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "",
                  "summary": "change motion",
                  "steps": [{
                    "title": "motion",
                    "path": "motion.css",
                    "content": ".candidate { opacity: 1; }"
                  }]
                }
                """));
        CodegenPreviewService preview = mock(CodegenPreviewService.class);
        when(preview.start(any(), any(), any(), any())).thenReturn(
                new CodegenPreviewService.PreviewHandle(
                        "http://127.0.0.1:18081/",
                        18081,
                        1
                )
        );
        CodegenService first = service(context, runner, preview);
        CodegenService.SessionView generated = first.generate(
                request("motion", "framework", "paper")
        );
        first.preview(generated.sessionId());
        assertThat(first.session(generated.sessionId()).previewStatus()).isEqualTo("READY");
        first.shutdown();

        CodegenService restarted = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );
        CodegenService.SessionView restored = restarted.session(generated.sessionId());

        assertThat(restored.previewStatus()).isEqualTo("STOPPED");
        assertThat(restored.previewUrl()).isEmpty();
        restarted.shutdown();
    }

    @Test
    void continuesUnappliedTimerAndKeepsFormalModuleSelectionIndependent() throws Exception {
        TestContext context = contextWithTheme();
        Files.writeString(tempDir.resolve("pom.xml"), """
                <project><modelVersion>4.0.0</modelVersion><groupId>com.orderly</groupId>
                <artifactId>orderly</artifactId><version>0.1.0</version><packaging>pom</packaging></project>
                """);
        String css = "src/main/resources/orderly-ui/module.css";
        String script = "src/main/resources/orderly-ui/module.js";
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(call -> {
            Map<String, Object> payload = call.getArgument(0);
            String target = payload.get("targetModuleId").toString();
            Map<?, ?> files = (Map<?, ?>) payload.get("files");
            var proposal = context.mapper().createObjectNode();
            var steps = proposal.put("summary", "timer marks").putArray("steps");
            if (target.isEmpty()) {
                proposal.put("moduleId", "module_timer");
                assertThat(files).isEmpty();
                Map.of(
                        "pom.xml", """
                                <project><modelVersion>4.0.0</modelVersion>
                                <parent><groupId>com.orderly</groupId><artifactId>orderly</artifactId>
                                <version>0.1.0</version></parent><artifactId>module_timer</artifactId>
                                <dependencies><dependency><groupId>com.orderly</groupId>
                                <artifactId>orderly-kernel</artifactId><version>0.1.0</version></dependency>
                                </dependencies></project>
                                """,
                        "src/main/resources/META-INF/services/com.orderly.kernel.OrderlyModule", "Timer",
                        "src/main/resources/orderly-modules/module_timer.json", """
                                {"moduleId":"module_timer","title":"Timer","description":"Timer",
                                 "order":1,"actions":[],"plannerRules":[],
                                 "queries":[{"id":"timer.read","title":"Read","description":"Read","parameters":[]}]}
                                """,
                        "src/main/resources/orderly-ui/module.json", "{}",
                        script, "export default function mount() {}",
                        css, ".original { opacity: 1; }",
                        "src/main/java/Timer.java", "class Timer {}"
                ).forEach((path, body) -> steps.addObject().put("path", path).put("content", body));
            } else if ("module_timer".equals(target)) {
                assertThat(payload.get("prompt")).isIn("请在秒表和倒计时中加入标记功能", "从旧版本加入记录");
                assertThat(payload).doesNotContainKey("sourceSessionId");
                assertThat(files.get(css)).isEqualTo(".original { opacity: 1; }");
                assertThat(files.get(script)).isEqualTo("export default function mount() {}");
                steps.addObject().put("path", css).put("content", ".marks { opacity: 1; }");
            } else if ("module_calendar".equals(target)) {
                assertThat(files.get("calendar.txt")).isEqualTo("selected formal module");
                assertThat(files.get(css)).isNull();
                return context.mapper().readTree("""
                        {"kind":"NO_CANDIDATE","reason":"OUT_OF_SCOPE"}
                        """);
            } else {
                throw new AssertionError("Unexpected selected module " + target);
            }
            return proposal;
        });
        var service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            var parent = service.generate(moduleRequest("", null, "生成一个计时器"));
            Path codegen = tempDir.resolve(".orderly-data/codegen");
            Path parentSource = codegen.resolve("workspaces").resolve(parent.sessionId()).resolve("source");
            var child = service.generate(moduleRequest("module_timer", parent.sessionId(),
                    "请在秒表和倒计时中加入标记功能"));
            Path childSource = codegen.resolve("workspaces").resolve(child.sessionId()).resolve("source");

            assertThat(child.sessionId()).isNotEqualTo(parent.sessionId());
            assertThat(child.steps()).hasSize(parent.steps().size());
            assertThat(child.steps()).filteredOn(step -> css.equals(step.path())).singleElement()
                    .satisfies(step -> assertThat(step.existedBefore()).isFalse());
            assertThat(Files.readString(childSource.resolve(css))).contains(".marks");
            assertThat(Files.readString(parentSource.resolve(css))).contains(".original");
            assertThat(Files.readString(childSource.resolve(script))).isEqualTo(Files.readString(parentSource.resolve(script)));
            assertThat(context.moduleSource().resolve("module_timer")).doesNotExist();

            assertThatThrownBy(() -> service.rollbackStep(child.sessionId(), child.steps().getFirst().stepId()))
                    .isInstanceOfSatisfying(ApiException.class, error ->
                            assertThat(error.code()).isEqualTo("CODEGEN_VERSION_ONLY_ROLLBACK"));
            var branched = service.generate(moduleRequest("module_timer", parent.sessionId(), "从旧版本加入记录"));
            assertThat(service.session(parent.sessionId()).status()).isEqualTo("GENERATED");
            assertThat(service.session(child.sessionId()).status()).isEqualTo("GENERATED");
            assertThat(service.session(branched.sessionId()).status()).isEqualTo("GENERATED");
            assertThat(Files.readString(parentSource.resolve(css))).contains(".original").doesNotContain(".marks");
            assertThat(Files.readString(childSource.resolve(css))).contains(".marks");
            assertThat(context.moduleSource().resolve("module_timer")).doesNotExist();

            assertThatThrownBy(() -> service.generate(moduleRequest("module_calendar", parent.sessionId(), "edit")))
                    .isInstanceOfSatisfying(ApiException.class, error ->
                            assertThat(error.code()).isEqualTo("CODEGEN_CANDIDATE_TARGET_MISMATCH"));
            var missingTask = UUID.randomUUID();
            service.startGeneration(missingTask, moduleRequest("module_timer", "missing-session", "edit"));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            var failed = service.generationTask(missingTask.toString());
            while (failed.status() == CodegenService.GenerationStatus.RUNNING && System.nanoTime() < deadline) {
                Thread.sleep(25);
                failed = service.generationTask(missingTask.toString());
            }
            assertThat(failed.status()).isEqualTo(CodegenService.GenerationStatus.FAILED);
            assertThat(failed.stage()).isEqualTo(CodegenService.GenerationStage.PREPARING);
            assertThat(failed.message()).contains("生成会话不存在", "诊断 ID");

            Path calendar = Files.createDirectories(context.moduleSource().resolve("module_calendar"));
            Files.writeString(calendar.resolve("calendar.txt"), "selected formal module");
            assertThatThrownBy(() -> service.generate(moduleRequest("module_calendar", null, "edit")))
                    .isInstanceOfSatisfying(ApiException.class, error ->
                            assertThat(error.code()).isEqualTo("CODEGEN_NO_CANDIDATE"));
        } finally {
            service.shutdown();
        }
    }

    @Test
    void refusesToApplyCandidateAfterAnotherVersionCreatesTheFormalModule() throws Exception {
        TestContext context = contextWithTheme();
        var service = service(context, mock(CodegenProposalRunner.class), mock(CodegenPreviewService.class));
        try {
            String sessionId = UUID.randomUUID().toString();
            String moduleId = "module_timer";
            Path data = tempDir.resolve(".orderly-data/codegen");
            Path candidate = Files.createDirectories(data.resolve("workspaces").resolve(sessionId).resolve("source"));
            Files.writeString(candidate.resolve("pom.xml"), "candidate");
            Path sessionFile = data.resolve("sessions").resolve(sessionId + ".json");
            context.mapper().writeValue(sessionFile.toFile(), new CodegenService.CodegenSession(
                    1, sessionId, "module", "module", "", moduleId, moduleId, "edit", "candidate",
                    "GENERATED", List.of(), Map.of(), "",
                    new CodegenService.BuildState("READY", "", "", "", ""),
                    new CodegenService.PreviewState("READY", "", ""), "", "", "", "", null));
            Path live = Files.createDirectories(context.moduleSource().resolve(moduleId));
            Files.writeString(live.resolve("pom.xml"), "newer formal version");

            assertThatThrownBy(() -> service.apply(sessionId))
                    .isInstanceOfSatisfying(ApiException.class, error ->
                            assertThat(error.code()).isEqualTo("CODEGEN_SOURCE_CHANGED"));
            assertThat(Files.readString(live.resolve("pom.xml"))).isEqualTo("newer formal version");
            assertThat(service.versions()).isEmpty();
            assertThat(service.session(sessionId).applyVersionId()).isEmpty();
        } finally {
            service.shutdown();
        }
    }

    private CodegenService.GenerateRequest moduleRequest(String moduleId, String sourceSessionId, String prompt) {
        return new CodegenService.GenerateRequest("module", prompt, moduleId, "", "paper",
                List.of(), List.of(), List.of(), List.of(), null, null, List.of(), false, null,
                false, sourceSessionId);
    }

    @Test
    void rejectsIncompleteNewModuleProposalBeforeBuild() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "module_candidate",
                  "summary": "incomplete",
                  "steps": [{
                    "title": "pom",
                    "path": "pom.xml",
                    "content": "<project/>"
                  }]
                }
                """));
        CodegenService service = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );

        assertThatThrownBy(() -> service.generate(new CodegenService.GenerateRequest(
                "module",
                "create a module",
                "",
                "",
                "paper",
                List.of(),
                List.of(),
                List.of(),
                List.of()
        )))
                .isInstanceOf(com.orderly.host.api.ApiException.class)
                .hasMessageContaining("缺少必需文件");
        assertThat(tempDir.resolve("Module/module_candidate")).doesNotExist();
    }

    @Test
    void rejectsTraversalInGeneratedModulePaths() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "module_candidate",
                  "summary": "unsafe",
                  "steps": [{
                    "title": "escape",
                    "path": "../escape.java",
                    "content": "class Escape {}"
                  }]
                }
                """));
        CodegenService service = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );

        assertThatThrownBy(() -> service.generate(new CodegenService.GenerateRequest(
                "module",
                "create a module",
                "",
                "",
                "paper",
                List.of(),
                List.of(),
                List.of(),
                List.of()
        )))
                .isInstanceOf(com.orderly.host.api.ApiException.class)
                .hasMessageContaining("未规范化的文件路径");
    }

    @Test
    void acceptsRequiredModuleSpiDescriptorPathBeforeCompletenessCheck() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(new ObjectMapper().readTree("""
                {
                  "moduleId": "module_candidate",
                  "summary": "spi descriptor",
                  "steps": [{
                    "title": "spi",
                    "path": "src/main/resources/META-INF/services/com.orderly.kernel.OrderlyModule",
                    "content": "com.orderly.module.candidate.CandidateModule\\n"
                  }]
                }
                """));
        CodegenService service = service(
                context,
                runner,
                mock(CodegenPreviewService.class)
        );

        assertThatThrownBy(() -> service.generate(new CodegenService.GenerateRequest(
                "module",
                "create a module",
                "",
                "",
                "paper",
                List.of(),
                List.of(),
                List.of(),
                List.of()
        )))
                .isInstanceOf(com.orderly.host.api.ApiException.class)
                .hasMessageContaining("缺少必需文件")
                .hasMessageNotContaining("不支持该文本文件类型");
    }

    @Test
    void injectsMissingParentRelativePathIntoGeneratedPom() {
        String pom = """
                <project>
                  <parent>
                    <groupId>com.orderly</groupId>
                    <artifactId>orderly-parent</artifactId>
                    <version>0.1.0</version>
                  </parent>
                </project>
                """;

        String patched = CodegenService.ensureParentRelativePath(
                pom,
                "D:/work/Orderly/pom.xml",
                new CodegenService.ParentCoordinates(
                        "com.orderly",
                        "orderly-parent",
                        "0.1.0"
                )
        );

        assertThat(patched).contains(
                "<relativePath>D:/work/Orderly/pom.xml</relativePath>"
        );
        assertThat(patched.indexOf("<relativePath>"))
                .isGreaterThan(patched.indexOf("</artifactId>"));
    }

    @Test
    void replacesEmptySelfClosingParentRelativePath() {
        String pom = """
                <project>
                  <parent>
                    <groupId>com.orderly</groupId>
                    <artifactId>orderly-parent</artifactId>
                    <version>0.1.0</version>
                    <relativePath/>
                  </parent>
                </project>
                """;

        String patched = CodegenService.ensureParentRelativePath(
                pom,
                "D:/work/Orderly/pom.xml",
                new CodegenService.ParentCoordinates(
                        "com.orderly",
                        "orderly-parent",
                        "0.1.0"
                )
        );

        assertThat(patched)
                .contains("<relativePath>D:/work/Orderly/pom.xml</relativePath>")
                .doesNotContain("<relativePath/>");
    }

    @Test
    void normalizesWrongGeneratedParentCoordinates() {
        String pom = """
                <project>
                  <modelVersion>4.0.0</modelVersion>
                  <parent>
                    <groupId>com.orderly</groupId>
                    <artifactId>orderly-parent</artifactId>
                    <version>1.0.0</version>
                    <relativePath/>
                  </parent>
                </project>
                """;

        String patched = CodegenService.ensureParentRelativePath(
                pom,
                "D:/work/Orderly/pom.xml",
                CodegenService.parentCoordinates("""
                        <project>
                          <parent>
                            <groupId>org.springframework.boot</groupId>
                            <artifactId>spring-boot-starter-parent</artifactId>
                            <version>3.4.12</version>
                          </parent>
                          <groupId>com.orderly</groupId>
                          <artifactId>orderly-parent</artifactId>
                          <version>0.1.0</version>
                        </project>
                        """)
        );

        assertThat(patched)
                .contains("<version>0.1.0</version>")
                .doesNotContain("<version>1.0.0</version>");
    }

    @Test
    void normalizesKernelDependencyVersion() {
        String pom = """
                <project>
                  <dependencies>
                    <dependency>
                      <groupId>com.orderly</groupId>
                      <artifactId>orderly-kernel</artifactId>
                    </dependency>
                  </dependencies>
                </project>
                """;

        String patched = CodegenService.ensureKernelDependencyVersion(pom);

        assertThat(patched).contains(
                "<version>${project.version}</version>"
        );
    }

    @Test
    void normalizesGeneratedModuleArtifactId() {
        String pom = """
                <project>
                  <parent>
                    <groupId>com.orderly</groupId>
                    <artifactId>orderly-parent</artifactId>
                    <version>0.1.0</version>
                  </parent>
                  <artifactId>human-readable-name</artifactId>
                  <dependencies>
                    <dependency>
                      <groupId>com.orderly</groupId>
                      <artifactId>orderly-kernel</artifactId>
                      <version>${project.version}</version>
                    </dependency>
                  </dependencies>
                </project>
                """;

        String patched = CodegenService.ensureModuleArtifactId(
                pom,
                "module_candidate"
        );

        assertThat(patched).contains(
                "<artifactId>module_candidate</artifactId>"
        );
        assertThat(patched).doesNotContain(
                "<artifactId>human-readable-name</artifactId>"
        );
        assertThat(patched).contains(
                "<artifactId>orderly-kernel</artifactId>"
        );
    }

    @Test
    void sourceHashIgnoresMavenTargetDirectory() throws Exception {
        Path source = tempDir.resolve("source-hash");
        Files.createDirectories(source.resolve("src/main/java"));
        Files.writeString(
                source.resolve("src/main/java/Candidate.java"),
                "final class Candidate {}"
        );
        String beforeBuild = CodegenService.hashTree(source);

        Files.createDirectories(source.resolve("target/classes"));
        Files.writeString(
                source.resolve("target/classes/Candidate.class"),
                "compiled-output"
        );

        assertThat(CodegenService.hashTree(source)).isEqualTo(beforeBuild);
    }

    @Test
    void normalizesLegacyGeneratedUiManifestToHostContract() throws Exception {
        String normalized = CodegenService.normalizeModuleUiManifest("""
                {
                  "schemaVersion": 1,
                  "moduleId": "module_candidate",
                  "id": "candidate-view",
                  "title": "候选模块",
                  "entry": "module.js",
                  "styles": ["module.css"],
                  "assets": {"hero": "assets/hero.png"},
                  "views": []
                }
                """, "module_candidate", "candidate.query");

        ObjectMapper mapper = new ObjectMapper();
        var root = mapper.readTree(normalized);
        assertThat(root.path("version").asInt()).isEqualTo(1);
        assertThat(root.path("view").path("id").asText())
                .isEqualTo("candidate-view");
        assertThat(root.path("view").path("caption").asText())
                .isEqualTo("候选模块");
        assertThat(root.path("card").path("queryId").asText())
                .isEqualTo("candidate.query");
        assertThat(root.path("script").asText()).isEqualTo("module.js");
        assertThat(root.path("style").asText()).isEqualTo("module.css");
        assertThat(root.path("assets").path("hero").asText()).isEqualTo("assets/hero.png");
        assertThat(root.has("schemaVersion")).isFalse();
        assertThat(root.has("entry")).isFalse();
        assertThat(root.has("styles")).isFalse();
    }

    @Test
    void rejectsGeneratedUiScriptWithoutDefaultMountExport() {
        assertThatThrownBy(() ->
                CodegenService.requireDefaultModuleExport(
                        "(function () { globalThis.OrderlyModules = {}; })();"
                )
        )
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("export default");

        assertThat(CodegenService.requireDefaultModuleExport(
                "export default async function mount(root, context) {}"
        )).contains("export default");
    }

    private TestContext contextWithTheme() throws Exception {
        return contextWithTheme(true);
    }

    private TestContext contextWithoutTokens() throws Exception {
        return contextWithTheme(false);
    }


    @ParameterizedTest
    @CsvSource({
            "missing plannerRules, plannerRules",
            "invalid parameters, parameters",
            "mismatched moduleId, moduleId",
            "additional contract, 只能声明一份"
    })
    void rejectsInvalidCandidateContractBeforeRegisteringSession(String defect, String field)
            throws Exception {
        TestContext context = contextWithTheme();
        String moduleId = "module_candidate";
        String path = "src/main/resources/orderly-modules/" + moduleId + ".json";
        Path source = context.moduleSource().resolve(moduleId);
        Path manifest = source.resolve(path);
        Files.createDirectories(manifest.getParent());
        Files.writeString(manifest, "{}");

        var contract = context.mapper().createObjectNode();
        contract.put("moduleId", moduleId).put("title", "Candidate").put("description", "test")
                .put("order", 1);
        contract.putArray("actions");
        var query = contract.putArray("queries").addObject();
        query.put("id", "candidate.read").put("title", "Read").put("description", "test");
        query.putArray("parameters");
        contract.putArray("plannerRules");
        switch (defect) {
            case "missing plannerRules" -> contract.remove("plannerRules");
            case "invalid parameters" -> query.putObject("parameters");
            case "mismatched moduleId" -> contract.put("moduleId", "module_other");
            case "additional contract" -> { }
            default -> throw new AssertionError(defect);
        }

        var proposal = context.mapper().createObjectNode();
        proposal.put("moduleId", moduleId).put("summary", "candidate");
        var steps = proposal.putArray("steps");
        steps.addObject().put("path", path).put("content", contract.toString());
        if ("additional contract".equals(defect)) {
            steps.addObject().put("path", "src/main/resources/orderly-modules/extra.json")
                    .put("content", contract.toString());
        }
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            Map<String, Object> payload = invocation.getArgument(0);
            assertThat(payload.get("moduleSchema").toString()).contains("plannerRules");
            assertThat(payload.get("moduleUiSchema").toString()).contains("settings", "assets", "view");
            assertThat(payload.get("moduleJavaApi").toString())
                    .contains("ModuleResult(java.lang.String, java.util.Map<java.lang.String, java.lang.Object>)",
                            "com.orderly.kernel.ModuleResult completed(java.lang.String)", " moveToTrash(")
                    .doesNotContain(" success(");
            assertThat(payload.get("themeVariables").toString()).contains("--color-surface");
            assertThat(payload.get("moduleSpi").toString())
                    .contains("com.orderly.kernel.ModuleResult execute(",
                            "com.orderly.kernel.ModuleResult rollback(");
            assertThat(payload.get("motionVariables").toString()).contains("--duration-fast", "--ease-out");
            return proposal;
        });

        CodegenService service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            var request = new CodegenService.GenerateRequest("module", "update candidate", moduleId,
                    "", "paper", List.of(), List.of(), List.of(), List.of());
            // Supply the other source files needed by the candidate before its contract is read.
            for (String file : List.of("pom.xml",
                    "src/main/resources/META-INF/services/com.orderly.kernel.OrderlyModule",
                    "src/main/resources/orderly-ui/module.json",
                    "src/main/resources/orderly-ui/module.js",
                    "src/main/resources/orderly-ui/module.css",
                    "src/main/java/Candidate.java")) {
                Path target = source.resolve(file);
                Files.createDirectories(target.getParent());
                Files.writeString(target, "");
            }
            assertThatThrownBy(() -> service.generate(request))
                    .isInstanceOfSatisfying(ApiException.class, error -> {
                        assertThat(error.code()).isEqualTo("CODEGEN_INVALID_PROPOSAL");
                        assertThat(error.getMessage()).contains(path, field);
                    });
            assertThat(service.sessions()).isEmpty();
            assertThat(Files.readString(manifest)).isEqualTo("{}");
        } finally {
            service.shutdown();
        }
    }

    @ParameterizedTest
    @CsvSource({"0, 1, false, false, false", "3, 4, false, false, false", "3, 2, true, false, false",
            "3, 2, false, true, false", "-1, 2, false, false, false", "3, 4, false, false, true"})
    void repairsOrLimitsTheSameContractError(int limit, int expectedCalls, boolean corrected,
                                            boolean interrupted, boolean cancelRetry) throws Exception {
        TestContext context = contextWithTheme();
        String id = "module_candidate";
        String relative = "src/main/resources/orderly-modules/" + id + ".json";
        Path source = context.moduleSource().resolve(id);
        for (String path : List.of("pom.xml", "src/main/resources/META-INF/services/com.orderly.kernel.OrderlyModule",
                "src/main/resources/orderly-ui/module.json", "src/main/resources/orderly-ui/module.js",
                "src/main/resources/orderly-ui/module.css", "src/main/java/Candidate.java", relative)) {
            Path file = source.resolve(path);
            Files.createDirectories(file.getParent());
            Files.writeString(file, "{}");
        }
        Files.writeString(tempDir.resolve("pom.xml"), """
                <project><modelVersion>4.0.0</modelVersion><groupId>com.orderly</groupId>
                <artifactId>orderly-parent</artifactId><version>0.1.0</version><packaging>pom</packaging></project>
                """);
        Files.writeString(source.resolve("pom.xml"), """
                <project><modelVersion>4.0.0</modelVersion><parent><groupId>com.orderly</groupId>
                <artifactId>orderly-parent</artifactId><version>0.1.0</version></parent>
                <artifactId>module_candidate</artifactId>
                <dependencies><dependency><groupId>com.orderly</groupId><artifactId>orderly-kernel</artifactId>
                <version>0.1.0</version></dependency></dependencies></project>
                """);
        Files.writeString(source.resolve("src/main/resources/orderly-ui/module.js"),
                "export default async function mount(root, context) {}");
        var calls = new java.util.concurrent.atomic.AtomicInteger();
        var repairing = new CountDownLatch(1);
        var interruptedRepair = new CountDownLatch(1);
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        when(runner.propose(any(), any(), any(), any(), any())).thenAnswer(invocation -> {
            int call = calls.incrementAndGet();
            Map<String, Object> payload = invocation.getArgument(0);
            if (cancelRetry && call > expectedCalls) {
                repairing.countDown();
                try {
                    new CountDownLatch(1).await(8, TimeUnit.SECONDS);
                } catch (InterruptedException error) {
                    interruptedRepair.countDown();
                    Thread.currentThread().interrupt();
                }
            }
            if (call > 1) {
                assertThat((Map<?, ?>) payload.get("files")).hasSize(1);
                assertThat(payload.get("repairTarget").toString()).contains(relative, "JSON_SYNTAX");
                assertThat(payload).doesNotContainKeys("attachments", "plan");
                if (interrupted) throw new ApiException(org.springframework.http.HttpStatus.BAD_GATEWAY,
                        "CODEGEN_AGENT_FAILED", "读取模型结果失败 · RemoteProtocolError");
            }
            var proposal = context.mapper().createObjectNode();
            proposal.put("moduleId", id).put("summary", "candidate");
            String candidate = corrected && call == 2 ? """
                    {"moduleId":"module_candidate","title":"Candidate","description":"A test module","order":1,
                     "actions":[],"queries":[{"id":"candidate.read","title":"Read","description":"Read","parameters":[]}],
                     "plannerRules":[]}
                    """ : "\n".repeat(call) + "{ BROKEN }";
            proposal.putArray("steps").addObject().put("path", relative).put("content", candidate);
            return proposal;
        });
        CodegenService service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            if (limit < 0) service.saveRepairSettings(new CodegenService.RepairSettings(3, 1));
            var request = new CodegenService.GenerateRequest("module", "update candidate", id, "", "paper",
                    List.of(), List.of(), List.of(), List.of(), null, null, List.of(), false, null,
                    limit < 0, null, null, limit < 0 ? null : limit);
            if (corrected) {
                var generated = service.generate(request);
                assertThat(generated.interfaces()).containsKey("queries");
                assertThat(calls.get()).isEqualTo(expectedCalls);
                assertThat(Files.readString(source.resolve(relative))).isEqualTo("{}");
                long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(35);
                while (System.nanoTime() < deadline) {
                    if (List.of("FAILED", "READY").contains(service.session(generated.sessionId()).buildStatus())) return;
                    Thread.sleep(100);
                }
                throw new AssertionError("候选构建未在测试期限内结束");
            }
            UUID task = UUID.randomUUID();
            service.startGeneration(task, request);
            var view = awaitGeneration(service, task);
            assertThat(calls.get()).isEqualTo(expectedCalls);
            assertThat(view.stage()).isEqualTo(CodegenService.GenerationStage.VALIDATING);
            if (limit == 0) {
                assertThat(view.message()).contains(relative, "JSON_SYNTAX");
            } else {
                var paused = service.session(view.sessionId());
                assertThat(paused.buildStatus()).isEqualTo("FAILED");
                assertThat(paused.repairState()).isEqualTo("PAUSED");
                String count = interrupted || limit < 0 ? "当前错误 1/3 次" : "当前错误 3/3 次";
                int lineNumber = interrupted ? 2 : expectedCalls + 1;
                if (limit < 0) {
                    assertThat(paused.buildMessage()).contains("整单自动 1/1 次");
                    CodegenService reopened = service(context, runner, mock(CodegenPreviewService.class));
                    try {
                        assertThat(reopened.repairSettings()).isEqualTo(new CodegenService.RepairSettings(3, 1));
                        assertThat(reopened.session(view.sessionId()).repairState()).isEqualTo("EXPIRED");
                        assertThat(calls.get()).isEqualTo(expectedCalls);
                    } finally {
                        reopened.shutdown();
                    }
                }
                assertThat(paused.buildMessage()).contains(relative, "JSON_SYNTAX", count, "契约 JSON 无效");
                if (interrupted) assertThat(paused.buildMessage()).contains("模型请求中断", "RemoteProtocolError");
                var location = service.repairLocation(view.sessionId());
                assertThat(location.path()).isEqualTo(relative);
                assertThat(location.line()).isEqualTo(lineNumber);
                assertThat(location.lines()).anyMatch(line -> line.line() == lineNumber && line.content().contains("BROKEN"));
                var retry = service.retryRepair(view.sessionId());
                if (cancelRetry) {
                    assertThat(repairing.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThat(service.cancelBuild(view.sessionId(), UUID.randomUUID())).isFalse();
                    UUID buildId = UUID.fromString(retry.buildId());
                    assertThat(service.cancelBuild(view.sessionId(), buildId)).isTrue();
                    assertThat(interruptedRepair.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThat(awaitBuildStatus(service, view.sessionId(), "CANCELLED").repairState()).isEqualTo("NONE");
                    assertThat(service.cancelBuild(view.sessionId(), buildId)).isFalse();
                    assertThat(Files.readString(source.resolve(relative))).isEqualTo("{}");
                    return;
                }
                for (int round = 0; round < 150 && !"FAILED".equals(service.session(view.sessionId()).buildStatus()); round++) {
                    Thread.sleep(20);
                }
                assertThat(service.session(view.sessionId()).buildMessage()).contains(count, "手动追加 1 次");
                assertThat(calls.get()).isEqualTo(expectedCalls + 1);
                if (interrupted) {
                    assertThat(service.repairLocation(view.sessionId()).line()).isEqualTo(lineNumber);
                    assertThat(service.session(view.sessionId()).buildMessage()).contains("模型请求中断");
                }
            }
            assertThat(Files.readString(source.resolve(relative))).isEqualTo("{}");
        } finally {
            service.shutdown();
        }
    }

    @Test
    void candidateMavenUsesConfiguredOfflineRepositoryInsteadOfLegacyCache() throws Exception {
        Path legacy = Files.createDirectory(tempDir.resolve(".m2-repository"));
        Path configured = Files.createDirectory(tempDir.resolve("verified offline repository"));
        Path pom = tempDir.resolve("candidate/pom.xml");
        assertThat(CodegenService.candidateMavenCommand("mvn", pom, tempDir,
                configured.toString(), true)).containsExactly(
                "mvn", "-q", "-f", pom.toString(), "-DskipTests", "-o",
                "-Dmaven.repo.local=" + configured, "package");
        assertThat(CodegenService.candidateMavenCommand("mvn", pom, tempDir, "", false))
                .contains("-Dmaven.repo.local=" + legacy).doesNotContain("-o");
        assertThatThrownBy(() -> CodegenService.candidateMavenCommand("mvn", pom, tempDir,
                "not-present", true)).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("未回退到默认仓库");
    }

    @Test
    void separatesMavenDependencyFailuresFromCompilerDiagnostics() {
        assertThat(CodegenService.isMavenDependencyFailure("[ERROR] Could not resolve dependencies")).isTrue();
        assertThat(CodegenService.isMavenDependencyFailure("[ERROR] Non-resolvable parent POM")).isTrue();
        assertThat(CodegenService.isMavenDependencyFailure("[ERROR] Compilation failure: cannot find symbol")).isFalse();
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
    void compilerDiagnosticAcceptsMavenWindowsSlashBeforeDrive() throws Exception {
        Path source = tempDir.resolve("src/main/java/Example.java");
        Files.createDirectories(source.getParent());
        Files.writeString(source, "class Example {}");
        var diagnostic = CodegenService.candidateCompileFailure(tempDir, "[ERROR] /"
                + source.toString().replace('\\', '/') + ":[1,7] cannot find symbol");
        assertThat(diagnostic).isNotNull();
        assertThat(diagnostic.diagnostic.path()).isEqualTo("src/main/java/Example.java");
        assertThat(diagnostic.diagnostic.line()).isEqualTo(1);
        assertThat(diagnostic.diagnostic.column()).isEqualTo(7);
    }

    @Test
    void compilerLocationIsCandidateRelativeAndDoesNotIncludeRawMavenOutput() throws Exception {
        TestContext context = contextWithTheme();
        Path root = context.moduleSource();
        Path source = root.resolve("src/main/java/Example.java");
        Files.createDirectories(source.getParent());
        Files.writeString(source, "class Example {}");
        var diagnostic = CodegenService.candidateCompileFailure(root,
                "[ERROR] " + source + ":[14,27] cannot find symbol private-sentinel");
        assertThat(diagnostic).isNotNull();
        assertThat(diagnostic.diagnostic.path()).isEqualTo("src/main/java/Example.java");
        assertThat(diagnostic.diagnostic.line()).isEqualTo(14);
        assertThat(diagnostic.diagnostic.column()).isEqualTo(27);
        assertThat(diagnostic.getMessage()).doesNotContain("private-sentinel", root.toString());
        assertThat(CodegenService.candidateCompileFailure(root, "[ERROR] Could not resolve dependencies")).isNull();
    }

    @Test
    void validatesMotionAgainstMergedCandidateStylesBeforeRegisteringSession() throws Exception {
        TestContext context = contextWithTheme();
        CodegenProposalRunner runner = mock(CodegenProposalRunner.class);
        var proposal = context.mapper().createObjectNode();
        proposal.put("summary", "motion candidate");
        var steps = proposal.putArray("steps");
        var motion = steps.addObject().put("path", "motion.css");
        steps.addObject().put("path", "tokens.css").put("content", ":root { --candidate-duration: 1ms; }");
        when(runner.propose(any(), any(), any(), any(), any())).thenReturn(proposal);
        CodegenService service = service(context, runner, mock(CodegenPreviewService.class));
        try {
            motion.put("content", ".candidate { animation-duration: var(--missing, var(--also-missing)); }");
            assertThatThrownBy(() -> service.generate(request("motion", "framework", "paper")))
                    .isInstanceOfSatisfying(ApiException.class, error -> {
                        assertThat(error.code()).isEqualTo("CODEGEN_INVALID_PROPOSAL");
                        assertThat(error.getMessage()).contains("--also-missing", "motion.css");
                    });
            assertThat(service.sessions()).isEmpty();

            motion.put("content", """
                    .candidate {
                      animation: fade var(--candidate-duration) var(--ease-out);
                      transition-duration: var(--optional, var(--duration-fast));
                    }
                    """);
            CodegenService.SessionView ready = service.generate(request("motion", "framework", "paper"));
            assertThat(ready.buildStatus()).isEqualTo("READY");

            service.rollbackStep(ready.sessionId(), ready.steps().get(1).stepId());
            var failed = awaitBuildStatus(service, ready.sessionId(), "FAILED");
            assertThat(failed.buildMessage()).contains("--candidate-duration", "motion.css");
        } finally {
            service.shutdown();
        }
    }

    @Test
    void limitsMotionValidationToNewUnresolvedReferences() {
        Set<String> known = Set.of("--duration-fast");
        String existing = ".old { animation-duration: var(--old); }";
        assertThat(CodegenCssVariables.newUnresolved(existing,
                existing + ".new { animation: fade var(--duration-fast, var(--unused)); }",
                known, known)).isNull();
        assertThat(CodegenCssVariables.newUnresolved(existing,
                existing + ".new { animation-duration: var(--old); }",
                known, known)).isEqualTo("--old");
        assertThat(CodegenCssVariables.newUnresolved(existing,
                ".old { transition-duration: var(--old); }", known, known)).isEqualTo("--old");
        assertThat(CodegenCssVariables.newUnresolved("",
                ".new { animation-name: var(--optional, \"fade\"); }",
                known, known)).isNull();
        assertThat(CodegenCssVariables.newUnresolved("",
                "/* --ghost: 1ms; */ .new { animation-duration: var(--ghost); }",
                known, known)).isEqualTo("--ghost");
    }

    @Test
    void backfillsCandidateNumbersAndKeepsThemAcrossFailedRebuildAndRestart() throws Exception {
        TestContext context = contextWithTheme();
        Path records = context.runtime().dataRoot().resolve("codegen/sessions");
        Files.createDirectories(records);
        for (int number = 1; number <= 2; number++) {
            String id = "legacy-" + number;
            String time = "2026-12-06T00:00:0" + number + "Z";
            var old = new CodegenService.CodegenSession(1, id, "module", "", "paper", "module_demo",
                    "module_demo", "test", "summary", "GENERATED", List.of(), Map.of(), "",
                    new CodegenService.BuildState("READY", "", "", time, time),
                    new CodegenService.PreviewState("STOPPED", "", ""), "", "", time, time, null);
            context.mapper().writeValue(records.resolve(id + ".json").toFile(), old);
        }
        var runner = mock(CodegenProposalRunner.class);
        CodegenService first = service(context, runner, mock(CodegenPreviewService.class));
        try {
            assertThat(first.session("legacy-1").candidateNumber()).isEqualTo(1);
            assertThat(first.session("legacy-2").candidateNumber()).isEqualTo(2);
        } finally {
            first.shutdown();
        }
        Path path = records.resolve("legacy-1.json");
        var failed = (com.fasterxml.jackson.databind.node.ObjectNode) context.mapper().readTree(path.toFile());
        ((com.fasterxml.jackson.databind.node.ObjectNode) failed.path("build")).put("status", "FAILED");
        context.mapper().writeValue(path.toFile(), failed);
        CodegenService restarted = service(context, runner, mock(CodegenPreviewService.class));
        try {
            assertThat(restarted.session("legacy-1").buildStatus()).isEqualTo("FAILED");
            assertThat(restarted.session("legacy-1").candidateNumber()).isEqualTo(1);
            assertThat(restarted.session("legacy-2").candidateNumber()).isEqualTo(2);
        } finally {
            restarted.shutdown();
        }
    }

    private TestContext contextWithTheme(boolean includeTokens) throws Exception {
        Path moduleSource = tempDir.resolve("Module");
        Path themes = tempDir.resolve("themes");
        Path modules = tempDir.resolve("target/orderly-modules");
        Files.createDirectories(moduleSource);
        Files.createDirectories(themes.resolve("paper"));
        Files.createDirectories(modules);
        Files.writeString(
                themes.resolve("paper/motion.css"),
                "/* original-motion */\n@layer orderly.theme { }\n"
        );
        if (includeTokens) {
            Files.writeString(
                    themes.resolve("paper/tokens.css"),
                    "/* original-token */\n@layer orderly.theme { }\n"
            );
        }
        Files.writeString(
                themes.resolve("paper/theme.json"),
                "{\"schemaVersion\":1,\"id\":\"paper\"}"
        );
        ObjectMapper mapper = new ObjectMapper();
        WorkspaceRuntime runtime = new WorkspaceRuntime(
                tempDir.resolve(".orderly-data").toString(),
                mapper
        );
        runtime.initialize();
        return new TestContext(moduleSource, themes, modules, runtime, mapper);
    }

    private CodegenService service(
            TestContext context,
            CodegenProposalRunner runner,
            CodegenPreviewService preview
    ) {
        return new CodegenService(
                context.mapper(),
                context.runtime(),
                new ContractCatalog(context.mapper(), context.modules().toString()),
                mock(ModulePreferencesService.class),
                mock(ModuleRefreshService.class),
                mock(ThemeCatalog.class),
                mock(ExecutionJournal.class),
                runner,
                preview,
                context.moduleSource().toString(),
                context.themes().toString(),
                context.modules().toString()
        );
    }

    private CodegenService.GenerateRequest request(
            String mode,
            String motionTarget,
            String themeId
    ) {
        return new CodegenService.GenerateRequest(
                mode,
                "make motion calmer",
                "",
                motionTarget,
                themeId,
                List.of(),
                List.of(Map.of("scope", "sidebar", "state", "expanded")),
                List.of(),
                List.of()
        );
    }

    private void awaitBuild(CodegenService service, String sessionId)
            throws InterruptedException {
        awaitBuildStatus(service, sessionId, "READY");
    }

    private CodegenService.SessionView awaitBuildStatus(CodegenService service, String sessionId,
                                                       String expected)
            throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        String lastStatus = "";
        while (System.nanoTime() < deadline) {
            CodegenService.SessionView current = service.session(sessionId);
            lastStatus = current.buildStatus();
            if (expected.equals(lastStatus)) {
                return current;
            }
            if ("READY".equals(lastStatus) || "FAILED".equals(lastStatus)) {
                throw new AssertionError("unexpected codegen build result " + lastStatus
                        + ": " + current.buildMessage());
            }
            Thread.sleep(25);
        }
        throw new AssertionError(
                "codegen build did not reach " + expected + "; last status=" + lastStatus
        );
    }

    private record TestContext(
            Path moduleSource,
            Path themes,
            Path modules,
            WorkspaceRuntime runtime,
            ObjectMapper mapper
    ) {
    }
}
