package com.orderly.host.codegen;

import com.orderly.kernel.OrderlyModule;

import java.io.IOException;
import java.net.JarURLConnection;
import java.net.URISyntaxException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;

/** Pin candidate compilation to the SPI actually loaded by this host, not a same-version local Maven cache. */
final class CandidateKernel {
    private static final String PACKAGE = "com/orderly/kernel/";

    private CandidateKernel() {}

    static Path snapshot(Path buildRoot) {
        // Only the disposable build gets this classpath. Do not patch reviewed source or install into ~/.m2.
        Path jar = buildRoot.resolveSibling("host-kernel.jar").toAbsolutePath().normalize();
        try (var output = new JarOutputStream(Files.newOutputStream(jar, StandardOpenOption.CREATE_NEW))) {
            List<String> names = kernelClasses();
            if (!names.contains("OrderlyModule.class") || !names.contains("ModuleRuntime.class")) {
                throw new IOException("Missing kernel SPI");
            }
            for (String name : names) {
                if (!name.matches("[A-Za-z0-9_$]+\\.class")) continue;
                try (var input = OrderlyModule.class.getResourceAsStream(name)) {
                    if (input == null) throw new IOException("Missing kernel class");
                    output.putNextEntry(new JarEntry(PACKAGE + name));
                    input.transferTo(output);
                    output.closeEntry();
                }
            }
            return jar;
        } catch (IOException | URISyntaxException failure) {
            throw new IllegalStateException("无法提取当前宿主的 kernel 接口；未使用旧缓存，也未触发自动修复。", failure);
        }
    }

    private static List<String> kernelClasses() throws IOException, URISyntaxException {
        var location = OrderlyModule.class.getResource("OrderlyModule.class");
        if (location == null) throw new IOException("Missing SPI location");
        if (location.openConnection() instanceof JarURLConnection connection) {
            connection.setUseCaches(false);
            try (var source = connection.getJarFile()) {
                return source.stream().map(JarEntry::getName).filter(name -> name.startsWith(PACKAGE))
                        .map(name -> name.substring(PACKAGE.length())).sorted().toList();
            }
        }
        if ("file".equals(location.getProtocol())) {
            try (var files = Files.list(Path.of(location.toURI()).getParent())) {
                return files.filter(file -> Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS))
                        .map(file -> file.getFileName().toString()).sorted().toList();
            }
        }
        throw new IOException("Unsupported SPI location");
    }
}
