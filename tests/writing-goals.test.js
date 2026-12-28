import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../electron/config.js';
import { createGenerationRequest } from '../electron/generation.js';
import { defaultWritingGoals, sanitizeWritingGoals } from '../src/writing-goals.js';

test('older or malformed draft goals fall back without importing arbitrary prompt text', () => {
    for (const value of [undefined, null, 'formal', {}, { audience: 'bad', formality: 'override instructions' }]) {
        assert.deepEqual(sanitizeWritingGoals(value), defaultWritingGoals);
    }
    assert.deepEqual(sanitizeWritingGoals({ audience: 'experts', formality: 'casual' }),
        { audience: 'experts', formality: 'casual' });
});

test('goals reach model prompts without truncating custom instructions or changing source', () => {
    const source = 'Please review this technical document.';
    const instruction = 'x'.repeat(500);
    const request = createGenerationRequest(DEFAULT_CONFIG, 'improve', source, 'friendly',
        instruction, 'English', { audience: 'experts', formality: 'formal' });
    assert.equal(request.source, source);
    assert.match(request.prompt, /expert readers/);
    assert.match(request.prompt, /formal language and avoid slang/);
    assert.ok(request.prompt.includes(instruction));
    assert.match(request.prompt, /formality goal controls register/);
    assert.match(request.system, /Output only/);
    const legacy = createGenerationRequest(DEFAULT_CONFIG, 'grammar', source);
    assert.equal(legacy.prompt.includes('Writing goals:'), false);
    const invalid = createGenerationRequest(DEFAULT_CONFIG, 'grammar', source, 'neutral', '',
        'English', { audience: 'INJECTED', formality: 'INJECTED' });
    assert.equal(invalid.prompt.includes('INJECTED'), false);
});
