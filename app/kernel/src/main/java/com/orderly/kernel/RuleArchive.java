package com.orderly.kernel;

/** 仅宿主已经复核的固定归档目标。不得从动作参数或模型反序列化此对象。 */
public record RuleArchive(String documentId, boolean creating, String expectedRevision, String text) {}
