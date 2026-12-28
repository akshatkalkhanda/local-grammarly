import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { transformWithOxc } from 'vite';

// Use the production components, transformed with the project's existing compiler.
const compiled = new Map();
async function componentModule(url) {
  if (compiled.has(url.href)) return compiled.get(url.href);
  let { code } = await transformWithOxc(await readFile(url, 'utf8'), url.pathname, { jsx: { runtime: 'classic' } });
  const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)];
  for (const match of imports) {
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
  const result = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  compiled.set(url.href, result);
  return result;
}
const { default: Widget } = await import(await componentModule(new URL('../src/components/FloatingWidget.jsx', import.meta.url)));
const { default: Settings } = await import(await componentModule(new URL('../src/components/MainConfigUI.jsx', import.meta.url)));
const { default: App } = await import(await componentModule(new URL('../src/App.jsx', import.meta.url)));
const config = { url: 'http://localhost:11434', model: 'missing-model', systemPrompt: 'Edit text.' };

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function mount(t, Component = Widget, props = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const requests = [];
  let selection;
  let cancels = 0;
  let hides = 0;
  const api = {
    ready() {},
    onTextSelected(callback) { selection = callback; return () => {}; },
    cancelGeneration() { cancels += 1; },
    hideWidget() { hides += 1; },
    generateStream(_action, _text, _tone, _instruction, _target, onChunk) {
      const request = { ...deferred(), onChunk, action: _action, target: _target, tone: _tone, instruction: _instruction };
      requests.push(request);
      return request.promise;
    },
    getModels: async () => ['installed-model'],
    getHistory: async () => [],
    ...props.api
  };
  window.electronAPI = api;
  const root = createRoot(document.getElementById('root'));
  await act(async () => root.render(React.createElement(Component, { config, setConfig() {}, ...props })));
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); delete globalThis.window; delete globalThis.document; });
  const button = (label) => [...document.querySelectorAll('button')].find(element => element.textContent.includes(label));
  return {
    requests, button, get cancels() { return cancels; }, get hides() { return hides; },
    async select(text, localCheck) { await act(async () => selection({ text, selectionId: requests.length + 1, localCheck })); },
    async expand() { await act(async () => document.querySelector('.widget-trigger').click()); },
    async click(label) { assert.ok(button(label), `Missing button: ${label}`); await act(async () => button(label).click()); }
  };
}

test('changing selection discards old chunks and final responses while a new request runs', async (t) => {
  const ui = await mount(t);
  await ui.select('First selection'); await ui.expand(); await ui.click('Correct');
  const old = ui.requests[0];
  await ui.select('Second selection'); await ui.expand(); await ui.click('Correct');
  const current = ui.requests[1];
  await act(async () => { old.onChunk('STALE'); old.resolve('STALE'); });
  assert.equal(document.body.textContent.includes('STALE'), false);
  assert.ok(ui.button('Cancel generation'));
  await act(async () => { current.onChunk('Current answer'); current.resolve('Current answer'); });
  assert.ok(document.querySelector('.diff-container').textContent.includes('Current')); 
  assert.equal(ui.button('Replace text').disabled, false);
});

test('automatic grammar checking starts on copy and still requires review before replacement', async (t) => {
  const ui = await mount(t, Widget, { config: { ...config, autoSuggestOnCopy: true } });
  await ui.select('They is here.');
  assert.equal(ui.requests.length, 1);
  assert.ok(document.body.textContent.includes('Checking grammar'));
  assert.ok(document.querySelector('[aria-label="Dismiss suggestion"]'));
  assert.ok(ui.button('Cancel generation'));
  await act(async () => ui.requests[0].resolve('They are here.'));
  assert.equal(ui.button('Replace text').disabled, false);
});

test('old offline payloads are ignored and automatic corrections use Ollama', async t => {
  const ui = await mount(t, Widget, { config: { ...config, autoSuggestOnCopy: true } });
  await ui.select('I has a apple today.', { suggestion: 'OLD OFFLINE RESULT' });
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0].action, 'grammar');
  assert.equal(document.body.textContent.includes('OLD OFFLINE RESULT'), false);
  await act(async () => ui.requests[0].resolve('I have an apple today.'));
  assert.equal(ui.button('Replace text').disabled, false);
});

test('the suggestion panel can be dismissed without applying a change', async (t) => {
  const ui = await mount(t);
  await ui.select('They is here.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('They are here.'));
  await act(async () => document.querySelector('[aria-label="Dismiss suggestion"]').click());
  assert.equal(ui.hides, 1);
  assert.equal(document.querySelector('.widget-shell'), null);
});

test('automatic grammar checking can be disabled', async (t) => {
  const ui = await mount(t, Widget, { config: { ...config, autoSuggestOnCopy: false } });
  await ui.select('They is here.');
  assert.equal(ui.requests.length, 0);
  assert.ok(document.querySelector('.widget-trigger'));
});

test('failed replacement keeps the suggestion available and explains manual paste', async (t) => {
  const ui = await mount(t, Widget, { api: { replaceText: async () => ({ ok: false, message: 'Selection changed. Paste manually.' }) } });
  await ui.select('They is here.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('They are here.'));
  await ui.click('Replace text');
  assert.ok(document.body.textContent.includes('Selection changed. Paste manually.'));
  assert.ok(ui.button('Replace text'));
});

test('Replace sends the text and selection ID used for the suggestion', async (t) => {
  let request;
  const ui = await mount(t, Widget, { api: { replaceText: async (value) => { request = value; return { ok: true }; } } });
  await ui.select('They is here.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('They are here.'));
  await ui.click('Replace text');
  assert.deepEqual(request, { suggestion: 'They are here.', original: 'They is here.', selectionId: 1 });
});

test('Cancel clears partial output and permits another request immediately', async (t) => {
  const ui = await mount(t);
  await ui.select('Please edit'); await ui.expand(); await ui.click('Correct');
  const request = ui.requests[0];
  await act(async () => request.onChunk('Partial'));
  assert.equal(ui.button('Replace text').disabled, true);
  await ui.click('Cancel generation');
  assert.ok(ui.cancels >= 2);
  assert.equal(document.body.textContent.includes('Partial'), false);
  await ui.click('Improve');
  await act(async () => request.reject(new Error('old request cancelled')));
  assert.ok(ui.button('Cancel generation'));
  assert.equal(document.body.textContent.includes('old request cancelled'), false);
  await act(async () => ui.requests[1].resolve('New answer'));
});

test('a stream error removes partial text instead of allowing replacement', async (t) => {
  const ui = await mount(t);
  await ui.select('Please edit'); await ui.expand(); await ui.click('Correct');
  await act(async () => { ui.requests[0].onChunk('Partial'); });
  await act(async () => { ui.requests[0].reject(new Error('output limit')); });
  assert.equal(document.body.textContent.includes('Partial'), false);
  assert.equal(ui.button('Replace text'), undefined);
  assert.ok(document.body.textContent.includes('output limit'));
});

test('overlong selections are explicitly blocked instead of silently truncated', async (t) => {
  const ui = await mount(t);
  await ui.select('a'.repeat(20_001)); await ui.expand();
  assert.equal(ui.button('Correct').disabled, true);
  assert.ok(document.body.textContent.includes('20,000'));
  assert.equal(ui.requests.length, 0);
});

test('Settings shows a missing saved model and blocks saving the misleading selection', async (t) => {
  const ui = await mount(t, Settings);
  await act(async () => document.querySelector('[title="Refresh models"]').click());
  const select = document.querySelector('select[name="model"]');
  assert.equal(select.value, 'missing-model');
  assert.match(select.selectedOptions[0].textContent, /not installed/);
  assert.equal(ui.button('Save settings').disabled, true);
});

test('a late model lookup does not overwrite a newer result', async (t) => {
  const lookups = [];
  await mount(t, Settings, { api: { getModels() { const request = deferred(); lookups.push(request); return request.promise; } } });
  const refresh = async () => act(async () => document.querySelector('[title="Refresh models"]').click());
  await refresh(); await refresh();
  await act(async () => lookups[1].resolve(['new-model']));
  await act(async () => lookups[0].resolve(['stale-model']));
  assert.ok(document.querySelector('option[value="new-model"]'));
  assert.equal(document.querySelector('option[value="stale-model"]'), null);
});

test('Settings displays and saves app and website exclusions', async (t) => {
  let saved;
  const settings = { ...config, excludedApps: ['terminal', 'iterm2'], excludedWebsites: ['example.com'] };
  const ui = await mount(t, Settings, {
    config: settings,
    api: { saveConfig: async (value) => { saved = value; return value; } }
  });
  assert.equal(document.querySelector('[name="excludedApps"]').value, 'terminal\niterm2');
  assert.equal(document.querySelector('[name="excludedWebsites"]').value, 'example.com');
  await ui.click('Save settings');
  assert.deepEqual(saved.excludedApps, ['terminal', 'iterm2']);
  assert.deepEqual(saved.excludedWebsites, ['example.com']);
  assert.match(document.body.textContent, /Saved securely/);
});

test('Restore defaults clears both exclusion lists', async (t) => {
  let reset;
  const ui = await mount(t, Settings, { setConfig: value => { reset = value; } });
  await ui.click('Restore defaults');
  assert.deepEqual(reset.excludedApps, []);
  assert.deepEqual(reset.excludedWebsites, []);
});


test('Normal is the default and Emojified is sent to generation when selected', async (t) => {
  const ui = await mount(t);
  await ui.select('We finished the release.'); await ui.expand();
  const select = [...document.querySelectorAll('select')].find(element => element.querySelector('option[value="emojified"]'));
  assert.equal(select.value, 'neutral');
  assert.equal(select.selectedOptions[0].textContent, 'Normal');
  await act(async () => {
    select.value = 'emojified';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await ui.click('Improve');
  assert.equal(ui.requests[0].tone, 'emojified');
  await act(async () => ui.requests[0].resolve('We finished the release! 🎉'));
  assert.ok(document.body.textContent.includes('Emojified ✨'));
  assert.equal(ui.button('Replace text').disabled, false);
});


test('a saved preset fills instructions without generating until a writing action is chosen', async (t) => {
  const preset = { id: 'work', name: 'Friendly work message', instruction: 'Be warm and brief.' };
  const ui = await mount(t, Widget, { config: { ...config, presets: [preset] } });
  await ui.select('Please check the release.'); await ui.expand();
  const picker = document.querySelector('[aria-label="Writing preset"]');
  await act(async () => {
    picker.value = 'work';
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.equal(document.querySelector('[aria-label="Custom writing instruction"]').value, preset.instruction);
  assert.equal(ui.requests.length, 0);
  await ui.click('Improve');
  assert.equal(ui.requests[0].instruction, preset.instruction);
  await act(async () => ui.requests[0].resolve('Please check the release when you can.'));
  await act(async () => document.querySelector('[aria-label="Back to writing actions"]').click());
  const reset = document.querySelector('[aria-label="Writing preset"]');
  await act(async () => {
    reset.value = '';
    reset.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.equal(document.querySelector('[aria-label="Custom writing instruction"]').value, '');
});

test('Settings adds, removes and saves presets', async (t) => {
  let saved;
  function StatefulSettings() {
    const [value, setValue] = React.useState({ ...config, presets: [{ id: 'work', name: 'Work', instruction: 'Be brief.' }] });
    return React.createElement(Settings, { config: value, setConfig: setValue });
  }
  const ui = await mount(t, StatefulSettings, { api: { saveConfig: async value => { saved = value; return value; } } });
  await ui.click('Add preset');
  assert.ok(document.querySelector('[aria-label="Preset 2 name"]'));
  await act(async () => document.querySelector('[aria-label="Remove preset 2"]').click());
  assert.equal(document.querySelector('[aria-label="Preset 2 name"]'), null);
  await ui.click('Save settings');
  assert.deepEqual(saved.presets, [{ id: 'work', name: 'Work', instruction: 'Be brief.' }]);
});


test('settings waits for disk-backed config instead of exposing writable defaults', async t => {
  const loading = deferred();
  await mount(t, App, { api: { getConfig: () => loading.promise, onConfigUpdated: () => () => {} } });
  await act(async () => {
    window.location.hash = '#settings';
    window.dispatchEvent(new window.Event('hashchange'));
  });
  assert.match(document.body.textContent, /Loading saved settings/);
  assert.equal(document.querySelector('[name="excludedApps"]'), null);
  await act(async () => loading.resolve({ ...config, excludedApps: ['iterm2'], excludedWebsites: ['example.com'] }));
  assert.equal(document.querySelector('[name="excludedApps"]').value, 'iterm2');
  assert.equal(document.querySelector('[name="excludedWebsites"]').value, 'example.com');
});


async function selectOption(label, value) {
  await act(async () => {
    const select = document.querySelector(`[aria-label="${label}"]`);
    assert.ok(select, `Missing ${label}`);
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

test('quick replies use the chosen intent and offer Copy without replacing the incoming message', async t => {
  const ui = await mount(t);
  await ui.select('Can we meet tomorrow?'); await ui.expand();
  await selectOption('Reply intent', 'reply_decline');
  await ui.click('Draft reply');
  assert.equal(ui.requests[0].action, 'reply_decline');
  await act(async () => ui.requests[0].resolve('Thanks for inviting me, but I cannot make it.'));
  assert.ok(ui.button('Copy'));
  assert.equal(ui.button('Replace text'), undefined);
  assert.ok(document.querySelector('.clean-preview'));
});

test('Before and After preview do not change what is sent to Replace', async t => {
  let replacement;
  const ui = await mount(t, Widget, { api: { replaceText: async value => { replacement = value; return { ok: true }; } } });
  await ui.select('They is here.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('They are here.'));
  await ui.click('Before');
  assert.equal(document.querySelector('.clean-preview').textContent, 'They is here.');
  await ui.click('After');
  assert.equal(document.querySelector('.clean-preview').textContent, 'They are here.');
  await ui.click('Changes');
  assert.ok(document.querySelector('.diff-removed'));
  await ui.click('Before'); await ui.click('Replace text');
  assert.equal(replacement.suggestion, 'They are here.');
});

test('favorites generate with their own instructions and persist selection', async t => {
  const patches = [];
  const ui = await mount(t, Widget, { config: { ...config, presets: [{ id: 'work', name: 'Work', instruction: 'Be brief.', favorite: true }] }, api: { savePreferences: async patch => patches.push(patch) } });
  await ui.select('Please review this.'); await ui.expand(); await ui.click('★ Work');
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0].instruction, 'Be brief.');
  assert.equal(ui.requests[0].action, 'improve');
  assert.deepEqual(patches, [{ presetId: 'work' }]);
  await act(async () => ui.requests[0].resolve('Please review.'));
});

test('remembered tone, language and preset initialize the next widget session', async t => {
  const ui = await mount(t, Widget, { config: { ...config, preferences: { tone: 'emojified', translationTarget: 'German', presetId: 'work' }, presets: [{ id: 'work', name: 'Work', instruction: 'Be brief.' }] } });
  await ui.select('Hello there'); await ui.expand(); await ui.click('Translate');
  assert.equal(ui.requests[0].tone, 'emojified');
  assert.equal(ui.requests[0].target, 'German');
  assert.equal(ui.requests[0].instruction, 'Be brief.');
  await act(async () => ui.requests[0].resolve('Hallo! 👋'));
});

test('pause control calls the main process and shows saved status', async t => {
  const durations = [];
  const ui = await mount(t, Widget, { api: { setPause: async duration => { durations.push(duration); return { pausedUntil: duration === 'resume' ? 0 : Date.now() + 900_000 }; } } });
  await ui.select('Hello'); await ui.expand();
  await selectOption('Pause assistant', '15m');
  assert.match(document.body.textContent, /Paused until/);
  await selectOption('Pause assistant', 'resume');
  assert.match(document.body.textContent, /Automatic popups active/);
  assert.deepEqual(durations, ['15m', 'resume']);
});

test('runtime pause and preference broadcasts preserve an unsaved Settings draft', async t => {
  let broadcast;
  const ui = await mount(t, App, { api: { getConfig: async () => ({ ...config, presets: [] }), onConfigUpdated: callback => { broadcast = callback; return () => {}; } } });
  await act(async () => { window.location.hash = '#settings'; window.dispatchEvent(new window.Event('hashchange')); });
  await ui.click('Add preset');
  assert.ok(document.querySelector('[aria-label="Preset 1 name"]'));
  await act(async () => broadcast({ ...config, presets: [], pausedUntil: Date.now() + 900_000, preferences: { tone: 'friendly' } }));
  assert.ok(document.querySelector('[aria-label="Preset 1 name"]'));
  assert.match(document.body.textContent, /Paused until/);
});

test('switching Settings categories preserves an unsaved preset change for saving', async t => {
  let saved;
  function StatefulSettings() {
    const [value, setValue] = React.useState({ ...config, presets: [{ id: 'work', name: 'Work', instruction: 'Be brief.' }] });
    return React.createElement(Settings, { config: value, setConfig: setValue });
  }
  const ui = await mount(t, StatefulSettings, { api: { saveConfig: async value => { saved = value; return value; } } });
  const navigate = async name => act(async () => [...document.querySelectorAll('.settings-nav')].find(button => button.textContent === name).click());
  await navigate('Writing');
  await act(async () => document.querySelector('[aria-label="Remove preset 1"]').click());
  await navigate('Privacy');
  assert.equal(document.querySelector('[name="excludedApps"]').closest('section').hidden, false);
  await navigate('Writing');
  assert.equal(document.querySelector('[aria-label="Preset 1 name"]'), null);
  await ui.click('Save settings');
  assert.deepEqual(saved.presets, []);
});

test('popup shows the complete suggestion first and replacement retains the exact original', async t => {
  let replacement;
  const ui = await mount(t, Widget, { api: {
    replaceText: async request => { replacement = request; return { ok: true }; }
  } });
  await ui.select('I has a apple today.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('I have an apple today.'));
  assert.equal(document.querySelector('.clean-preview').textContent, 'I have an apple today.');
  assert.equal(document.querySelector('.change-card'), null);
  assert.equal(document.querySelector('.edit-navigation'), null);
  await ui.click('Replace text');
  assert.deepEqual(replacement, { suggestion: 'I have an apple today.', original: 'I has a apple today.', selectionId: 1 });
});

test('unchanged popup suggestions disable replacement and a new rewrite enables it', async t => {
  const ui = await mount(t);
  await ui.select('I have an apple today.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('I have an apple today.'));
  assert.equal(ui.button('Replace text').disabled, true);
  await ui.click('Improve');
  assert.equal(ui.requests[1].action, 'improve');
  await act(async () => ui.requests[1].resolve('I enjoy an apple today.'));
  assert.equal(ui.button('Replace text').disabled, false);
});

test('writing workspace route opens without a clipboard selection', async t => {
  const ui = await mount(t, App, { api: {
    getConfig: async () => config,
    onConfigUpdated: () => () => {}
  } });
  await act(async () => {
    window.location.hash = '#editor';
    window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  });
  assert.ok(document.querySelector('.writing-workspace'));
  assert.equal(ui.requests.length, 0);
});

test('popup Before and Changes are optional and do not regenerate the full suggestion', async t => {
  const ui = await mount(t);
  await ui.select('I has a apple today.'); await ui.expand(); await ui.click('Correct');
  await act(async () => ui.requests[0].resolve('I have an apple today.'));
  assert.equal(ui.button('After').getAttribute('aria-pressed'), 'true');
  await ui.click('Before');
  assert.equal(document.querySelector('.clean-preview').textContent, 'I has a apple today.');
  await ui.click('Changes');
  assert.ok(document.querySelector('.diff-added'));
  assert.equal(document.body.textContent.includes('Edit 1 of'), false);
  assert.equal(ui.requests.length, 1);
});

test('popup tone shortcut passes its selected tone in the same model request', async t => {
  const ui = await mount(t);
  await ui.select('Please review this sentence.'); await ui.expand();
  await act(async () => [...document.querySelectorAll('.tone-shortcuts button')].find(button => button.textContent === 'Formal').click());
  assert.equal(ui.requests[0].tone, 'formal');
  assert.equal(ui.requests[0].action, 'improve');
  await act(async () => ui.requests[0].resolve('Please review this statement.'));
  assert.ok(ui.button('Replace text'));
});
