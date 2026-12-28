const { app, BrowserWindow, clipboard, dialog, globalShortcut, Menu, systemPreferences } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const folder = process.env.AI_EDITOR_SMOKE_DIR;
  assert.ok(folder && path.basename(folder).startsWith('ai-editor-native-smoke-'), 'Run via npm run test:electron');
  app.setPath('appData', folder);
  app.setPath('userData', folder);
  // Isolate the smoke app from the user's clipboard, permissions and shortcuts.
  let clipboardText = 'Disposable smoke text';
  clipboard.readText = () => clipboardText;
  globalShortcut.register = () => true;
  systemPreferences.isTrustedAccessibilityClient = () => true;
  let modelRequests = 0;
  let responseText = 'Thanks for the invitation, but I cannot make it.';
  let trayTemplate;
  const buildMenu = Menu.buildFromTemplate;
  Menu.buildFromTemplate = template => {
    if (template.some(item => item.label === 'Open assistant for clipboard')) trayTemplate = template;
    return buildMenu.call(Menu, template);
  };
  let lastModelBody;
  let cancelExport = false;
  let lastSaveOptions;
  const exportPath = path.join(folder, 'document-export.txt');
  dialog.showSaveDialog = async (_parent, options) => {
    lastSaveOptions = options;
    return cancelExport ? { canceled: true } : { canceled: false, filePath: exportPath };
  };
  global.fetch = async (_url, options) => {
    if (String(_url).endsWith('/api/tags')) {
      return Response.json({ models: [{ name: 'qwen3:1.7b', capabilities: ['completion'] }, { name: 'speech-only', capabilities: ['speech'] }] });
    }
    modelRequests += 1;
    lastModelBody = JSON.parse(options.body);
    const { prompt } = lastModelBody;
    const response = prompt.includes('I has a apple today.') ? 'I have an apple today.'
      : prompt.includes('I would like some help.') ? 'I would like some help.'
      : responseText;
    return new Response(JSON.stringify({ response, done: true }) + '\n', { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
  };
  await import(require('node:url').pathToFileURL(path.join(process.env.AI_EDITOR_SMOKE_APP_ROOT || path.join(__dirname, '..'), 'dist-electron/main.js')).href);
  let window;
  for (let i = 0; i < 100; i++) {
    window = BrowserWindow.getAllWindows()[0];
    if (window && !window.webContents.isLoading()) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(window);
  const run = source => window.webContents.executeJavaScript(source);
  for (let i = 0; i < 100; i++) {
    if (await run('Boolean(window.electronAPI)')) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const config = await run('window.electronAPI.getConfig()');
  assert.deepEqual(trayTemplate.filter(item => typeof item.click === 'function').slice(0, 2).map(item => item.label), ['Open assistant for clipboard', 'Open writing workspace']);
  if (process.env.AI_EDITOR_SMOKE_PHASE === 'read') {
    assert.ok(config.pausedUntil > Date.now());
    assert.equal(config.preferences.tone, 'friendly');
    assert.equal(config.preferences.translationTarget, 'German');
    assert.equal(config.preferences.presetId, 'work');
    assert.equal(config.presets[0].favorite, true);
    assert.deepEqual(config.personalDictionary, ['censhare', 'Akshat']);
    assert.deepEqual(config.excludedApps, ['terminal']);
    window.webContents.send('text-selected', { text: 'Disposable manual selection', selectionId: 102 });
    await new Promise(resolve => setTimeout(resolve, 250));
    await run("document.querySelector('.widget-trigger').click()");
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(await run("document.querySelector('option[value=\"friendly\"]').parentElement.value"), 'friendly');
    assert.equal(await run("document.querySelector('[aria-label=\"Writing preset\"]').value"), 'work');
    console.log('PASS: a fresh Electron process restored pause, exclusions, dictionary, favorite and writing preferences.');
    await run('window.electronAPI.openEditor()');
    let restored;
    for (let i = 0; i < 100; i++) {
      restored = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().endsWith('#editor'));
      if (restored && !restored.webContents.isLoading()
          && await restored.webContents.executeJavaScript('Boolean(document.querySelector(".writing-draft"))')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(await restored.webContents.executeJavaScript('document.querySelector(".writing-draft").value'), 'Thanks for the invitation, but I cannot make it.');
    assert.equal(await restored.webContents.executeJavaScript(`document.querySelector('[aria-label="Writing goal audience"]').value`), 'customers');
    assert.equal(await restored.webContents.executeJavaScript(`document.querySelector('[aria-label="Writing goal formality"]').value`), 'formal');
    console.log('PASS: document text and writing goals survived a fresh Electron process.');
    app.exit(0);
    return;
  }
  config.autoSuggestOnCopy = false;
  config.personalDictionary = ['censhare', 'Akshat'];
  config.excludedApps = ['terminal'];
  config.presets = [{ id: 'work', name: 'Work', instruction: 'Be brief.', favorite: true }];
  await run(`window.electronAPI.saveConfig(${JSON.stringify(config)})`);
  assert.equal(await run('typeof window.electronAPI.checkGrammar'), 'undefined');
  assert.deepEqual(await run("window.electronAPI.getModels('http://localhost:11434')"), ['qwen3:1.7b']);
  assert.equal(await run("window.electronAPI.generate('grammar', 'I has a apple today.')"), 'I have an apple today.');
  assert.equal(await run("window.electronAPI.generate('grammar', 'I would like some help.')"), 'I would like some help.');
  assert.equal(modelRequests, 2, 'Grammar requests must reach the mocked Ollama service');
  for (const text of ['Please help', 'Please help me', 'https://example.com']) {
    clipboardText = text;
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(window.isVisible(), false, `Unexpected popup for ${text}`);
  }
  console.log('PASS: grammar IPC used the mocked Ollama service; the retired offline API is absent; short phrases and URLs stayed quiet.');
  await run("window.electronAPI.setPause('15m')");
  clipboardText = 'New disposable copy while paused';
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(window.isVisible(), false);
  await run("window.electronAPI.savePreferences({ tone: 'friendly', translationTarget: 'German', presetId: 'work' })");
  // Save the earlier stale Settings snapshot. Runtime controls must survive.
  await run(`window.electronAPI.saveConfig(${JSON.stringify(config)})`);
  const current = await run('window.electronAPI.getConfig()');
  assert.ok(current.pausedUntil > Date.now());
  assert.equal(current.preferences.tone, 'friendly');
  assert.equal(current.preferences.presetId, 'work');
  assert.deepEqual(current.personalDictionary, ['censhare', 'Akshat']);
  const saved = JSON.parse(await fs.readFile(path.join(folder, 'AI Editor/settings.json'), 'utf8'));
  assert.deepEqual(saved, current);
  await run("window.electronAPI.setPause('resume')");
  window.webContents.send('text-selected', { text: 'Can you join tomorrow?', selectionId: 101 });
  await new Promise(resolve => setTimeout(resolve, 250));
  await run("document.querySelector('.widget-trigger').click()");
  await new Promise(resolve => setTimeout(resolve, 250));
  await run("document.querySelector('.writing-options').open = true");
  assert.equal(await run("Boolean(document.querySelector('[aria-label=\"Reply intent\"]'))"), true);
  assert.equal(await run("getComputedStyle(document.querySelector('.widget-header')).getPropertyValue('-webkit-app-region')"), 'drag');
  assert.equal(await run("Boolean([...document.querySelectorAll('button')].find(b => b.textContent.includes('★ Work')))"), true);
  if (process.env.AI_EDITOR_SMOKE_CAPTURE_DIR) await fs.writeFile(path.join(process.env.AI_EDITOR_SMOKE_CAPTURE_DIR, 'popup.png'), (await window.webContents.capturePage()).toPNG());
  await run("[...document.querySelectorAll('button')].find(b => b.textContent === 'Draft reply').click()");
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.equal(await run("document.querySelector('.clean-preview')?.textContent"), 'Thanks for the invitation, but I cannot make it.');
  assert.equal(await run("[...document.querySelectorAll('button')].some(b => b.textContent.includes('Replace text'))"), false);
  window.showInactive();
  await new Promise(resolve => setTimeout(resolve, 200));
  await fs.writeFile(path.join(folder, 'preview.png'), (await window.webContents.capturePage()).toPNG());
  console.log('PASS: real Electron IPC, stale-settings preservation, pause/resume, preferences, disk save, favorite UI, drag-region CSS, streamed reply and copy-only review.');
  responseText = 'This is a corrected passage for a realistic popup layout check. It should be immediately readable without stepping through individual edits. The assistant shows the complete revision first and keeps copying or replacing it a deliberate action. The original selection must still match before any paste.\n\nA second paragraph verifies that line breaks remain visible and that the popup grows to fit a normal passage.';
  window.webContents.send('text-selected', { text: 'We has a meeting tomorow.', selectionId: 103 });
  await new Promise(resolve => setTimeout(resolve, 200));
  await run("document.querySelector('.widget-trigger').click()");
  await run("[...document.querySelectorAll('button')].find(b => b.textContent.includes('Correct')).click()");
  for (let i = 0; i < 100; i++) {
    if (await run('Boolean(document.querySelector(".clean-preview")) && !document.querySelector(".primary-button")?.disabled')) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(await run('document.querySelector(".clean-preview").textContent'), responseText);
  assert.equal(await run('Boolean(document.querySelector(".change-card, .edit-navigation"))'), false);
  window.showInactive();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await run('document.querySelector(".clean-preview").scrollHeight <= document.querySelector(".clean-preview").clientHeight + 1'), true);
  assert.equal(await run('document.querySelector(".suggestion-actions").getBoundingClientRect().bottom <= innerHeight'), true);
  if (process.env.AI_EDITOR_SMOKE_CAPTURE_DIR) await fs.writeFile(path.join(process.env.AI_EDITOR_SMOKE_CAPTURE_DIR, 'popup-review.png'), (await window.webContents.capturePage()).toPNG());
  responseText = 'Thanks for the invitation, but I cannot make it.';
  await run("window.electronAPI.setPause('15m')");
  // Exercise the same renderer used by the Settings window, without user data.
  await run("window.location.hash = '#settings'");
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(await run("Boolean(document.querySelector('.settings-sidebar'))"), true);
  await run("[...document.querySelectorAll('.settings-nav')].find(b => b.textContent === 'Privacy').click()");
  assert.equal(await run("document.querySelector('h1').textContent"), 'Privacy');
  assert.equal(await run("document.querySelector('[name=excludedApps]').closest('section').hidden"), false);
  window.setSize(920, 740);
  window.showInactive();
  await new Promise(resolve => setTimeout(resolve, 200));
  if (process.env.AI_EDITOR_SMOKE_CAPTURE_DIR) await fs.writeFile(path.join(process.env.AI_EDITOR_SMOKE_CAPTURE_DIR, 'settings.png'), (await window.webContents.capturePage()).toPNG());
  console.log('PASS: updated popup disclosure and Settings navigation rendered in Electron.');
  await run('window.electronAPI.openEditor()');
  let editor;
  for (let i = 0; i < 100; i++) {
    editor = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().endsWith('#editor'));
    if (editor && !editor.webContents.isLoading()) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(editor, 'Workspace opens through the production IPC');
  const edit = source => editor.webContents.executeJavaScript(source);
  for (let i = 0; i < 100; i++) {
    if (await edit('Boolean(document.querySelector(".writing-draft"))')) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await edit(`(() => {
    const input = document.querySelector('.writing-draft');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Thank you for asking me but I can not attend.');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise(resolve => setTimeout(resolve, 150));
  await edit(`(() => {
    document.querySelector('.writing-goals').open = true;
    const audience = document.querySelector('[aria-label="Writing goal audience"]');
    audience.value = 'customers';
    audience.dispatchEvent(new Event('change', { bubbles: true }));
    const formality = document.querySelector('[aria-label="Writing goal formality"]');
    formality.value = 'formal';
    formality.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await new Promise(resolve => setTimeout(resolve, 100));
  await edit("[...document.querySelectorAll('button')].find(b => b.textContent.includes('Review writing')).click()");
  for (let i = 0; i < 100; i++) {
    if (await edit('Boolean(document.querySelector(".writing-apply"))')) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(await edit("document.querySelector('.writing-draft').value"), 'Thank you for asking me but I can not attend.');
  assert.equal(await edit("document.querySelector('.writing-apply').disabled"), false);
  assert.equal(await edit('document.querySelector(".writing-individual-review").open'), false);
  assert.equal(await edit('Boolean(document.querySelector(".edit-navigation"))'), false);
  assert.match(lastModelBody.prompt, /Write for customers/);
  assert.match(lastModelBody.prompt, /formal language and avoid slang/);
  const originalDraft = await edit("document.querySelector('.writing-draft').value");
  const exported = await edit('window.electronAPI.exportText({ title: "Smoke 😀", text: document.querySelector(".writing-draft").value })');
  assert.equal(exported.canceled, false);
  assert.equal(await fs.readFile(exportPath, 'utf8'), originalDraft);
  assert.ok(lastSaveOptions.defaultPath.endsWith('Smoke 😀.txt'));
  assert.equal(await run('window.electronAPI.exportText({ text: "wrong window" }).then(() => false, () => true)'), true);
  cancelExport = true;
  assert.equal((await edit('window.electronAPI.exportText({ text: "must not overwrite" })')).canceled, true);
  assert.equal(await fs.readFile(exportPath, 'utf8'), originalDraft);
  cancelExport = false;
  console.log('PASS: writing goals reached the actual model request; native export wrote the accepted draft and cancellation left it intact.');
  await new Promise(resolve => setTimeout(resolve, 250));
  editor.showInactive();
  if (process.env.AI_EDITOR_SMOKE_CAPTURE_DIR) await fs.writeFile(path.join(process.env.AI_EDITOR_SMOKE_CAPTURE_DIR, 'workspace.png'), (await editor.webContents.capturePage()).toPNG());
  editor.setSize(760, 660);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await edit('document.querySelector(".writing-workspace").scrollWidth <= document.querySelector(".writing-workspace").clientWidth'), true);
  if (process.env.AI_EDITOR_SMOKE_CAPTURE_DIR) await fs.writeFile(path.join(process.env.AI_EDITOR_SMOKE_CAPTURE_DIR, 'workspace-compact.png'), (await editor.webContents.capturePage()).toPNG());
  await edit("document.querySelector('.writing-apply').click()");
  assert.equal(await edit("document.querySelector('.writing-draft').value"), 'Thanks for the invitation, but I cannot make it.');
  console.log('PASS: writing workspace opens, streams model output, preserves the draft until Apply, and applies reviewed edits.');
  app.exit(0);
})().catch(error => { console.error(error); app.exit(1); });
