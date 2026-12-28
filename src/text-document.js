// Export the exact accepted draft; the title is used only as a suggested filename.
export function createTextDocument({ title = '', text } = {}) {
    if (typeof title !== 'string' || typeof text !== 'string') {
        throw new TypeError('A document title and text are required for export.');
    }
    const safeTitle = title.normalize('NFC').replace(/[/\\:*?"<>|\p{Cc}]/gu, '-')
        .replace(/^\.+/, '').trim().replace(/\.txt$/i, '').replace(/[. ]+$/, '');
    const name = Array.from(safeTitle).slice(0, 60).join('').trim() || 'Untitled document';
    return { fileName: `${name}.txt`, text };
}

export function downloadTextDocument(document, browser = window) {
    const snapshot = createTextDocument(document);
    const url = browser.URL.createObjectURL(new browser.Blob([snapshot.text], {
        type: 'text/plain;charset=utf-8'
    }));
    const link = browser.document.createElement('a');
    link.href = url;
    link.download = snapshot.fileName;
    try {
        browser.document.body.appendChild(link);
        link.click();
    } finally {
        link.remove();
        browser.setTimeout(() => browser.URL.revokeObjectURL(url), 1000);
    }
    return { canceled: false, fileName: snapshot.fileName };
}
