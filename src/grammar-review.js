const MAX_DIFF_CELLS = 160_000;

function requireText(value) {
    if (typeof value !== 'string') throw new TypeError('Review text must be a string.');
}

function tokenize(text) {
    return text.match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*|\s+|[^\s]/gu) ?? [];
}

// Ranges always refer to the unchanged source, using JavaScript UTF-16 offsets.
// Large rewrites become one review card instead of allocating a quadratic table.
export function createReviewChanges(original, suggestion) {
    requireText(original);
    requireText(suggestion);
    if (original === suggestion) return [];
    const before = tokenize(original);
    const after = tokenize(suggestion);
    let prefix = 0;
    let offset = 0;
    while (prefix < before.length && prefix < after.length
        && before[prefix] === after[prefix]) {
        offset += before[prefix++].length;
    }
    let oldEnd = before.length;
    let newEnd = after.length;
    while (oldEnd > prefix && newEnd > prefix && before[oldEnd - 1] === after[newEnd - 1]) {
        oldEnd -= 1;
        newEnd -= 1;
    }
    const oldTokens = before.slice(prefix, oldEnd);
    const newTokens = after.slice(prefix, newEnd);
    const changes = [];
    const addChange = (start, removed, replacement) => {
        if (removed === replacement) return;
        changes.push({ id: `change-${changes.length + 1}`, start,
            end: start + removed.length, original: removed, replacement });
    };
    const rows = oldTokens.length + 1;
    const columns = newTokens.length + 1;
    if (rows * columns > MAX_DIFF_CELLS) {
        addChange(offset, oldTokens.join(''), newTokens.join(''));
        return changes;
    }
    const lengths = new Uint32Array(rows * columns);
    for (let i = oldTokens.length - 1; i >= 0; i -= 1) {
        for (let j = newTokens.length - 1; j >= 0; j -= 1) {
            lengths[i * columns + j] = oldTokens[i] === newTokens[j]
                ? 1 + lengths[(i + 1) * columns + j + 1]
                : Math.max(lengths[(i + 1) * columns + j], lengths[i * columns + j + 1]);
        }
    }
    let i = 0;
    let j = 0;
    let start = offset;
    let removed = '';
    let replacement = '';
    const flush = () => {
        addChange(start, removed, replacement);
        removed = '';
        replacement = '';
    };
    while (i < oldTokens.length || j < newTokens.length) {
        if (i < oldTokens.length && j < newTokens.length && oldTokens[i] === newTokens[j]) {
            flush();
            offset += oldTokens[i++].length;
            j += 1;
            start = offset;
        } else if (j < newTokens.length && (i === oldTokens.length
            || lengths[i * columns + j + 1] > lengths[(i + 1) * columns + j])) {
            replacement += newTokens[j++];
        } else {
            removed += oldTokens[i];
            offset += oldTokens[i++].length;
        }
    }
    flush();
    return changes;
}

function splitsSurrogate(text, offset) {
    return offset > 0 && offset < text.length
        && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset]);
}

// Apply a subset in source order, never shifting the remaining source ranges.
// Callers keep the original immutable until the review is accepted or restarted.
export function applyReviewChanges(original, changes, selectedIds = []) {
    requireText(original);
    if (!Array.isArray(changes) || !(Array.isArray(selectedIds) || selectedIds instanceof Set)) {
        throw new TypeError('Provide review changes and selected change IDs.');
    }
    const selected = new Set(selectedIds);
    const ids = new Set();
    const sorted = [...changes].sort((a, b) => a?.start - b?.start || a?.end - b?.end);
    let previous;
    for (const change of sorted) {
        if (!change || typeof change.id !== 'string' || !change.id || ids.has(change.id)
            || !Number.isSafeInteger(change.start) || !Number.isSafeInteger(change.end)
            || change.start < 0 || change.end < change.start || change.end > original.length
            || typeof change.original !== 'string' || typeof change.replacement !== 'string'
            || original.slice(change.start, change.end) !== change.original
            || splitsSurrogate(original, change.start) || splitsSurrogate(original, change.end)) {
            throw new Error('The review no longer matches the original text. Check it again.');
        }
        if (previous && (change.start < previous.end || change.start === previous.start)) {
            throw new Error('Overlapping review changes cannot be applied together.');
        }
        previous = change;
        ids.add(change.id);
    }
    for (const id of selected) {
        if (!ids.has(id)) throw new Error('An unknown review change was selected.');
    }
    let result = '';
    let cursor = 0;
    for (const change of sorted) {
        if (!selected.has(change.id)) continue;
        result += original.slice(cursor, change.start) + change.replacement;
        cursor = change.end;
    }
    return result + original.slice(cursor);
}
