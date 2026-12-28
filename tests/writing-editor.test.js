import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { transformWithOxc } from 'vite';
import { writingMetrics } from '../src/writing-metrics.js';

// React detects native input support when its DOM renderer is loaded.
const bootstrap = new JSDOM('<!doctype html>');
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const { createRoot } = await import('react-dom/client');
bootstrap.window.close();
delete globalThis.window;
delete globalThis.document;

async function componentModule(url) {
    let { code } = await transformWithOxc(await readFile(url, 'utf8'), url.pathname, { jsx: { runtime: 'classic' } });
    for (const match of [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)]) {
        const specifier = match[1];
        let resolved;
        if (specifier.startsWith('.')) {
            let file = new URL(specifier, url);
            if (!/\.(jsx?|cjs)$/.test(specifier)) {
                file = new URL(`${specifier}.js`, url);
                try { await access(file); } catch { file = new URL(`${specifier}.jsx`, url); }
            }
            resolved = file.pathname.endsWith('.jsx') ? await componentModule(file) : file.href;
        } else resolved = import.meta.resolve(specifier);
        code = code.replace(match[0], `from ${JSON.stringify(resolved)}`);
    }
    return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

const { default: WritingEditor, DRAFT_STORAGE_KEY } = await import(await componentModule(new URL('../src/components/WritingEditor.jsx', import.meta.url)));

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

async function mount(t, text = 'They is here.', extraApi = {}) {
    const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ title: 'My draft', text }));
    const requests = [];
    let cancels = 0;
    let externalReplacements = 0;
    window.electronAPI = {
        generateStream(action, source, tone, instruction, target, onChunk, writingGoals) {
            const request = { ...deferred(), action, source, tone, instruction, target, onChunk, writingGoals };
            requests.push(request);
            return request.promise;
        },
        cancelGeneration() { cancels += 1; },
        replaceText() { externalReplacements += 1; },
        ...extraApi
    };
    const root = createRoot(document.getElementById('root'));
    await act(async () => root.render(React.createElement(WritingEditor, { config: { url: 'http://localhost:11434', model: 'test-model', preferences: { tone: 'friendly' } } })));
    t.after(async () => {
        await act(async () => root.unmount());
        dom.window.close();
        delete globalThis.window;
        delete globalThis.document;
    });
    const button = label => [...document.querySelectorAll('button')].find(item => item.textContent.includes(label) || item.getAttribute('aria-label') === label);
    return {
        requests, button,
        get cancels() { return cancels; },
        get externalReplacements() { return externalReplacements; },
        async click(label) { assert.ok(button(label), `Missing button: ${label}`); await act(async () => button(label).click()); },
        async type(text) {
            await act(async () => {
                const field = document.querySelector('[aria-label="Document text"]');
                Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, text);
                field.dispatchEvent(new window.Event('input', { bubbles: true }));
            });
        },
        draft: () => document.querySelector('[aria-label="Document text"]').value,
        saved: () => JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY) ?? 'null')
    };
}

test('writing metrics handle empty and Unicode text without inventing scores', () => {
    assert.deepEqual(writingMetrics(''), { words: 0, characters: 0, paragraphs: 0, sentences: 0, readingTime: '0 sec' });
    const result = writingMetrics('Café déjà-vu.\n\nHello, world!');
    assert.equal(result.words, 4);
    assert.equal(result.sentences, 2);
    assert.equal(result.paragraphs, 2);
    assert.equal(writingMetrics(Array(200).fill('word').join(' ')).readingTime, '1 min');
});

test('editor loads a local draft and sends nothing until a writing action is chosen', async t => {
    const ui = await mount(t);
    assert.equal(ui.draft(), 'They is here.');
    assert.equal(ui.saved().title, 'My draft');
    assert.equal(ui.requests.length, 0);
    assert.match(document.body.textContent, /without encryption/);
    assert.match(document.body.textContent, /http:\/\/localhost:11434/);
    await ui.click('Review writing');
    assert.equal(ui.requests[0].source, 'They is here.');
    assert.equal(ui.requests[0].action, 'grammar');
    assert.equal(ui.requests[0].tone, 'friendly');
    await act(async () => ui.requests[0].resolve('They are here.'));
    assert.equal(ui.draft(), 'They is here.');
    await ui.click('Apply to document');
    assert.equal(ui.draft(), 'They are here.');
    assert.equal(ui.saved().text, 'They are here.');
    assert.equal(ui.externalReplacements, 0);
});

test('dismissed edits stay out of Apply to document', async t => {
    const ui = await mount(t, 'They is here. I has tea.');
    await ui.click('Review writing');
    await act(async () => ui.requests[0].resolve('They are here. I have tea.'));
    assert.equal(document.querySelectorAll('.writing-change').length, 2);
    await ui.click('Dismiss change');
    await ui.click('After');
    assert.equal(document.querySelector('.writing-clean-preview').textContent, 'They is here. I have tea.');
    await ui.click('Apply to document');
    assert.equal(ui.draft(), 'They is here. I have tea.');
    assert.equal(ui.externalReplacements, 0);
});

test('accepting one change keeps the others, and undo restores the review', async t => {
    const ui = await mount(t, 'They is here. I has tea. We was late.');
    await ui.click('Review writing');
    await act(async () => ui.requests[0].resolve('They are here. I have tea. We were late.'));
    await ui.click('Accept change');
    assert.equal(ui.draft(), 'They are here. I has tea. We was late.');
    assert.equal(document.querySelectorAll('.writing-change').length, 2);
    await ui.click('Dismiss change');
    await ui.click('Accept change');
    assert.equal(ui.draft(), 'They are here. I has tea. We were late.');
    assert.equal(ui.requests.length, 1);
    await ui.click('Undo last apply');
    assert.equal(ui.draft(), 'They are here. I has tea. We was late.');
});

test('undo during a review brings the change back', async t => {
    const ui = await mount(t, 'They is here. I has tea.');
    await ui.click('Review writing');
    await act(async () => ui.requests[0].resolve('They are here. I have tea.'));
    await ui.click('Accept change');
    await ui.click('Undo last apply');
    assert.equal(ui.draft(), 'They is here. I has tea.');
    assert.equal(document.querySelectorAll('.writing-change').length, 2);
    await ui.click('Apply to document');
    assert.equal(ui.draft(), 'They are here. I have tea.');
});

test('the empty draft hint uses real line breaks', async t => {
    await mount(t, '');
    assert.equal(document.querySelector('.writing-draft').placeholder.includes('\\n'), false);
});

test('manual undo restores the last document edit and settings opens a separate window', async t => {
    let settingsOpened = 0;
    const ui = await mount(t, 'They is here.', { openSettings() { settingsOpened += 1; } });
    await ui.click('Review writing');
    assert.equal(document.querySelector('.writing-action-section').open, false);
    assert.equal(document.querySelector('[aria-label="Editor writing tone"]').disabled, true);
    await act(async () => ui.requests[0].resolve('They are here.'));
    await ui.click('Accept change');
    assert.equal(ui.draft(), 'They are here.');
    await ui.click('Undo last apply');
    assert.equal(ui.draft(), 'They is here.');
    assert.equal(ui.saved().text, 'They is here.');
    await act(async () => document.querySelector('[aria-label="Open settings"]').click());
    assert.equal(settingsOpened, 1);
    assert.equal(window.location.hash, '');
});

test('cancel ignores late partial and final responses while a new generation runs', async t => {
    const ui = await mount(t);
    await ui.click('Improve clarity');
    const old = ui.requests[0];
    await act(async () => old.onChunk('Old partial'));
    assert.equal(ui.button('Apply to document'), undefined);
    await ui.click('Cancel editor generation');
    await ui.click('Review writing');
    await act(async () => { old.onChunk('STALE'); old.resolve('STALE'); });
    assert.equal(document.body.textContent.includes('STALE'), false);
    assert.ok(ui.button('Cancel editor generation'));
    await act(async () => ui.requests[1].resolve('They are here.'));
    assert.ok(ui.button('Apply to document'));
    assert.ok(ui.cancels >= 1);
});

test('clearing a draft invalidates generation and removes its persisted text', async t => {
    const ui = await mount(t);
    await ui.click('Review writing');
    await ui.click('Clear draft');
    assert.equal(ui.draft(), 'They is here.');
    await ui.click('Clear permanently');
    assert.equal(ui.draft(), '');
    assert.equal(ui.saved(), null);
    await act(async () => ui.requests[0].resolve('STALE')); 
    assert.equal(document.body.textContent.includes('STALE'), false);
    assert.equal(ui.externalReplacements, 0);
});

test('editing a document rejects in-flight output and updates its saved draft', async t => {
    const ui = await mount(t);
    await ui.click('Review writing');
    await ui.type('A new draft.');
    assert.equal(ui.saved().text, 'A new draft.');
    await act(async () => { ui.requests[0].onChunk('STALE'); ui.requests[0].resolve('STALE'); });
    assert.equal(document.body.textContent.includes('STALE'), false);
    assert.equal(ui.draft(), 'A new draft.');
    assert.equal(ui.button('Apply to document'), undefined);
});

test('failed model output cannot be applied and long documents are explicitly blocked', async t => {
    const ui = await mount(t);
    await ui.click('Review writing');
    await act(async () => { ui.requests[0].onChunk('Partial'); ui.requests[0].reject(new Error('Ollama unavailable')); });
    assert.equal(ui.button('Apply to document'), undefined);
    assert.equal(document.body.textContent.includes('Partial'), false);
    assert.match(document.body.textContent, /Ollama unavailable/);
});

test('overlong drafts remain editable but model actions are disabled', async t => {
    const ui = await mount(t, 'word '.repeat(4001));
    assert.equal(ui.button('Review writing').disabled, true);
    assert.match(document.body.textContent, /20,000 characters/);
    assert.equal(ui.requests.length, 0);
});

test('workspace defaults to the full revision and keeps individual edits collapsed', async t => {
    const ui = await mount(t, 'I has a apple today.');
    await ui.click('Review writing');
    await act(async () => ui.requests[0].resolve('I have an apple today.'));
    assert.equal(document.querySelector('.writing-clean-preview').textContent, 'I have an apple today.');
    assert.equal(document.querySelector('.writing-individual-review').open, false);
    assert.equal(document.querySelector('.edit-navigation'), null);
    assert.equal(document.body.textContent.includes('Edit 1 of'), false);
    assert.equal(ui.draft(), 'I has a apple today.');
    assert.equal(ui.externalReplacements, 0);
});

test('document tone shortcut sends the intended tone immediately and disables during generation', async t => {
    const ui = await mount(t);
    await act(async () => [...document.querySelectorAll('.tone-shortcuts button')].find(button => button.textContent === 'Confident').click());
    assert.equal(ui.requests[0].tone, 'confident');
    assert.equal(ui.requests[0].action, 'improve');
    assert.equal(document.querySelector('.tone-shortcuts button').disabled, true);
    await act(async () => ui.requests[0].resolve('They are here.'));
    assert.equal(ui.draft(), 'They is here.');
});

test('draft goals persist, invalidate old reviews and reach the next model request', async t => {
    const ui = await mount(t);
    assert.equal(document.querySelector('[aria-label="Writing goal audience"]').value, 'general');
    await ui.click('Review writing');
    assert.equal(document.querySelector('[aria-label="Writing goal audience"]').disabled, true);
    await act(async () => ui.requests[0].resolve('They are here.'));
    await act(async () => {
        const audience = document.querySelector('[aria-label="Writing goal audience"]');
        audience.value = 'customers';
        audience.dispatchEvent(new window.Event('change', { bubbles: true }));
        const formality = document.querySelector('[aria-label="Writing goal formality"]');
        formality.value = 'formal';
        formality.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    assert.equal(ui.button('Apply to document'), undefined);
    assert.deepEqual(ui.saved().goals, { audience: 'customers', formality: 'formal' });
    assert.equal(ui.requests.length, 1, 'Changing goals does not automatically send a document');
    await ui.click('Improve clarity');
    assert.deepEqual(ui.requests[1].writingGoals, { audience: 'customers', formality: 'formal' });
});

test('export snapshots the accepted draft rather than a pending or completed suggestion', async t => {
    const exports = [];
    const pendingExport = deferred();
    const ui = await mount(t, 'Café 😀\r\nOriginal text.', {
        exportText(snapshot) { exports.push(snapshot); return pendingExport.promise; }
    });
    await ui.click('Review writing');
    await act(async () => ui.requests[0].resolve('Changed suggestion.'));
    await act(async () => ui.button('Export .txt').click());
    assert.equal(exports.length, 1);
    assert.equal(exports[0].text, 'Café 😀\r\nOriginal text.');
    assert.equal(exports[0].title, 'My draft');
    assert.equal(ui.button('Exporting…').disabled, true);
    await ui.type('A newer draft.');
    await act(async () => pendingExport.resolve({ canceled: false, fileName: 'My draft.txt' }));
    assert.match(document.body.textContent, /Exported document snapshot/);
    assert.equal(ui.draft(), 'A newer draft.');
    assert.equal(exports[0].text.includes('Original text.'), true);
    assert.equal(ui.externalReplacements, 0);
});

test('export cancellation and write failures keep the document intact', async t => {
    let attempts = 0;
    const ui = await mount(t, 'Keep this draft.', {
        async exportText() {
            if (++attempts === 1) return { canceled: true };
            throw new Error('Permission denied writing file');
        }
    });
    await ui.click('Export .txt');
    assert.match(document.body.textContent, /Export cancelled/);
    await ui.click('Export .txt');
    assert.match(document.body.textContent, /Permission denied/);
    assert.equal(ui.draft(), 'Keep this draft.');
    assert.equal(ui.button('Export .txt').disabled, false);
});
