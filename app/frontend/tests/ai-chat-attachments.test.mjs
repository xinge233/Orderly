import assert from "node:assert/strict";
import test from "node:test";
import { attachmentFileError } from "../src/ai-chat-attachments.js";

test("AI attachment validates the desktop file type and byte limit before reading", () => {
    for (const name of ["笔记.TXT", "notes.md", "data.csv", "data.json", "report.PDF", "doc.docx"]) {
        assert.equal(attachmentFileError({ name, size: 5 * 1024 * 1024 }), "");
    }
    for (const file of [
        { name: "folder", size: 12 }, { name: "notes.exe", size: 12 },
        { name: "blank.txt", size: 0 }, { name: "large.pdf", size: 5 * 1024 * 1024 + 1 },
        { name: "甲".repeat(160) + ".txt", size: 12 }
    ]) assert.ok(attachmentFileError(file));
});
