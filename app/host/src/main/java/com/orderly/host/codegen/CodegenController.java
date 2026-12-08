package com.orderly.host.codegen;

import com.orderly.host.api.ApiException;
import com.fasterxml.jackson.databind.JsonNode;
import com.orderly.host.ai.AiContracts;
import com.orderly.host.ai.AiServiceClient;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.UUID;

/**
 * Loopback-only HTTP surface for the built-in module and motion generation studio.
 *
 * <p>Mutating routes require explicit action headers so cross-site forms cannot
 * trigger generation, preview processes, version application or step rollback.</p>
 */
@RestController
@RequestMapping("/api/codegen")
public class CodegenController {

    private final CodegenService service;
    private final AiServiceClient ai;

    public CodegenController(CodegenService service, AiServiceClient ai) {
        this.service = service;
        this.ai = ai;
    }

    @GetMapping("/model/settings")
    public ResponseEntity<AiContracts.SettingsView> moduleModelSettings() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ai.moduleSettings());
    }

    @PutMapping("/model/settings")
    public ResponseEntity<AiContracts.SettingsView> updateModuleModelSettings(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody AiContracts.SettingsRequest request
    ) {
        requireAction(action, "configure-codegen-model");
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ai.updateModuleSettings(request));
    }

    @DeleteMapping("/model/settings")
    public ResponseEntity<AiContracts.SettingsView> clearModuleModelSettings(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "configure-codegen-model");
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ai.clearModuleSettings());
    }

    @GetMapping("/model/models")
    public ResponseEntity<AiContracts.ModelCatalog> moduleModels() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ai.listModuleModels());
    }

    @GetMapping("/plans")
    public ResponseEntity<CodegenService.PlanHistory> plans() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.planHistory());
    }

    @PutMapping("/plans/{planId}/review")
    public CodegenService.PlanHistory reviewPlan(
            @PathVariable String planId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody JsonNode request
    ) {
        requireAction(action, "review-codegen-plan");
        return service.reviewPlan(planId, request);
    }

    @PostMapping("/plans/{planId}/revise")
    @ResponseStatus(HttpStatus.ACCEPTED)
    public CodegenService.GenerationTaskView revisePlan(
            @PathVariable String planId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestHeader(name = "X-Orderly-Task-Id", defaultValue = "") String suppliedTaskId,
            @RequestBody JsonNode request
    ) {
        requireAction(action, "generate-codegen");
        return service.revisePlan(parseTaskId(suppliedTaskId), planId, request);
    }

    @PostMapping("/plans/clear")
    public CodegenService.PlanHistory clearPlan(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody JsonNode request
    ) {
        requireAction(action, "clear-codegen-plan");
        return service.clearPlan(request);
    }

    @GetMapping("/repair-settings")
    public ResponseEntity<CodegenService.RepairSettings> repairSettings() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.repairSettings());
    }

    @PutMapping("/repair-settings")
    public CodegenService.RepairSettings saveRepairSettings(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody JsonNode settings
    ) {
        requireAction(action, "save-codegen-repair-settings");
        JsonNode perError = settings.path("perError");
        JsonNode total = settings.path("total");
        if (!settings.isObject() || settings.size() != 2 || !perError.isIntegralNumber() || !perError.canConvertToInt()
                || !total.isIntegralNumber() || !total.canConvertToInt()) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "CODEGEN_REPAIR_SETTINGS_INVALID",
                    "自动修复次数必须为整数");
        }
        return service.saveRepairSettings(new CodegenService.RepairSettings(perError.intValue(), total.intValue()));
    }

    @GetMapping("/sessions")
    public List<CodegenService.SessionSummary> sessions() {
        return service.sessions();
    }

    @GetMapping("/sessions/{sessionId}")
    public CodegenService.SessionView session(@PathVariable String sessionId) {
        return service.session(sessionId);
    }

    @PostMapping("/sessions")
    public CodegenService.SessionView generate(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody CodegenService.GenerateRequest request
    ) {
        requireAction(action, "generate-codegen");
        try {
            return service.generate(request);
        } catch (ApiException exception) {
            throw CodegenService.publicProposalFailure(exception);
        }
    }

    @PostMapping("/tasks")
    @ResponseStatus(HttpStatus.ACCEPTED)
    public CodegenService.GenerationTaskView startGeneration(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestHeader(name = "X-Orderly-Task-Id", defaultValue = "") String suppliedTaskId,
            @RequestHeader(name = "X-Orderly-Plan", defaultValue = "false") boolean planning,
            @RequestBody CodegenService.GenerateRequest request
    ) {
        requireAction(action, "generate-codegen");
        UUID taskId = parseTaskId(suppliedTaskId);
        return planning ? service.startPlan(taskId, request) : service.startGeneration(taskId, request);
    }

    @PostMapping("/tasks/{planTaskId}/build")
    @ResponseStatus(HttpStatus.ACCEPTED)
    public CodegenService.GenerationTaskView buildPlan(
            @PathVariable String planTaskId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestHeader(name = "X-Orderly-Task-Id", defaultValue = "") String suppliedTaskId
    ) {
        requireAction(action, "generate-codegen");
        return service.buildPlan(parseTaskId(suppliedTaskId), planTaskId);
    }

    private static UUID parseTaskId(String suppliedTaskId) {
        UUID taskId;
        try {
            taskId = UUID.fromString(suppliedTaskId);
            if (!taskId.toString().equalsIgnoreCase(suppliedTaskId)) {
                throw new IllegalArgumentException("invalid UUID");
            }
        } catch (IllegalArgumentException exception) {
            throw new ApiException(HttpStatus.BAD_REQUEST,
                    "CODEGEN_TASK_ID_INVALID", "生成任务需要有效的 UUID 请求标识");
        }
        return taskId;
    }

    @PostMapping("/tasks/{parentId}/answer")
    @ResponseStatus(HttpStatus.ACCEPTED)
    public CodegenService.GenerationTaskView answerQuestion(
            @PathVariable String parentId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestHeader(name = "X-Orderly-Task-Id", defaultValue = "") String suppliedTaskId,
            @RequestBody JsonNode body) {
        requireAction(action, "generate-codegen");
        return service.answerQuestion(parseTaskId(suppliedTaskId), parentId, body);
    }

    @GetMapping("/tasks/{taskId}")
    public CodegenService.GenerationTaskView generationTask(@PathVariable String taskId) {
        return service.generationTask(taskId);
    }

    @PostMapping("/tasks/{taskId}/cancel")
    public CodegenService.GenerationTaskView cancelGeneration(
            @PathVariable String taskId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "stop-codegen");
        return service.cancelGeneration(taskId);
    }

    @GetMapping("/sessions/{sessionId}/repair-location")
    public CodegenService.RepairLocation repairLocation(@PathVariable String sessionId) {
        return service.repairLocation(sessionId);
    }

    @PostMapping("/sessions/{sessionId}/repair")
    public CodegenService.SessionView retryRepair(
            @PathVariable String sessionId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "retry-codegen-repair");
        return service.retryRepair(sessionId);
    }

    @PostMapping("/sessions/{sessionId}/cancel-build")
    public java.util.Map<String, Boolean> cancelBuild(
            @PathVariable String sessionId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestHeader(name = "X-Orderly-Task-Id", defaultValue = "") String buildId) {
        requireAction(action, "stop-codegen");
        return java.util.Map.of("accepted", service.cancelBuild(sessionId, parseTaskId(buildId)));
    }

    @PostMapping("/sessions/{sessionId}/rebuild")
    public CodegenService.SessionView rebuild(
            @PathVariable String sessionId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "rebuild-codegen");
        return service.rebuild(sessionId);
    }

    @PostMapping("/sessions/{sessionId}/preview")
    public CodegenService.SessionView preview(
            @PathVariable String sessionId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "preview-codegen");
        return service.preview(sessionId);
    }

    @PostMapping("/sessions/{sessionId}/preview/inline")
    public CodegenService.SessionView openInlinePreview(
            @PathVariable String sessionId,
            @RequestHeader("X-Orderly-Preview-Owner") UUID owner,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "open-inline-codegen-preview");
        return service.openInlinePreview(sessionId, owner);
    }

    @PostMapping("/sessions/{sessionId}/preview/inline/close")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void closeInlinePreview(
            @PathVariable String sessionId,
            @RequestHeader("X-Orderly-Preview-Owner") UUID owner,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "close-inline-codegen-preview");
        service.closeInlinePreview(sessionId, owner);
    }

    @PostMapping("/modules/{moduleId}/preview/inline")
    public CodegenService.InstalledPreviewView openInstalledPreview(
            @PathVariable String moduleId,
            @RequestHeader("X-Orderly-Preview-Owner") UUID owner,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "open-inline-codegen-preview");
        return service.openInstalledPreview(moduleId, owner);
    }

    @PostMapping("/modules/{moduleId}/preview/inline/close")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void closeInstalledPreview(
            @PathVariable String moduleId,
            @RequestHeader("X-Orderly-Preview-Owner") UUID owner,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "close-inline-codegen-preview");
        service.closeInstalledPreview(moduleId, owner);
    }

    @PostMapping("/sessions/{sessionId}/apply")
    public CodegenService.SessionView apply(
            @PathVariable String sessionId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "apply-codegen-version");
        return service.apply(sessionId);
    }

    @PostMapping("/sessions/{sessionId}/steps/{stepId}/rollback")
    public CodegenService.SessionView rollbackStep(
            @PathVariable String sessionId,
            @PathVariable String stepId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        requireAction(action, "rollback-codegen-step");
        return service.rollbackStep(sessionId, stepId);
    }

    @GetMapping("/sessions/{sessionId}/steps/{stepId}/diff")
    public CodegenService.StepDiff stepDiff(
            @PathVariable String sessionId,
            @PathVariable String stepId
    ) {
        return service.stepDiff(sessionId, stepId);
    }

    @GetMapping("/versions")
    public List<CodegenService.CodegenVersion> versions() {
        return service.versions();
    }

    private void requireAction(String supplied, String expected) {
        if (!expected.equals(supplied)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "CODEGEN_ACTION_REQUIRED",
                    "生成器操作缺少有效的 X-Orderly-Action 请求头"
            );
        }
    }
}
