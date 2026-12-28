import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextDocument, downloadTextDocument } from '../src/text-document.js';

test('export preserves exact text and makes a portable title-based filename', () => {
    const text = 'Café 😀\r\n\tKeep  spaces.\n';
    assert.deepEqual(createTextDocument({ title: '../Work: notes.txt', text }),
        { fileName: '-Work- notes.txt', text });
    assert.equal(createTextDocument({ text: '' }).fileName, 'Untitled document.txt');
    const fileName = createTextDocument({ title: '😀'.repeat(160), text }).fileName;
    assert.ok(Buffer.byteLength(fileName, 'utf8') < 255);
    assert.equal(fileName.includes('\uFFFD'), false);
    assert.equal(createTextDocument({ title: 'Draft', text: 'a'.repeat(20_001) }).text.length, 20_001);
    assert.throws(() => createTextDocument({ title: {}, text: 'x' }), TypeError);
    assert.throws(() => createTextDocument({ text: null }), TypeError);
});

test('browser export creates a UTF-8 download and releases its object URL', async () => {
    let blob, clicked = false, removed = false, revoked;
    const link = { click() { clicked = true; }, remove() { removed = true; } };
    const browser = {
        Blob,
        URL: {
            createObjectURL(value) { blob = value; return 'blob:test'; },
            revokeObjectURL(value) { revoked = value; }
        },
        document: { createElement: () => link, body: { appendChild() {} } },
        setTimeout(callback) { callback(); }
    };
    assert.deepEqual(downloadTextDocument({ title: 'Résumé', text: '😀\r\ntext' }, browser),
        { canceled: false, fileName: 'Résumé.txt' });
    assert.equal(await blob.text(), '😀\r\ntext');
    assert.equal(blob.type, 'text/plain;charset=utf-8');
    assert.equal(link.download, 'Résumé.txt');
    assert.ok(clicked && removed);
    assert.equal(revoked, 'blob:test');
});
