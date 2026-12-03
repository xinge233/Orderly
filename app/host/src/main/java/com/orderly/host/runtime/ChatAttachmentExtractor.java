package com.orderly.host.runtime;

import com.orderly.host.api.ApiException;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.text.PDFTextStripper;
import org.springframework.http.HttpStatus;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.Semaphore;
import java.util.zip.ZipInputStream;

/** Extracts an explicitly dropped file in the local host, without paths, persistence or model calls. */
public final class ChatAttachmentExtractor {
    public static final int MAX_BYTES = 5 * 1024 * 1024;
    public static final int MAX_TEXT = 8000;
    private static final Set<String> TEXT_EXTENSIONS = Set.of("txt", "md", "csv", "json");
    private static final Semaphore SLOTS = new Semaphore(2);

    private ChatAttachmentExtractor() {}

    public static boolean validName(String name) {
        if (name == null || name.isBlank() || name.codePointCount(0, name.length()) > 160
                || name.codePoints().anyMatch(ch -> Character.isISOControl(ch) || ch == '/' || ch == '\\' || ch == ':')) {
            return false;
        }
        String extension = extension(name);
        return TEXT_EXTENSIONS.contains(extension) || extension.equals("pdf") || extension.equals("docx");
    }

    public static Preview extract(String name, InputStream input) {
        if (!validName(name)) throw invalid("仅支持 TXT、MD、CSV、JSON、PDF 和 DOCX。");
        if (!SLOTS.tryAcquire()) throw new ApiException(HttpStatus.TOO_MANY_REQUESTS,
                "AI_ATTACHMENT_BUSY", "附件解析繁忙，请稍后重试。");
        try {
            byte[] bytes = input.readNBytes(MAX_BYTES + 1);
            if (bytes.length > MAX_BYTES) throw invalid("单个附件不能超过 5 MiB。");
            String extension = extension(name);
            boolean truncated = false;
            String text;
            switch (extension) {
                case "pdf" -> {
                    try (var document = Loader.loadPDF(bytes)) {
                        PDFTextStripper stripper = new PDFTextStripper();
                        stripper.setEndPage(50);
                        text = stripper.getText(document);
                        truncated = document.getNumberOfPages() > 50;
                    }
                }
                case "docx" -> {
                    checkArchive(bytes);
                    text = FileContentExtractor.extractDocx(new ByteArrayInputStream(bytes));
                }
                default -> text = StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                        .decode(ByteBuffer.wrap(bytes)).toString();
            }
            if (text.startsWith("\uFEFF")) text = text.substring(1);
            if (text.indexOf('\0') >= 0) throw invalid("附件正文不是有效文本。");
            text = text.strip();
            if (text.isBlank()) throw invalid("未读到正文。目前不识别图片或扫描件。");
            int length = text.codePointCount(0, text.length());
            if (length > MAX_TEXT) {
                text = text.substring(0, text.offsetByCodePoints(0, MAX_TEXT));
                truncated = true;
            }
            return new Preview(name, text, truncated);
        } catch (ApiException exception) {
            throw exception;
        } catch (IOException | RuntimeException exception) {
            // 解析器异常不能将用户的附件数据带入 HTTP 错误或宿主日志。
            throw invalid("无法提取附件正文，请检查文件格式、编码或密码保护。");
        } finally {
            SLOTS.release();
        }
    }

    private static void checkArchive(byte[] bytes) throws IOException {
        try (ZipInputStream zip = new ZipInputStream(new ByteArrayInputStream(bytes))) {
            byte[] buffer = new byte[8192];
            int entries = 0;
            int expandedSize = 0;
            while (zip.getNextEntry() != null) {
                if (++entries > 256) throw new IOException("Archive entry limit");
                int count;
                while ((count = zip.read(buffer)) != -1) {
                    expandedSize += count;
                    if (expandedSize > 20 * 1024 * 1024) throw new IOException("Expanded archive limit");
                }
            }
            if (entries == 0) throw new IOException("Missing archive entries");
        }
    }

    private static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot > 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
    }

    private static ApiException invalid(String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_AI_CHAT_ATTACHMENT", message);
    }

    public record Preview(String name, String text, boolean truncated) {
        @Override public String toString() { return "ChatAttachmentPreview[redacted]"; }
    }
}
