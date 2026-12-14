package com.orderly.host.runtime;

import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.junit.jupiter.api.Test;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class LocalTextIndexTest {
    @Test
    void searchesTextLayerNotBinaryComments() throws Exception {
        try (var document = new PDDocument(); var buffer = new ByteArrayOutputStream()) {
            var page = new PDPage();
            document.addPage(page);
            try (var content = new org.apache.pdfbox.pdmodel.PDPageContentStream(document, page)) {
                content.beginText();
                content.setFont(new org.apache.pdfbox.pdmodel.font.PDType1Font(
                        org.apache.pdfbox.pdmodel.font.Standard14Fonts.FontName.HELVETICA), 12);
                content.newLineAtOffset(20, 180);
                content.showText("Orchard Road");
                content.endText();
            }
            document.getDocumentInformation().setSubject("not in body");
            document.save(buffer);
            var text = LocalTextIndex.extract(buffer.toByteArray(), "PDF", Long.MAX_VALUE);
            assertThat(text.partial).isFalse();
            assertThat(text.normalized).contains("orchard road").doesNotContain("not in body");
        }
    }

    @Test
    void flagsNoTextLayerAndRejectsBrokenPdf() throws Exception {
        try (var document = new PDDocument(); var buffer = new ByteArrayOutputStream()) {
            document.addPage(new PDPage());
            document.save(buffer);
            var text = LocalTextIndex.extract(buffer.toByteArray(), "PDF", Long.MAX_VALUE);
            assertThat(text.partial).isTrue();
            assertThat(text.normalized).isBlank();
            assertThatThrownBy(() -> LocalTextIndex.extract(new byte[]{1, 2}, "PDF", Long.MAX_VALUE))
                    .isInstanceOf(IOException.class);
        }
    }

    @Test
    void plainTextHasExplicitLimitsNoEncodingGuessAndCompatibilityNormalization() throws Exception {
        var data = ("海棠路ＡＢＣ" + "x".repeat(300000)).getBytes(StandardCharsets.UTF_8);
        var text = LocalTextIndex.extract(data, "MD", Long.MAX_VALUE);
        assertThat(text.partial).isTrue();
        assertThat(text.normalized).startsWith("海棠路abc").hasSize(256 * 1024);
        assertThatThrownBy(() -> LocalTextIndex.extract(new byte[]{(byte)0xff}, "TXT", Long.MAX_VALUE))
                .isInstanceOf(IOException.class);
    }
}
