package com.orderly.host.codegen;

import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.kernel.OrderlyModule;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.jar.JarFile;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CandidateStateCheckTest {
    @TempDir
    Path sandbox;

    @Test
    void rejectsInvalidConfigConstantOnHasReadAndWriteButReportsOnlyTheLocation() throws Exception {
        Path root = sandbox.resolve("candidate");
        Path spi = CandidateKernel.snapshot(root);
        for (String expression : new String[]{"rt.hasItems(KEY)", "rt.readItems(KEY)", "rt.writeItems(KEY, List.of())"}) {
            write(root, expression + ";");
            assertThatThrownBy(() -> CandidateStateCheck.validate(root, spi))
                    .isInstanceOfSatisfying(CodegenService.CandidateCompileFailure.class, error -> {
                        assertThat(error.diagnostic.rule()).isEqualTo("COLLECTION_NAME");
                        assertThat(error.diagnostic.path()).isEqualTo("src/main/java/TestModule.java");
                        assertThat(error.diagnostic.line()).isEqualTo(6);
                        assertThat(error.getMessage()).contains("集合名称非法", "pomodoro_config")
                                .doesNotContain("pomodoro.config", sandbox.toString());
                    });
        }
    }

    @Test
    void rejectsLiteralNullAndOutOfBoundsAtTheSameBoundaryAsRuntime() throws Exception {
        Path root = sandbox.resolve("candidate");
        Path spi = CandidateKernel.snapshot(root);
        for (String key : new String[]{null, "", "A", "0", "foo.bar", "a".repeat(42)}) {
            assertThat(WorkspaceRuntime.validCollectionName(key)).isFalse();
            write(root, "rt.hasItems(" + (key == null ? "null" : "\"" + key + "\"") + ");");
            assertThatThrownBy(() -> CandidateStateCheck.validate(root, spi))
                    .isInstanceOf(CodegenService.CandidateCompileFailure.class);
        }
    }

    @Test
    void leavesDottedQueryIdsUnrelatedMethodsAndRuntimeExpressionsAlone() throws Exception {
        Path root = sandbox.resolve("candidate");
        Path spi = CandidateKernel.snapshot(root);
        write(root, """
                rt.hasItems("pomodoro_config"); rt.readItems("a-0");
                rt.writeItems("%s", List.of());
                String id = KEY; if (id.equals("pomodoro.config")) hasItems(KEY);
                rt.hasItems(dynamic); // rt.hasItems("not.a.call")
                """.formatted("a".repeat(41)));
        CandidateStateCheck.validate(root, spi);
    }

    @Test
    void pinsOnlyTheDisposableBuildAndCopiesActualKernelBytecode() throws Exception {
        Path root = Files.createDirectories(sandbox.resolve("folder & cache")).resolve("candidate");
        Path spi = CandidateKernel.snapshot(root);
        try (var jar = new JarFile(spi.toFile());
             var live = OrderlyModule.class.getResourceAsStream("OrderlyModule.class");
             var file = jar.getInputStream(jar.getJarEntry("com/orderly/kernel/OrderlyModule.class"))) {
            assertThat(file.readAllBytes()).isEqualTo(live.readAllBytes());
            assertThat(jar.stream()).allMatch(entry -> entry.getName().startsWith("com/orderly/kernel/"));
        }
        String pom = "<dependency><groupId>com.orderly</groupId><artifactId>orderly-kernel</artifactId>"
                + "<scope>provided</scope><version>0.1.0</version></dependency>";
        String source = CodegenService.ensureKernelDependencyVersion(pom);
        assertThat(source).contains("<scope>provided</scope>").doesNotContain("systemPath", "host-kernel.jar");
        assertThat(CodegenService.kernelDependency(source, spi))
                .contains("<scope>system</scope>", "host-kernel.jar", "&amp;").doesNotContain("provided");
    }

    private static void write(Path root, String body) throws Exception {
        Path src = Files.createDirectories(root.resolve("src/main/java"));
        Files.writeString(src.resolve("TestModule.java"), """
                import com.orderly.kernel.ModuleRuntime;
                import java.util.List;
                class TestModule {
                    static final String KEY = "pomodoro." + "config";
                    void run(ModuleRuntime rt, String dynamic) {
                        %s
                    }
                    void hasItems(String anything) {}
                }
                """.formatted(body));
    }
}
