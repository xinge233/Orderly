export const memoryLevelLabels = {
    temporary: "暂时记忆",
    short: "短期记忆",
    long: "长期记忆",
    permanent: "永久记忆"
};

export function memoryProposalRequest(message, previousMessage, mode, scope) {
    const command = /^(?:(?:请|麻烦|帮我)?[，, ]*(?:只在本次对话|本次对话里|这次对话里|永久|长期|短期|以后都|以后)? *(?:记住|记下)|(?:以后|今后)都按)[：:，, ]*(.*)$/su.exec(message);
    if (!command) return null;
    const refersToPrevious = /^(?:(?:刚才|上面)(?:的)?(?:那个|那条|规则|偏好)?|这个习惯|这条规则)[。！!]?$/u.test(command[1]);
    return {
        message,
        ...(refersToPrevious && previousMessage ? { previousMessage } : {}),
        mode,
        scope
    };
}

export function permanentCapacity(memory) {
    return {
        entries: Object.entries(memory?.permanent ?? {}),
        limit: Number.isInteger(memory?.permanentLimit) && memory.permanentLimit > 0
            ? memory.permanentLimit : 15
    };
}

export function permanentKey(field, value) {
    const keyword = value.split("=", 1)[0];
    return field === "资料分类" && value.includes("=") && keyword ? `${field}:${keyword}` : field;
}

export function permanentReplacement(memory, key, value) {
    const { entries, limit } = permanentCapacity(memory);
    const canonicalKey = permanentKey(key, value);
    if (entries.length < limit || entries.some(([entryKey, entryValue]) =>
        permanentKey(entryKey, entryValue) === canonicalKey)) return null;

    const field = document.createElement("label");
    field.className = "settings-note";
    const select = document.createElement("select");
    select.required = true;
    select.append(new Option("选择要替换的永久记忆", ""));
    for (const [entryKey, value] of entries) {
        select.append(new Option(`${entryKey}：${value}`, entryKey));
    }
    field.append("永久记忆已满（" + limit + " 条） ", select);
    return { field, select };
}
