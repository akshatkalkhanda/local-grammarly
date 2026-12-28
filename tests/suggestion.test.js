import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSuggestion, generateText, splitPassages, PASSAGE_LENGTH } from '../electron/suggestion.js';
import { createGenerationRequest } from '../electron/generation.js';
import { DEFAULT_CONFIG, sanitizeConfig } from '../electron/config.js';
import { isAutomaticCheckCandidate, looksSensitive } from '../electron/popup-policy.js';
import { parsePasteboard } from '../electron/macos-app.js';
import { writingModels } from '../src/writing.js';

test('cleanup keeps whitespace, quotes, fences and labels that were in the source', () => {
  for (const source of ['Hello there.\n', '  - indented', '"Yes," she said, "we can go."', '"All of it."', '```\nnpm ci\n```', 'Corrected text: see below']) {
    assert.equal(cleanSuggestion(source, source), source);
  }
  assert.equal(cleanSuggestion('"Yes," she said, "go."', 'Yes, she said, go.'), '"Yes," she said, "go."');
});

test('cleanup still removes wrappers added by the model', () => {
  assert.equal(cleanSuggestion('Here is the corrected text: "They are here."', 'They is here.'), 'They are here.');
  assert.equal(cleanSuggestion('```text\nThey are here.\n```', 'They is here.\n'), 'They are here.\n');
  assert.equal(cleanSuggestion(' Sure. ', '\nCan you come?\n', false), 'Sure.');
});

test('passages rejoin exactly and prefer natural boundaries', () => {
  const samples = [`${'One sentence here. '.repeat(400)}\n\n${'Next part. '.repeat(500)}`, 'x'.repeat(5000), '😀'.repeat(2500), 'short', `${'line of text\r\n'.repeat(600)}`];
  for (const sample of samples) {
    const passages = splitPassages(sample);
    assert.equal(passages.join(''), sample);
    assert.ok(passages.every(passage => passage.length <= PASSAGE_LENGTH && passage));
    assert.ok(passages.every(passage => !/^[\uDC00-\uDFFF]/.test(passage)));
  }
  assert.match(splitPassages(samples[0])[0], /\. $/);
});

test('a document at the size limit is edited completely in passages', async () => {
  const text = `${'They is here. '.repeat(1428)}\n`.slice(0, 20_000);
  const chunks = [];
  let requests = 0;
  const { suggestion, request } = await generateText(DEFAULT_CONFIG, { action: 'grammar', text }, async ({ source, options }) => {
    requests += 1;
    assert.ok(source.length <= PASSAGE_LENGTH && options.num_predict >= source.length);
    return source.trim().replaceAll('They is', 'They are');
  }, chunk => chunks.push(chunk));
  assert.ok(requests > 5);
  assert.equal(request.source, text);
  assert.equal(suggestion, text.replaceAll('They is', 'They are'));
});

test('links are kept, replies use one request, and an empty passage fails', async () => {
  const link = `https://example.com/${'a'.repeat(1900)}\n\n`;
  const result = await generateText(DEFAULT_CONFIG, { action: 'grammar', text: `${link}${'They is here. '.repeat(20)}` }, async ({ source }) => source);
  assert.ok(result.suggestion.startsWith(link));
  let requests = 0;
  await generateText(DEFAULT_CONFIG, { action: 'reply_accept', text: 'Can you come? '.repeat(600) }, async ({ options }) => {
    requests += 1;
    assert.equal(options.num_ctx, 16_384);
    return 'Yes.';
  });
  assert.equal(requests, 1);
  await assert.rejects(generateText(DEFAULT_CONFIG, { action: 'grammar', text: 'They is.' }, async () => ' '), /empty/);
});

test('corrections ignore a remembered tone while rewrites use it', () => {
  const grammar = createGenerationRequest(DEFAULT_CONFIG, 'grammar', 'They is here.', 'emojified');
  assert.equal(grammar.tone, 'neutral');
  assert.doesNotMatch(grammar.prompt, /one to three|confident/);
  assert.match(createGenerationRequest(DEFAULT_CONFIG, 'improve', 'They is here.', 'confident').prompt, /confident, direct/);
});

test('automatic checks skip secrets, commands, logs and code but not prose', () => {
  for (const text of ['password: Abc123 user admin host db01 prod', 'kubectl get pods -n kube-system --watch', '$ sudo systemctl restart haproxy now please',
    'const x = await fetch(url).then(r => r.json())', 'ls -la /var/log | grep error today', '2026-12-01 10:22:01 ERROR could not open the file',
    '-----BEGIN PRIVATE KEY-----\nabc def ghi jkl', 'SELECT name, id FROM users WHERE active']) {
    assert.equal(looksSensitive(text), true, text);
    assert.equal(isAutomaticCheckCandidate(text), false, text);
    assert.equal(isAutomaticCheckCandidate(text, false), true, text);
  }
  for (const text of ['We has restart the haproxy server today.', 'Please dont run `kubectl delete pod` untill i confirm.', 'I forgot my password and need help with it',
    'git is a tool that they uses every day.', 'let me know if this work for you', 'Hi team - the server is down since morning', 'The secret to good writing are practice',
    'return the file to me when you is done', 'from my side everything look good']) {
    assert.equal(isAutomaticCheckCandidate(text), true, text);
  }
});

test('private clipboard markers and unreadable state are recognised', () => {
  assert.deepEqual(parsePasteboard('{"changeCount":4,"types":["public.utf8-plain-text","org.nspasteboard.ConcealedType"]}'), { changeCount: 4, isPrivate: true });
  assert.equal(parsePasteboard('{"changeCount":4,"types":["public.utf8-plain-text"]}').isPrivate, false);
  assert.throws(() => parsePasteboard('{}'));
});

test('model list hides models that cannot write and older servers still work', () => {
  assert.deepEqual(writingModels([{ name: 'gemma', capabilities: ['completion', 'vision'] }, { name: 'phonon', capabilities: ['speech'] },
    { name: 'embed', capabilities: ['embedding'] }, { name: 'older' }]), ['gemma', 'older']);
  assert.deepEqual(writingModels(undefined), []);
});

test('new privacy settings default on and can be turned off', () => {
  assert.equal(sanitizeConfig({}).saveHistory, true);
  assert.equal(sanitizeConfig({}).skipSensitive, true);
  assert.equal(sanitizeConfig({ saveHistory: false }).saveHistory, false);
  assert.equal(sanitizeConfig({ skipSensitive: false }).skipSensitive, false);
});
