package com.orderly.host.codegen;

import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.kernel.ModuleRuntime;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.LiteralTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.ParenthesizedTree;
import com.sun.source.tree.Tree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreePathScanner;
import com.sun.source.util.Trees;

import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.VariableElement;
import javax.tools.ToolProvider;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.List;
import java.util.Set;

/** Resolve only calls to the host SPI. Never run the module, its static initializers or annotation processors. */
final class CandidateStateCheck extends TreePathScanner<Void, Void> {
    private static final Set<String> OPERATIONS = Set.of("readItems", "hasItems", "writeItems");
    private static final String ADVICE = "集合名称非法。仅将持久化集合名改为模块独占的 [a-z][a-z0-9_-]{0,40}"
            + "（例如 pomodoro_config）；同步读写和回滚，保留带点的 Query/Action ID。";
    private final Trees trees;
    private final Path root;

    private CandidateStateCheck(Trees trees, Path root) {
        this.trees = trees;
        this.root = root;
    }

    static void validate(Path buildRoot, Path kernel) {
        Path root = buildRoot.toAbsolutePath().normalize();
        var compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) throw new IllegalStateException("候选集合校验需要完整 JDK 21。");
        try (var files = Files.walk(root.resolve("src/main/java"));
             var manager = compiler.getStandardFileManager(null, null, StandardCharsets.UTF_8)) {
            List<Path> sources = files.filter(f -> f.toString().endsWith(".java"))
                    .filter(f -> Files.isRegularFile(f, LinkOption.NOFOLLOW_LINKS)).sorted().toList();
            if (sources.isEmpty()) throw new IllegalStateException("候选缺少可校验的 Java 源码。");
            var options = List.of("-proc:none", "-implicit:none", "-processorpath",
                    root.resolve("empty-processors").toString(), "-classpath", kernel.toString());
            var task = (JavacTask) compiler.getTask(null, manager, ignored -> {}, options, null,
                    manager.getJavaFileObjectsFromPaths(sources));
            Iterable<? extends CompilationUnitTree> units = task.parse();
            task.analyze();
            new CandidateStateCheck(Trees.instance(task), root).scan(units, null);
        } catch (IOException error) {
            throw new IllegalStateException("无法校验候选的集合名称。", error);
        }
    }

    @Override
    public Void visitMethodInvocation(MethodInvocationTree call, Void unused) {
        if (!call.getArguments().isEmpty()
                && trees.getElement(getCurrentPath()) instanceof ExecutableElement method
                && OPERATIONS.contains(method.getSimpleName().toString())
                && method.getEnclosingElement().toString().equals(ModuleRuntime.class.getName())) {
            ExpressionTree argument = call.getArguments().getFirst();
            while (argument instanceof ParenthesizedTree parens) argument = parens.getExpression();
            Object constant = argument instanceof LiteralTree literal ? literal.getValue()
                    : trees.getElement(new TreePath(getCurrentPath(), argument)) instanceof VariableElement ref
                            ? ref.getConstantValue() : null;
            // Runtime-computed expressions remain subject to WorkspaceRuntime's own guard.
            if (argument.getKind() == Tree.Kind.NULL_LITERAL
                    || constant instanceof String name && !WorkspaceRuntime.validCollectionName(name)) {
                CompilationUnitTree unit = getCurrentPath().getCompilationUnit();
                long offset = trees.getSourcePositions().getStartPosition(unit, argument);
                String relative = root.relativize(Path.of(unit.getSourceFile().toUri())).toString().replace('\\', '/');
                var lines = unit.getLineMap();
                throw new CodegenService.CandidateCompileFailure(new CodegenService.CandidateDiagnostic(
                        relative, "COLLECTION_NAME", method.getSimpleName().toString(),
                        (int) lines.getLineNumber(offset), (int) lines.getColumnNumber(offset)), ADVICE);
            }
        }
        return super.visitMethodInvocation(call, unused);
    }
}
