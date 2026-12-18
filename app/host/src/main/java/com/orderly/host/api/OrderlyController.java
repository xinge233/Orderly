package com.orderly.host.api;

import com.fasterxml.jackson.databind.JsonNode;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.ModuleUiAsset;
import com.orderly.host.contract.ModuleEntry;
import com.orderly.host.ai.AiContracts;
import com.orderly.host.ai.AiInterpretService;
import com.orderly.host.ai.AiQueryService;
import com.orderly.host.ai.AiServiceClient;
import com.orderly.host.event.ExecutionEvent;
import com.orderly.host.event.ExecutionJournal;
import com.orderly.host.execution.ExecutionRunResult;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.execution.ExecutionRecordStore;
import com.orderly.host.execution.ExecutionRecordSummary;
import com.orderly.host.execution.ExecutionService;
import com.orderly.host.execution.AiActionService;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.modulecontrol.ModuleDistributionService;
import com.orderly.host.modulecontrol.ModuleFolderService;
import com.orderly.host.modulecontrol.ModuleInterfaceState;
import com.orderly.host.modulecontrol.ModuleLifecycleService;
import com.orderly.host.modulecontrol.ModulePreferences;
import com.orderly.host.modulecontrol.ModuleRefreshResult;
import com.orderly.host.modulecontrol.ModuleRefreshService;
import com.orderly.host.modulecontrol.ModuleRemovalService;
import com.orderly.host.moduledata.ModuleDataService;
import com.orderly.host.moduledata.ModuleUploadService;
import com.orderly.host.plan.PlanService;
import com.orderly.host.plan.PlanView;
import com.orderly.host.reminder.ReminderScheduler;
import com.orderly.host.runtime.FileBrowserLocationService;
import com.orderly.host.runtime.FileBrowserShortcutsService;
import com.orderly.host.runtime.LocalVolumeService;
import com.orderly.host.runtime.ModuleRelationAnalysisService;
import com.orderly.host.runtime.ModuleSummaryService;
import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.host.runtime.TrashUsage;
import com.orderly.kernel.AuthorizedFileRoot;
import com.orderly.host.system.BuildSettingsService;
import com.orderly.host.system.HostShutdownService;
import com.orderly.host.system.SystemFeatureService;
import com.orderly.host.theme.ThemeAsset;
import com.orderly.host.theme.ThemeCatalog;
import com.orderly.host.theme.ThemeCatalogSnapshot;
import com.orderly.host.theme.ThemeDefinition;
import com.orderly.kernel.RiskLevel;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RequestPart;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.util.List;
import java.util.Map;

/**
 * 本地前端使用的受控 HTTP 接口。
 *
 * <p>控制器只做请求绑定、输入形状检查和用例服务转发；模块元数据、Action、
 * Query、参数和计划规则始终来自 {@link ContractCatalog}，不由本类维护业务定义。
 * 控制器再注入模块治理、AI 编排、执行记录、事件和主题服务；文件资源先由对应
 * 服务完成白名单和路径校验，控制器不自行解析或遍历工作区路径。HTTP 服务本身
 * 只监听本机回环地址。</p>
 */
@RestController
@RequestMapping("/api")
public class OrderlyController {

    private final ContractCatalog catalog;
    private final PlanService plans;
    private final ExecutionService execution;
    private final ExecutionJournal journal;
    private final WorkspaceRuntime runtime;
    private final ThemeCatalog themes;
    private final ModuleControlService moduleControl;
    private final HostShutdownService hostShutdown;
    private final BuildSettingsService buildSettings;
    private final ModuleLifecycleService moduleLifecycle;
    private final ModuleRefreshService moduleRefresh;
    private final ModuleDistributionService moduleDistribution;
    private final ModuleRemovalService moduleRemoval;
    private final ModuleFolderService moduleFolder;
    private final ModuleDataService moduleData;
    private final ModuleUploadService moduleUploads;
    private final ModuleSummaryService moduleSummary;
    private final ModuleRelationAnalysisService moduleRelations;
    private final LocalVolumeService localVolumes;
    private final FileBrowserLocationService fileBrowserLocation;
    private final FileBrowserShortcutsService fileBrowserShortcuts;
    private final SystemFeatureService features;
    private final AiActionService aiActions;
    private final AiServiceClient aiServiceClient;
    private final AiQueryService aiQueries;
    private final AiInterpretService aiInterpret;
    private final ExecutionRecordStore records;
    private final ReminderScheduler reminders;

    public OrderlyController(
            ContractCatalog catalog,
            PlanService plans,
            ExecutionService execution,
            ExecutionJournal journal,
            WorkspaceRuntime runtime,
            ThemeCatalog themes,
            ModuleControlService moduleControl,
            HostShutdownService hostShutdown,
            BuildSettingsService buildSettings,
            ModuleLifecycleService moduleLifecycle,
            ModuleRefreshService moduleRefresh,
            ModuleDistributionService moduleDistribution,
            ModuleRemovalService moduleRemoval,
            ModuleFolderService moduleFolder,
            ModuleDataService moduleData,
            ModuleUploadService moduleUploads,
            ModuleSummaryService moduleSummary,
            ModuleRelationAnalysisService moduleRelations,
            LocalVolumeService localVolumes,
            FileBrowserLocationService fileBrowserLocation,
            FileBrowserShortcutsService fileBrowserShortcuts,
            SystemFeatureService features,
            AiActionService aiActions,
            AiServiceClient aiServiceClient,
            AiQueryService aiQueries,
            AiInterpretService aiInterpret,
            ExecutionRecordStore records,
            ReminderScheduler reminders
    ) {
        this.catalog = catalog;
        this.plans = plans;
        this.execution = execution;
        this.journal = journal;
        this.runtime = runtime;
        this.themes = themes;
        this.moduleControl = moduleControl;
        this.hostShutdown = hostShutdown;
        this.buildSettings = buildSettings;
        this.moduleLifecycle = moduleLifecycle;
        this.moduleRefresh = moduleRefresh;
        this.moduleDistribution = moduleDistribution;
        this.moduleRemoval = moduleRemoval;
        this.moduleFolder = moduleFolder;
        this.moduleData = moduleData;
        this.moduleUploads = moduleUploads;
        this.moduleSummary = moduleSummary;
        this.moduleRelations = moduleRelations;
        this.localVolumes = localVolumes;
        this.fileBrowserLocation = fileBrowserLocation;
        this.fileBrowserShortcuts = fileBrowserShortcuts;
        this.features = features;
        this.aiActions = aiActions;
        this.aiServiceClient = aiServiceClient;
        this.aiQueries = aiQueries;
        this.aiInterpret = aiInterpret;
        this.records = records;
        this.reminders = reminders;
    }

    /** 只返回 Java 宿主自身存活状态，不探测可选 AI 服务。 */
    @GetMapping("/health/live")
    public Map<String, Object> liveness() {
        return Map.of(
                "status", "UP",
                "javaVersion", Runtime.version().feature()
        );
    }

    /** 返回应用、AI 服务和工作区的最小健康摘要。 */
    @GetMapping("/health")
    public Map<String, Object> health() {
        return Map.of(
                "status", "UP",
                "planner", "LOCAL_RULES",
                "aiConfigured", aiServiceClient.configured(),
                "aiService", aiServiceClient.health(),
                "workspace", runtime.workspaceLabel(),
                "javaVersion", Runtime.version().feature()
        );
    }

    /** 读取旧版计划与独立 AI 计划的功能开关。 */
    @GetMapping("/system/features")
    public Map<String, Object> systemFeatures() {
        return features.features();
    }

    /** 返回后台模块构建并发设置。 */
    @GetMapping("/system/build-settings")
    public Map<String, Object> buildSettings() {
        return buildSettings.snapshot();
    }

    /** 更新后台模块构建并发设置；请求必须带有明确的本地动作标记。 */
    @PutMapping("/system/build-settings")
    public Map<String, Object> updateBuildSettings(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody BuildConcurrencyRequest request
    ) {
        if (!"update-build-settings".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_BUILD_SETTINGS_REQUEST",
                    "构建设置请求缺少有效的 X-Orderly-Action 请求头"
            );
        }
        if (request == null || request.maxParallel() == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_BUILD_CONCURRENCY",
                    "maxParallel 必须是 " + BuildSettingsService.MIN_MAX_PARALLEL
                            + "-" + BuildSettingsService.MAX_MAX_PARALLEL + " 的整数"
            );
        }
        return buildSettings.setMaxParallel(request.maxParallel());
    }

    /** 桌面退出预检。204 表示检查时可退出；最终的 POST 仍须独立确认。 */
    @GetMapping("/system/shutdown/readiness")
    public ResponseEntity<Void> shutdownReadiness() {
        hostShutdown.checkReadiness();
        return ResponseEntity.noContent().cacheControl(org.springframework.http.CacheControl.noStore()).build();
    }

    /**
     * 请求安全退出本地宿主。自定义请求头使浏览器跨站表单无法直接触发该操作。
     */
    @PostMapping("/system/shutdown")
    public ResponseEntity<HostShutdownService.ShutdownAccepted> shutdownHost(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        if (!"shutdown".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_SHUTDOWN_REQUEST",
                    "退出请求缺少有效的 X-Orderly-Action 请求头"
            );
        }
        return ResponseEntity.accepted().body(hostShutdown.requestShutdown());
    }

    /** 更新受控的旧版计划审查功能开关。 */
    @PutMapping("/system/features/planning")
    public Map<String, Object> updatePlanningFeature(
            @RequestBody PlanningFeatureRequest request
    ) {
        if (request == null || request.enabled() == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "enabled 必须是布尔值"
            );
        }
        return features.setPlanningEnabled(request.enabled());
    }

    /** 更新独立 AI 计划功能开关，与旧版计划开关互不复用。 */
    @PutMapping("/system/features/ai-plan")
    public Map<String, Object> updateAiPlanFeature(
            @RequestBody PlanningFeatureRequest request
    ) {
        if (request == null || request.enabled() == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "enabled 必须是布尔值"
            );
        }
        return features.setAiPlanEnabled(request.enabled());
    }

    @PutMapping("/system/features/ai-chat")
    public Map<String, Object> updateAiChatFeature(@RequestBody PlanningFeatureRequest request) {
        if (request == null || request.enabled() == null) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_REQUEST", "enabled 必须是布尔值");
        }
        return features.setAiChatEnabled(request.enabled());
    }

    /** 返回带运行态启用标志的业务模块目录。 */
    @GetMapping("/modules")
    public List<ModuleEntry> modules() {
        return moduleControl.businessModules();
    }

    /** 返回后台模块构建状态；源码描述只用于展示，不构成可执行契约。 */
    @GetMapping("/system/module-builds")
    public ModuleLifecycleService.Snapshot moduleBuilds() {
        return moduleLifecycle.snapshot();
    }

    /** 请求后台构建脚本优先处理一个已发现的业务模块源码。 */
    @PostMapping("/system/module-builds/prioritize")
    public ModuleLifecycleService.Snapshot prioritizeModuleBuild(
            @RequestBody ModuleBuildPriorityRequest request
    ) {
        if (request == null || request.sourceName() == null || request.sourceName().isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "sourceName 不能为空"
            );
        }
        return moduleLifecycle.prioritize(request.sourceName());
    }

    /** 返回不可作为普通业务模块治理的系统模块目录。 */
    @GetMapping("/system-modules")
    public List<ModuleEntry> systemModules() {
        return moduleControl.systemModules();
    }

    /** 返回主题快照、问题列表和安全回退状态。 */
    @GetMapping("/themes")
    public ThemeCatalogSnapshot themes() {
        return themes.snapshot();
    }

    /** 读取一个已加载主题的完整清单。 */
    @GetMapping("/themes/{id}")
    public ThemeDefinition theme(@PathVariable String id) {
        try {
            return themes.require(id);
        } catch (IllegalArgumentException exception) {
            throw new ApiException(HttpStatus.NOT_FOUND, "THEME_NOT_FOUND", exception.getMessage());
        }
    }

    /** 返回主题清单登记且通过目录边界检查的静态资源。 */
    @GetMapping("/themes/{id}/assets/{*asset}")
    public ResponseEntity<byte[]> themeAsset(
            @PathVariable String id,
            @PathVariable("asset") String asset
    ) {
        ThemeAsset resource = themes.readAsset(id, asset).orElseThrow(
                () -> new ApiException(
                        HttpStatus.NOT_FOUND,
                        "THEME_ASSET_NOT_FOUND",
                        "主题资源不存在或未登记：" + id + "/" + asset
                )
        );
        return ResponseEntity.ok()
                .contentType(MediaType.parseMediaType(resource.contentType()))
                .header("Cache-Control", "no-cache")
                .header("X-Content-Type-Options", "nosniff")
                .body(resource.content());
    }

    /**
     * 执行模块自有的只读 Query；参数和启用状态由 AI/契约服务统一校验。
     */
    @GetMapping("/modules/{moduleId}/query/{queryId}")
    public Map<String, Object> queryModule(
            @PathVariable String moduleId,
            @PathVariable String queryId,
            @RequestParam Map<String, String> parameters
    ) {
        return aiQueries.executeHttpQuery(moduleId, queryId, parameters);
    }

    /** 从模块 JAR 白名单读取模块 UI 清单、脚本或样式。 */
    @GetMapping("/modules/{moduleId}/ui/{*asset}")
    public ResponseEntity<byte[]> moduleUi(
            @PathVariable String moduleId,
            @PathVariable String asset
    ) {
        String normalizedAsset = asset != null && asset.startsWith("/")
                ? asset.substring(1)
                : asset;
        ModuleUiAsset resource = catalog.readUiAsset(moduleId, normalizedAsset).orElseThrow(
                () -> new ApiException(
                        HttpStatus.NOT_FOUND,
                        "MODULE_UI_NOT_FOUND",
                        "模块 UI 资源不存在：" + moduleId + "/" + normalizedAsset
                )
        );
        return ResponseEntity.ok()
                .contentType(MediaType.parseMediaType(resource.contentType()))
                .header("Cache-Control", "no-cache")
                .header("X-Content-Type-Options", "nosniff")
                .body(resource.content());
    }

    /** 提供模块工作区中受宿主路径边界保护的只读数据资源。 */
    @GetMapping("/modules/{moduleId}/data/{*asset}")
    public ResponseEntity<Resource> moduleData(
            @PathVariable String moduleId,
            @PathVariable("asset") String asset
    ) {
        ModuleDataService.ModuleDataAsset resource = moduleData.open(moduleId, asset);
        return ResponseEntity.ok()
                .contentType(MediaType.parseMediaType(resource.contentType()))
                .contentLength(resource.size())
                .header(HttpHeaders.CACHE_CONTROL, "no-cache")
                .header("X-Content-Type-Options", "nosniff")
                .body(new FileSystemResource(resource.file()));
    }

    /**
     * 为模块自有资料生成短摘要。
     *
     * <p>该入口与 AI 对话回合完全分离；只允许宿主已登记的模块相对路径，正文在本机
     * 抽取后发送给当前内存模型配置。响应不包含路径、正文或凭据，也不写入审计历史。</p>
     */
    @PostMapping("/modules/{moduleId}/summary")
    public ModuleSummaryService.Summary summarizeModuleData(
            @PathVariable String moduleId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody ModuleSummaryRequest request
    ) {
        if (!"summarize-module-data".equals(action)
                || request == null
                || request.storagePath() == null
                || request.storagePath().isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_MODULE_SUMMARY_REQUEST",
                    "资料摘要请求必须包含 storagePath 与有效的 X-Orderly-Action 请求头"
            );
        }
        return moduleSummary.summarize(
                moduleId,
                request.storagePath(),
                request.forceRegenerate()
        );
    }

    /**
     * 为当前分类内的模块资料生成临时 AI 关系候选。
     *
     * <p>该入口要求用户明确确认，只接受模块相对资源路径。宿主逐份生成本地抽取后的
     * 受控摘要，再由模型返回候选关系；结果不写入模块集合、审计或执行记录。</p>
     */
    @PostMapping("/modules/{moduleId}/relations/analyze")
    public ModuleRelationAnalysisService.AnalysisResponse analyzeModuleRelations(
            @PathVariable String moduleId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody ModuleRelationAnalysisService.AnalysisRequest request
    ) {
        if (!"analyze-module-relations".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_RELATION_ANALYSIS_REQUEST",
                    "资料关系分析请求缺少有效的 X-Orderly-Action 请求头"
            );
        }
        return moduleRelations.analyze(moduleId, request);
    }

    /** 列出宿主内部的显式文件根授权，不返回绝对路径。 */
    @GetMapping("/file-roots")
    public Map<String, Object> fileRoots() {
        List<AuthorizedFileRoot> roots = runtime.listFileRoots();
        return Map.of("roots", roots, "count", roots.size());
    }

    /** 列出可只读打开的本地固定磁盘与已连接可移动磁盘，不返回挂载路径。 */
    @GetMapping("/file-volumes")
    public Map<String, Object> fileVolumes() {
        List<LocalVolumeService.LocalVolume> volumes = localVolumes.list();
        return Map.of("volumes", volumes, "count", volumes.size());
    }

    /** 由本机用户主动操作后，为当前宿主进程登记本地磁盘只读访问。 */
    @PostMapping("/file-volumes/{volumeId}/open")
    public Map<String, Object> openFileVolume(
            @PathVariable String volumeId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody FileVolumeAuthorizationRequest request
    ) {
        if (!"open-file-volume".equals(action) || request == null || !request.confirmed()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_VOLUME_REQUEST",
                    "打开本地磁盘必须由本机用户主动操作并声明 X-Orderly-Action: open-file-volume"
            );
        }
        AuthorizedFileRoot root = localVolumes.authorizeSessionReadOnly(volumeId);
        journal.append(
                "FILE_ROOT",
                "SYSTEM",
                null,
                "open-file-volume",
                null,
                null,
                "COMPLETED",
                "已开启本次运行的本地磁盘只读访问：" + root.label()
        );
        return Map.of("root", root, "persistent", localVolumes.persistent(root.id()));
    }

    /** 把当前会话中的磁盘只读访问提升为长期授权。 */
    @PostMapping("/file-roots/{rootId}/persist")
    public Map<String, Object> persistFileRoot(
            @PathVariable("rootId") String rootId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody FileVolumeAuthorizationRequest request
    ) {
        if (!"persist-file-root".equals(action) || request == null || !request.confirmed()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_ROOT_PERSIST_REQUEST",
                    "记住文件根授权必须由本机用户主动操作并声明 X-Orderly-Action: persist-file-root"
            );
        }
        AuthorizedFileRoot root = localVolumes.persistReadOnly(rootId);
        journal.append(
                "FILE_ROOT",
                "SYSTEM",
                null,
                "persist-file-root",
                null,
                null,
                "COMPLETED",
                "已记住本地磁盘只读访问：" + root.label()
        );
        return Map.of("root", root, "persistent", true);
    }

    /** 兼容既有调用：直接长期保存一个本地磁盘的只读文件根授权。 */
    @PostMapping("/file-volumes/{volumeId}/authorize")
    public Map<String, Object> authorizeFileVolume(
            @PathVariable String volumeId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody FileVolumeAuthorizationRequest request
    ) {
        if (!"authorize-file-volume".equals(action) || request == null || !request.confirmed()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_VOLUME_REQUEST",
                    "授权本地磁盘必须由本机用户确认并声明 X-Orderly-Action: authorize-file-volume"
            );
        }
        AuthorizedFileRoot root = localVolumes.authorizeReadOnly(volumeId);
        journal.append(
                "FILE_ROOT",
                "SYSTEM",
                null,
                "authorize-file-volume",
                null,
                null,
                "COMPLETED",
                "已授权本地磁盘只读访问：" + root.label()
        );
        return Map.of("root", root, "persistent", true);
    }

    @PostMapping("/file-browser-scans/{scanId}/cancel")
    public Map<String, Boolean> cancelFileBrowserScan(@PathVariable java.util.UUID scanId) {
        return Map.of("cancelled", runtime.cancelFileScan(scanId));
    }

    /** 读取上次打开的卷标识和根内相对路径；不保存或返回磁盘绝对路径。 */
    @GetMapping("/file-browser-location")
    public FileBrowserLocationService.FileBrowserLocation fileBrowserLocation() {
        return fileBrowserLocation.current();
    }

    /** 持久保存用户最后浏览的卷和文件夹位置。 */
    @PutMapping("/file-browser-location")
    public FileBrowserLocationService.FileBrowserLocation saveFileBrowserLocation(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody FileBrowserLocationRequest request
    ) {
        if (!"save-file-browser-location".equals(action) || request == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_BROWSER_LOCATION",
                    "保存文件浏览器位置必须声明有效动作"
            );
        }
        return fileBrowserLocation.save(new FileBrowserLocationService.FileBrowserLocation(
                request.volumeId(),
                request.path()
        ));
    }

    @GetMapping("/file-browser-shortcuts")
    public FileBrowserShortcutsService.Shortcuts fileBrowserShortcuts() {
        return fileBrowserShortcuts.current();
    }

    @PutMapping("/file-browser-shortcuts")
    public FileBrowserShortcutsService.Shortcuts saveFileBrowserShortcuts(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody(required = false) JsonNode request
    ) {
        if (!"save-file-browser-shortcuts".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_BROWSER_SHORTCUTS",
                    "保存文件浏览器快捷项必须声明有效动作"
            );
        }
        return fileBrowserShortcuts.save(request);
    }

    /** 清空上次浏览位置，用户撤销磁盘授权时同步调用。 */
    @DeleteMapping("/file-browser-location")
    public Map<String, Object> clearFileBrowserLocation(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        if (!"clear-file-browser-location".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_BROWSER_LOCATION",
                    "清空文件浏览器位置必须声明有效动作"
            );
        }
        fileBrowserLocation.clear();
        return Map.of("cleared", true);
    }

    /**
     * 由本机用户显式授权一个本地文件根。
     *
     * <p>请求必须带固定操作头和确认标志。绝对路径只在宿主内部保存，响应及审计事件
     * 只返回根 ID、名称和能力，不记录路径。</p>
     */
    @PostMapping("/file-roots")
    public Map<String, Object> authorizeFileRoot(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody FileRootRequest request
    ) {
        if (!"authorize-file-root".equals(action) || request == null || !request.confirmed()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_ROOT_REQUEST",
                    "授权文件根必须由本机用户确认并声明 X-Orderly-Action: authorize-file-root"
            );
        }
        AuthorizedFileRoot root = runtime.authorizeFileRoot(
                request.path(),
                request.label(),
                request.allowWrite(),
                request.allowDelete()
        );
        journal.append(
                "FILE_ROOT",
                "SYSTEM",
                null,
                "authorize-file-root",
                null,
                null,
                "COMPLETED",
                "已授权本地文件根：" + root.label()
        );
        return Map.of("root", root);
    }

    /**
     * 由本机用户撤销一个文件根授权。
     *
     * <p>撤销只停止后续宿主访问，不移动或删除目录中的文件；尚未使用的读取令牌
     * 会同步失效。响应和审计事件不包含绝对路径。</p>
     */
    @PostMapping("/file-roots/{rootId}/revoke")
    public Map<String, Object> revokeFileRoot(
            @PathVariable("rootId") String rootId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action
    ) {
        if (!"revoke-file-root".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_ROOT_REVOKE_REQUEST",
                    "撤销文件根必须由本机用户确认并声明 X-Orderly-Action: revoke-file-root"
            );
        }
        String revokedVolumeId = runtime.volumeIdentityForRoot(rootId)
                .map(localVolumes::volumeIdForIdentity)
                .orElse("");
        AuthorizedFileRoot root = runtime.revokeFileRoot(rootId);
        if (!revokedVolumeId.isBlank()
                && revokedVolumeId.equals(fileBrowserLocation.current().volumeId())) {
            fileBrowserLocation.clear();
        }
        journal.append(
                "FILE_ROOT",
                "SYSTEM",
                null,
                "revoke-file-root",
                null,
                null,
                "COMPLETED",
                "已撤销本地文件根授权：" + root.label()
        );
        return Map.of("root", root);
    }

    /**
     * 为本机用户当前选择的文件签发短时读取令牌。
     *
     * <p>请求路径只用于宿主即时解析，响应和审计事件只保留随机令牌、用途和过期时间。</p>
     */
    @PostMapping("/file-read-grants")
    public Map<String, Object> issueFileReadGrant(
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody FileReadGrantRequest request
    ) {
        if (!"grant-file-read".equals(action) || request == null || !request.confirmed()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_FILE_READ_GRANT_REQUEST",
                    "签发文件读取授权必须由本机用户确认并声明 X-Orderly-Action: grant-file-read"
            );
        }
        Map<String, Object> grant = runtime.issueReadGrant(
                request.rootId(),
                request.path(),
                request.purpose()
        );
        journal.append(
                "FILE_READ",
                "SYSTEM",
                null,
                "grant-file-read",
                null,
                null,
                "COMPLETED",
                "已签发短时文件读取授权"
        );
        return grant;
    }

    /**
     * 先暂存上传文件，再通过统一 Action 执行核心运行模块上传动作。
     *
     * <p>动作成功或抛出运行时业务异常时会清理暂存数据；实际写入、确认、快照、
     * 审计和回滚仍由宿主执行核心负责。</p>
     */
    @PostMapping(
            value = "/modules/{moduleId}/actions/{actionId}/upload",
            consumes = MediaType.MULTIPART_FORM_DATA_VALUE
    )
    public ExecutionRecord executeModuleActionWithUpload(
            @PathVariable String moduleId,
            @PathVariable String actionId,
            @RequestPart("request") ModuleActionRequest request,
            @RequestPart("file") MultipartFile file,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String localAction
    ) throws IOException {
        Object rawUploadPath = request.arguments().get("uploadPath");
        String uploadPath = rawUploadPath == null ? "" : rawUploadPath.toString();
        if (uploadPath.isBlank() || file == null || file.isEmpty()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_MODULE_UPLOAD",
                    "上传动作必须包含 uploadPath 与非空文件"
            );
        }
        String contentType = file.getContentType();
        if (contentType == null || contentType.isBlank()) {
            Object declaredType = request.arguments().get("contentType");
            contentType = declaredType == null ? "" : declaredType.toString();
        }
        moduleData.stage(
                moduleId,
                uploadPath,
                contentType,
                file.getBytes()
        );
        try {
            ExecutionRecord record = executeLocalModuleAction(moduleId, actionId, request, localAction);
            moduleData.cleanup(moduleId, uploadPath, record.executionId(), "upload-cleanup");
            return record;
        } catch (RuntimeException exception) {
            moduleData.cleanup(moduleId, uploadPath, "module-upload-failed", "upload-cleanup");
            throw exception;
        }
    }

    /** 暂存拖拽文件但不执行模块 Action；客户端可在上传阶段随时取消。 */
    @PostMapping(
            value = "/modules/{moduleId}/uploads",
            consumes = MediaType.MULTIPART_FORM_DATA_VALUE
    )
    public ModuleUploadService.StagedUpload stageModuleUpload(
            @PathVariable String moduleId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestPart("request") ModuleUploadRequest request,
            @RequestPart("file") MultipartFile file
    ) throws IOException {
        if (!"stage-module-upload".equals(action)
                || request == null
                || !request.confirmed()
                || file == null
                || file.isEmpty()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_MODULE_UPLOAD_STAGE",
                    "暂存上传必须由本机用户发起并包含非空文件"
            );
        }
        String contentType = file.getContentType();
        if (contentType == null || contentType.isBlank()) {
            contentType = request.contentType();
        }
        ModuleUploadService.StagedUpload staged = moduleUploads.stage(
                moduleId,
                request.uploadPath(),
                contentType,
                file.getBytes()
        );
        journal.append(
                "MODULE_UPLOAD",
                "MODULE_CONTROL",
                null,
                null,
                moduleId,
                "stage-module-upload",
                "STAGED",
                "模块文件已暂存，等待受控导入"
        );
        return staged;
    }

    /** 取消上传时清理暂存文件；路径不存在时保持幂等。 */
    @PostMapping("/modules/{moduleId}/uploads/cleanup")
    public Map<String, Object> cleanupModuleUpload(
            @PathVariable String moduleId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody ModuleUploadCleanupRequest request
    ) {
        if (!"cleanup-module-upload".equals(action)
                || request == null
                || request.uploadPath() == null
                || request.uploadPath().isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_MODULE_UPLOAD_CLEANUP",
                    "清理暂存上传必须声明 X-Orderly-Action: cleanup-module-upload"
            );
        }
        moduleUploads.cleanup(
                moduleId,
                request.uploadPath(),
                "module-upload-cancelled",
                "cleanup"
        );
        journal.append(
                "MODULE_UPLOAD",
                "MODULE_CONTROL",
                null,
                null,
                moduleId,
                "cleanup-module-upload",
                "CANCELLED",
                "模块暂存上传已请求取消"
        );
        return Map.of("status", "CLEANED", "uploadPath", request.uploadPath());
    }

    /** 通过统一 Action 执行核心运行模块自有动作，来源标记为模块控制。 */
    @PostMapping("/modules/{moduleId}/actions/{actionId}")
    public ExecutionRecord executeModuleAction(
            @PathVariable String moduleId,
            @PathVariable String actionId,
            @RequestBody ModuleActionRequest request,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String localAction
    ) {
        if (request == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "模块动作请求体不能为空"
            );
        }
        String uploadPath = request.arguments().get("uploadPath") instanceof String value
                ? value
                : "";
        ExecutionRecord record;
        try {
            record = executeLocalModuleAction(moduleId, actionId, request, localAction);
        } catch (RuntimeException exception) {
            if (!uploadPath.isBlank()) {
                try {
                    moduleUploads.cleanup(
                            moduleId,
                            uploadPath,
                            "module-upload-action-failed",
                            "cleanup"
                    );
                } catch (RuntimeException cleanupFailure) {
                    exception.addSuppressed(cleanupFailure);
                }
            }
            throw exception;
        }
        if (!uploadPath.isBlank()) {
            moduleUploads.complete(moduleId, uploadPath);
        }
        return record;
    }

    private ExecutionRecord executeLocalModuleAction(
            String moduleId, String actionId, ModuleActionRequest request, String localAction
    ) {
        if ("confirm-file-browser-action".equals(localAction)) {
            boolean allowed = switch (actionId) {
                case "fs.copy", "fs.move", "fs.upload", "fs.restore" -> true;
                case "fs.write" -> Boolean.TRUE.equals(request.arguments().get("overwrite"));
                default -> false;
            };
            if (!request.confirmed() || !allowed) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_ACTIONS", "文件变更需要本机用户确认");
            }
            return aiActions.executeFileBrowserAction(moduleId, actionId, request.arguments());
        }
        return aiActions.executeModuleControl(moduleId, actionId, request.arguments(), request.confirmed());
    }

    /** 通过旧版计划入口创建本地规则计划。 */
    @PostMapping("/plans")
    public PlanView createPlan(@RequestBody GoalRequest request) {
        return plans.create(request.goal());
    }

    /** 确认旧版计划；写入/删除确认词策略由执行服务统一校验。 */
    @PostMapping("/plans/{planId}/confirm")
    public ExecutionRunResult confirm(
            @PathVariable String planId,
            @RequestBody ConfirmRequest request
    ) {
        return execution.confirm(planId, request.confirmed(), request.confirmation());
    }

    /** 回滚一个旧版计划执行记录。 */
    @PostMapping("/plans/{planId}/rollback")
    public ExecutionRunResult rollback(@PathVariable String planId) {
        return execution.rollback(planId);
    }

    /** 通过受确认标记约束的统一 Action 核心执行总体 AI 动作数组。 */
    @PostMapping("/ai/actions/execute")
    public ExecutionRecord executeAiActions(
            @RequestBody AiActionsRequest request,
            @RequestHeader(name = "X-Orderly-Memory-Turn", required = false) String memoryTurn
    ) {
        if (request == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "请求体不能为空"
            );
        }
        ExecutionRecord record = aiActions.execute(request.confirmed(), request.actions());
        if (request.confirmed()) aiInterpret.recordMemoryUse(memoryTurn, request.actions(), record);
        return record;
    }

    /** 读取 Python 进程中的 AI 设置视图；响应不包含 API Key。 */
    @GetMapping("/ai/settings")
    public AiContracts.SettingsView aiSettings() {
        return aiServiceClient.settings();
    }

    /**
     * 把 AI 设置转发给 Python 进程；API Key 仅作为写入字段短暂经过本机 IPC。
     */
    @PutMapping("/ai/settings")
    public AiContracts.SettingsView updateAiSettings(
            @RequestBody AiContracts.SettingsRequest request
    ) {
        return aiServiceClient.updateSettings(request);
    }

    /** 返回当前模型目录的安全投影。 */
    @GetMapping("/ai/models")
    public ResponseEntity<AiContracts.ModelCatalog> aiModels() {
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "no-store").body(aiServiceClient.listModels());
    }

    /** 清除 Python 进程内的模型配置，不在 Java 侧保留凭据。 */
    @DeleteMapping("/ai/settings")
    public AiContracts.SettingsView clearAiSettings() {
        return aiServiceClient.clearSettings();
    }

    /** 触发 Python 服务使用内存配置执行连通性测试。 */
    @PostMapping("/ai/settings/test")
    public AiContracts.ConnectionTest testAiSettings() {
        return aiServiceClient.testSettings();
    }

    /** 处理一个自然语言回合；最终动作仍由宿主校验和担保。 */
    @PostMapping("/ai/turns")
    public AiContracts.TurnResponse aiTurn(@RequestBody AiContracts.TurnRequest request) {
        moduleLifecycle.requireReadyForAi();
        return aiInterpret.interpret(request);
    }

    /** 确认 Java 宿主持有的独立 AI 计划。 */
    @PostMapping("/ai/plans/{planId}/confirm")
    public ExecutionRecord confirmAiPlan(@PathVariable String planId) {
        return aiInterpret.confirmPlan(planId);
    }

    /** 返回项目回收站的本机只读占用。 */
    @GetMapping("/system/recycle-bin/usage")
    public TrashUsage recycleBinUsage() {
        TrashUsage usage = runtime.trashUsage();
        Map<String, TrashUsage.Volume> volumes = new java.util.LinkedHashMap<>();
        for (LocalVolumeService.LocalVolume disk : localVolumes.list()) {
            volumes.put(disk.driveLetter(), new TrashUsage.Volume(disk.driveLetter(), disk.displayName(),
                    TrashUsage.defaultThreshold(disk.totalSpace()), 0, true));
        }
        for (TrashUsage.Volume volume : usage.volumes()) {
            TrashUsage.Volume disk = volumes.get(volume.id());
            volumes.put(volume.id(), disk == null ? volume : new TrashUsage.Volume(volume.id(),
                    disk.label(), disk.thresholdBytes(), volume.measuredBytes(), volume.complete()));
        }
        return new TrashUsage(List.copyOf(volumes.values()), usage.entries());
    }

    /** 列出持久化执行记录摘要。 */
    @GetMapping("/executions")
    public List<ExecutionRecordSummary> executions() {
        return records.list();
    }

    /** 读取一条完整执行记录。 */
    @GetMapping("/executions/{executionId}")
    public ExecutionRecord execution(@PathVariable String executionId) {
        return records.require(executionId);
    }

    /** 按持久化快照回滚一条可回滚执行记录。 */
    @PostMapping("/executions/{executionId}/rollback")
    public ExecutionRecord rollbackExecution(
            @PathVariable String executionId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String localAction
    ) {
        ExecutionRecord target = records.require(executionId);
        if (AiActionService.FILE_BROWSER_ORIGIN.equals(target.origin()) && !"confirm-file-browser-rollback".equals(localAction)) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "FILE_BROWSER_ROLLBACK_REQUIRES_CONFIRMATION",
                    "文件管理器操作的撤销需要本机用户确认");
        }
        ExecutionRecord record = execution.rollbackExecution(executionId);
        aiInterpret.undoMemoryUse(record);
        return record;
    }

    /** 仅在旧版计划功能启用时列出运行记录。 */
    @GetMapping("/runs")
    public List<PlanView> runs() {
        features.requirePlanningEnabled();
        return plans.list();
    }

    /** 返回事件时间线的当前快照。 */
    @GetMapping("/events")
    public List<ExecutionEvent> events() {
        return journal.snapshot();
    }

    /** 订阅持续事件流，供前端显示执行和治理状态变化。 */
    @GetMapping(path = "/events/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter stream() {
        return journal.subscribe();
    }

    /** 返回指定序号之后的提醒到点通知；桌面壳按窗口状态决定是否展示。 */
    @GetMapping("/system/reminders/notifications")
    public ReminderScheduler.NotificationBatch reminderNotifications(
            @RequestParam(name = "after", defaultValue = "0") long after
    ) {
        if (after < 0) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REMINDER_SEQUENCE",
                    "提醒序号不能为负数"
            );
        }
        return reminders.notificationsAfter(after);
    }

    /** 返回关闭前可注册到 Windows 的计划提醒快照。 */
    @GetMapping("/system/reminders/pending")
    public ReminderScheduler.PendingBatch pendingReminders() {
        return reminders.pendingForShutdown();
    }

    /** 桌面壳确认已经展示、抑制或处理提醒失败。 */
    @PostMapping("/system/reminders/ack")
    public Map<String, Object> acknowledgeReminder(@RequestBody ReminderAckRequest request) {
        if (request == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REMINDER_ACK",
                    "提醒确认请求不能为空"
            );
        }
        try {
            boolean acknowledged = reminders.acknowledge(request.seq(), request.status());
            return Map.of("acknowledged", acknowledged);
        } catch (IllegalArgumentException exception) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REMINDER_ACK",
                    exception.getMessage()
            );
        }
    }

    /** 启用或停用业务模块；系统模块和运行中占用由治理服务拒绝。 */
    @PatchMapping("/modules/{moduleId}/activation")
    public ModuleEntry activation(
            @PathVariable String moduleId,
            @RequestBody ActivationRequest request
    ) {
        if (request == null || request.enabled() == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "activation.enabled 必须是布尔值"
            );
        }
        return moduleControl.setActivation(moduleId, request.enabled());
    }

    /** 读取模块启用态、两套排序和接口动态开关等治理状态。 */
    @GetMapping("/system/module-preferences")
    public ModulePreferences modulePreferences() {
        return moduleControl.preferences();
    }

    /** 读取业务 Action/Query 的动态 AI 可调用状态。 */
    @GetMapping("/system/module-interfaces")
    public ModuleInterfaceState moduleInterfaces() {
        return moduleControl.interfaceState();
    }

    /** 读取业务模块当前允许 AI 调用的最高 Action 风险。 */
    @GetMapping("/modules/{moduleId}/ai-risk-level")
    public ActionAiRiskLevelView moduleAiRiskLevel(@PathVariable String moduleId) {
        return new ActionAiRiskLevelView(
                moduleId,
                moduleControl.actionAiRiskLevel(moduleId)
        );
    }

    /**
     * 由本机用户确认并更新业务模块的 Action AI 风险上限。
     *
     * <p>该值只限制 AI 可请求的最高 Action 风险，不替代文件根能力、确认、快照、
     * 审计、回收站与回滚规则。</p>
     */
    @PatchMapping("/modules/{moduleId}/ai-risk-level")
    public ActionAiRiskLevelView updateModuleAiRiskLevel(
            @PathVariable String moduleId,
            @RequestHeader(name = "X-Orderly-Action", defaultValue = "") String action,
            @RequestBody ActionAiRiskLevelRequest request
    ) {
        if (!"set-action-ai-risk-level".equals(action)
                || request == null
                || !request.confirmed()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_AI_RISK_LEVEL_REQUEST",
                    "更新 AI 风险上限必须由本机用户确认并声明 "
                            + "X-Orderly-Action: set-action-ai-risk-level"
            );
        }
        RiskLevel riskLevel = riskLevel(request.actionAiRiskLevel());
        moduleControl.setActionAiRiskLevel(moduleId, riskLevel);
        return new ActionAiRiskLevelView(moduleId, riskLevel);
    }

    /**
     * 更新治理层的 AI 可调用开关；系统模块和未声明接口不可修改。
     */
    @PatchMapping("/modules/{moduleId}/interfaces/{kind}/{interfaceId}/ai-callable")
    public ModuleInterfaceState updateInterfaceAiCallable(
            @PathVariable String moduleId,
            @PathVariable String kind,
            @PathVariable String interfaceId,
            @RequestBody InterfaceAiCallableRequest request
    ) {
        if (request == null || request.aiCallable() == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "aiCallable 必须是布尔值"
            );
        }
        return moduleControl.setInterfaceAiCallable(
                moduleId,
                kind,
                interfaceId,
                request.aiCallable()
        );
    }

    /** 持久化独立于总览卡片顺序的侧边栏模块顺序。 */
    @PutMapping("/system/module-preferences/sidebar-order")
    public ModulePreferences updateSidebarOrder(@RequestBody ModuleOrderRequest request) {
        return moduleControl.updateSidebarOrder(requireModuleIds(request));
    }

    /** 持久化模块管理界面的顺序。 */
    @PutMapping("/system/module-preferences/management-order")
    public ModulePreferences updateManagementOrder(@RequestBody ModuleOrderRequest request) {
        return moduleControl.updateManagementOrder(requireModuleIds(request));
    }

    /** 按模块 UI 清单校验并合并声明过的设置字段。 */
    @PutMapping("/modules/{moduleId}/settings")
    public Map<String, Object> updateModuleSettings(
            @PathVariable String moduleId,
            @RequestBody com.fasterxml.jackson.databind.JsonNode settings
    ) {
        return moduleControl.updateSettings(moduleId, settings);
    }

    /** 将模块设置恢复为 UI 清单声明的默认值。 */
    @PostMapping("/modules/{moduleId}/settings/reset")
    public Map<String, Object> resetModuleSettings(@PathVariable String moduleId) {
        return moduleControl.resetSettings(moduleId);
    }

    /** 显式追加已构建的新业务模块；不替换或卸载当前已加载模块。 */
    @PostMapping("/system/modules/refresh")
    public ModuleRefreshResult refreshModules() {
        return moduleRefresh.refresh();
    }

    /** 返回固定 GitHub 分发分支中经过宿主校验的业务模块目录。 */
    @GetMapping("/system/module-catalog")
    public ModuleDistributionService.CatalogView moduleCatalog() {
        return moduleDistribution.catalog();
    }

    /** 创建模块下载与后台构建任务；请求必须声明本机安装动作。 */
    @PostMapping("/system/module-catalog/install")
    public ResponseEntity<ModuleDistributionService.InstallAccepted> installModule(
            @RequestHeader(value = "X-Orderly-Action", required = false) String action,
            @RequestBody ModuleInstallRequest request
    ) {
        if (!"install-module".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_ACTION_HEADER",
                    "安装模块必须声明 X-Orderly-Action: install-module"
            );
        }
        if (request == null || request.moduleId() == null || request.moduleId().isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "moduleId 不能为空"
            );
        }
        return ResponseEntity.accepted().body(moduleDistribution.install(request.moduleId()));
    }

    /** 读取模块下载、校验、构建和追加加载的当前状态。 */
    @GetMapping("/system/module-catalog/install/{jobId}")
    public ModuleDistributionService.InstallStatus moduleInstallStatus(@PathVariable String jobId) {
        return moduleDistribution.status(jobId);
    }

    /** 返回业务模组的待移除状态。 */
    @GetMapping("/system/module-removals")
    public ModuleRemovalService.Snapshot moduleRemovals() {
        return moduleRemoval.snapshot();
    }

    /** 标记业务模组删除；运行中的模块在下一次启动完成 JAR 清理。 */
    @PostMapping("/system/module-removals")
    public ModuleRemovalService.Change removeModule(
            @RequestHeader(value = "X-Orderly-Action", required = false) String action,
            @RequestBody(required = false) ModuleRemovalService.Request request
    ) {
        if (!"remove-module".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "MODULE_REMOVAL_ACTION_REQUIRED",
                    "删除模块必须声明 X-Orderly-Action: remove-module"
            );
        }
        if (request == null || request.moduleId() == null || request.moduleId().isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "MODULE_ID_REQUIRED",
                    "moduleId 不能为空"
            );
        }
        return moduleRemoval.remove(request.moduleId());
    }

    /** 重启前撤销待移除标记。 */
    @PostMapping("/system/module-removals/undo")
    public ModuleRemovalService.Change undoModuleRemoval(
            @RequestHeader(value = "X-Orderly-Action", required = false) String action,
            @RequestBody(required = false) ModuleRemovalService.Request request
    ) {
        if (!"undo-module-removal".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "MODULE_REMOVAL_ACTION_REQUIRED",
                    "撤销删除必须声明 X-Orderly-Action: undo-module-removal"
            );
        }
        if (request == null || request.moduleId() == null || request.moduleId().isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "MODULE_ID_REQUIRED",
                    "moduleId 不能为空"
            );
        }
        return moduleRemoval.undo(request.moduleId());
    }

    /**
     * 打开配置的模块源码目录。
     *
     * <p>请求必须携带固定动作头和本机用户意图；服务不接受客户端路径，且只在
     * Windows 上执行。</p>
     */
    @PostMapping("/system/module-folder/open")
    public Map<String, Boolean> openModuleFolder(
            @RequestHeader(value = "X-Orderly-Action", required = false) String action
    ) {
        if (!"open-module-folder".equals(action)) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_ACTION_HEADER",
                    "打开模块目录必须声明 X-Orderly-Action: open-module-folder"
            );
        }
        return moduleFolder.open();
    }

    /** 桌面提醒确认请求。 */
    public record ReminderAckRequest(long seq, String status) {
    }

    /** 旧版计划创建的入站目标。 */
    public record GoalRequest(String goal) {
    }

    /** 计划确认参数。 */
    public record ConfirmRequest(boolean confirmed, String confirmation) {
        public ConfirmRequest {
            confirmation = confirmation == null ? "" : confirmation;
        }
    }

    /** 业务模块启停请求。 */
    public record ActivationRequest(Boolean enabled) {
    }

    /** 单个 Action/Query 的动态 AI 可调用开关请求。 */
    public record InterfaceAiCallableRequest(Boolean aiCallable) {
    }

    /** 模块级 AI 风险上限更新请求。 */
    public record ActionAiRiskLevelRequest(boolean confirmed, String actionAiRiskLevel) {
    }

    /** 模块级 AI 风险上限响应，只包含模块 ID 和等级。 */
    public record ActionAiRiskLevelView(String moduleId, RiskLevel actionAiRiskLevel) {
    }

    /** 侧边栏或管理视图的模块 ID 顺序请求。 */
    public record ModuleOrderRequest(List<String> moduleIds) {
    }

    /** 系统功能开关请求。 */
    public record PlanningFeatureRequest(Boolean enabled) {
    }

    /** 后台模块构建并发设置请求。 */
    public record BuildConcurrencyRequest(Integer maxParallel) {
    }

    /** 后台模块构建优先请求。 */
    public record ModuleBuildPriorityRequest(String sourceName) {
    }

    /** 固定分发目录中的模块安装请求；包地址不接受客户端输入。 */
    public record ModuleInstallRequest(String moduleId) {
    }

    /** 模块控制动作请求，包含用户确认标志和动作参数。 */
    public record ModuleActionRequest(boolean confirmed, Map<String, Object> arguments) {
        public ModuleActionRequest {
            arguments = arguments == null ? Map.of() : Map.copyOf(arguments);
        }
    }

    /** 两阶段上传暂存请求；文件本体通过 multipart file 分区传入。 */
    public record ModuleUploadRequest(
            String uploadPath,
            String contentType,
            boolean confirmed
    ) {
    }

    /** 取消上传时清理单个模块暂存路径。 */
    public record ModuleUploadCleanupRequest(String uploadPath) {
    }

    /** 模块资料摘要请求只携带相对路径和是否绕过已有结果的明确意图。 */
    public record ModuleSummaryRequest(String storagePath, boolean forceRegenerate) {
    }

    public record FileRootRequest(
            boolean confirmed,
            String path,
            String label,
            boolean allowWrite,
            boolean allowDelete
    ) {
    }

    public record FileVolumeAuthorizationRequest(boolean confirmed) {
    }

    public record FileBrowserLocationRequest(String volumeId, String path) {
    }

    public record FileReadGrantRequest(
            boolean confirmed,
            String rootId,
            String path,
            String purpose
    ) {
    }

    /** 总体 AI Action 数组直执请求。 */
    public record AiActionsRequest(boolean confirmed, List<AiActionService.ActionCall> actions) {
    }

    /** 将请求文本严格转换为框架统一风险等级。 */
    private RiskLevel riskLevel(String value) {
        String normalized = String.valueOf(value == null ? "" : value)
                .trim()
                .toUpperCase(java.util.Locale.ROOT);
        try {
            return RiskLevel.valueOf(normalized);
        } catch (IllegalArgumentException exception) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_AI_RISK_LEVEL",
                    "AI 风险上限必须是 READ_ONLY、WRITE 或 DELETE"
            );
        }
    }

    /** 校验排序请求确实提供 moduleIds 数组，具体 ID 由治理服务继续检查。 */
    private List<String> requireModuleIds(ModuleOrderRequest request) {
        if (request == null || request.moduleIds() == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_REQUEST",
                    "moduleIds 必须是字符串数组"
            );
        }
        return request.moduleIds();
    }

}
