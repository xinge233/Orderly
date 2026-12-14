package com.orderly.host.runtime;

import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.runtime.LocalRuleService.RuleConflict;
import org.springframework.stereotype.Component;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.*;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/** 不读取文件内容。只认已授权的单层目录及文件对象标识，既有文件编辑/改名不算新到达。 */
@Component
final class FileArrivalProgram implements LocalRuleProgram {
    private record Observed(String key, String version, String name) {}
    private record Directory(Path path, String key) {}

    @Override public String kind() { return "FILE_ARRIVAL"; }

    private Directory directory(Binding binding) {
        String root = binding.argument("rootId");
        String relative = binding.argument("directory");
        var runtime = binding.runtime();
        String generation = runtime.grantGeneration(root);
        var grant = runtime.originalGrant(root, relative, false);
        Path directory = runtime.resolveAuthorizedPath(root, relative);
        try {
            OriginalReview.requirePlainPath(grant.rootPath(), directory);
            var attr = attributes(directory);
            if (!attr.isDirectory()) throw new RuleConflict("请指定有效的授权子目录");
            return new Directory(directory, digest(generation + ":" + OriginalReview.objectKey(directory, attr)
                    + ":" + attr.creationTime()));
        } catch (IOException unreadable) {
            throw new RuleConflict("目录已移动或无法核验，请重新选择");
        }
    }

    @Override public void validate(Binding binding) { directory(binding); }

    @Override public Map<String, Object> enable(Binding binding, Map<String, Object> last) {
        var directory = directory(binding);
        return state(directory.key(), scan(binding, directory).stream().map(Observed::key).toList());
    }

    @Override public Poll inspect(Binding binding, Map<String, Object> previous) {
        Directory directory = directory(binding);
        if (!directory.key().equals(previous.get("directoryKey"))) throw new RuleConflict("监听授权或目录已变化，未派生待办");
        var files = scan(binding, directory);
        if (!(previous.get("known") instanceof List<?> list)) throw new RuleConflict("缺少目录基线");
        Set<String> known = new TreeSet<>();
        for (Object key : list) known.add(key.toString());
        var chosen = files.stream().filter(item -> !known.contains(item.key())).findFirst();
        if (chosen.isEmpty()) return Poll.idle(previous);
        if (known.size() >= 4096) throw new RuleConflict("本次会话已记录 4096 个对象，请重新核对范围");
        var file = chosen.get();
        String source = binding.argument("directory") + "/" + file.name();
        var step = binding.step("todo", Map.of("title", file.name(), "annotation", "来自联动目录：" + source));
        known.add(file.key());
        return new Poll(previous, file.version(), "新文件：" + source + "。仅新增一个同名待办「" + file.name()
                + "」，不读取正文、不改动来源；同名待办不会被覆盖。",
                List.of(step), state(directory.key(), known));
    }

    @Override public ExecutionRecord confirm(Binding binding, Poll poll, Supplier<ExecutionRecord> operation) {
        var dir = directory(binding);
        try (var locked = FileCopyTree.lockDirectory(dir.path())) {
            if (!poll.equals(inspect(binding, poll.state()))) throw new RuleConflict("新文件已变化或丢失");
            return operation.get();
        } catch (IOException failure) {
            throw new RuleConflict("目录身份不可用，未创建待办");
        }
    }

    private List<Observed> scan(Binding binding, Directory directory) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        String root = binding.argument("rootId");
        List<Observed> result = new ArrayList<>();
        int examined = 0;
        try (var locked = FileCopyTree.lockDirectory(directory.path());
             var children = Files.newDirectoryStream(directory.path())) {
            for (Path child : children) {
                if (++examined > 512 || System.nanoTime() > deadline)
                    throw new RuleConflict("监听目录超过 512 项或扫描超时，请选择更小范围，未处理不完整结果");
                String name = child.getFileName().toString();
                if (name.startsWith(".orderly-") || name.startsWith("~$") || ScanPathGuard.isRedirected(child)) continue;
                var attr = attributes(child);
                if (!attr.isRegularFile()) continue;
                binding.runtime().originalGrant(root, binding.argument("directory") + "/" + name, false);
                String key = digest(OriginalReview.objectKey(child, attr) + ":" + attr.creationTime());
                result.add(new Observed(key, digest(key + ":" + name + ":" + attr.lastModifiedTime()
                        + ":" + attr.size()), name));
            }
            if (!directory.equals(directory(binding))) throw new RuleConflict("目录已变化，请人工核对");
        } catch (IOException | DirectoryIteratorException failure) {
            throw new RuleConflict("目录内容不可核实，请检查权限与占用");
        }
        result.sort(Comparator.comparing(Observed::name));
        return result;
    }

    private static Map<String, Object> state(String dir, Collection<String> ids) {
        return Map.of("directoryKey", dir, "known", List.copyOf(new TreeSet<>(ids)));
    }

    private static BasicFileAttributes attributes(Path path) throws IOException {
        return Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
    }

    static String digest(String text) {
        try {
            return HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                    .digest(text.getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.NoSuchAlgorithmException failure) {
            throw new IllegalStateException(failure);
        }
    }
}
