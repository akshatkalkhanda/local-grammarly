import test from 'node:test';
import assert from 'node:assert/strict';
import { applyReviewChanges, createReviewChanges } from '../src/grammar-review.js';

test('review cards isolate changes and compose only accepted source ranges', () => {
    const source = 'I has a apple today.';
    const target = 'I have an apple today.';
    const changes = createReviewChanges(source, target);
    assert.deepEqual(changes.map(({ original, replacement }) => [original, replacement]),
        [['has', 'have'], ['a', 'an']]);
    assert.equal(applyReviewChanges(source, changes), source);
    assert.equal(applyReviewChanges(source, changes, [changes[1].id]), 'I has an apple today.');
    assert.equal(applyReviewChanges(source, changes, new Set(changes.map(c => c.id))), target);
    assert.deepEqual(createReviewChanges(source, source), []);
});

test('insertions, deletions, punctuation, emoji and exact whitespace survive review', () => {
    const examples = [
        ['', 'Hello!'], ['Hello!', ''], ['Hello world', 'Hello, world!'],
        ['This is is good.', 'This is good.'], ['One\tword\nnext  line', 'One word\nnext line'],
        ['😀 I has a apple.\r\n', '😀 I have an apple.\r\n'],
        ['a 😀 thing', 'a 🐈 thing'], ['a e\u0301 word', 'a é word'],
        ['Keep <b>this</b> & that.', 'Keep <b>this</b> and that.']
    ];
    for (const [source, target] of examples) {
        const changes = createReviewChanges(source, target);
        assert.equal(applyReviewChanges(source, changes, changes.map(c => c.id)), target);
        assert.deepEqual(JSON.parse(JSON.stringify(changes)), changes);
        for (const change of changes) {
            assert.equal(source.slice(change.start, change.end), change.original);
        }
    }
    const source = '😀 I has a apple.';
    const [first] = createReviewChanges(source, '😀 I have an apple.');
    assert.equal(first.start, source.indexOf('has'));
});

test('large passages use bounded review diff and preserve the common edges', () => {
    const source = `Opening. ${'old words '.repeat(3000)} Closing.`;
    const target = `Opening. ${'new prose '.repeat(3000)} Closing.`;
    const changes = createReviewChanges(source, target);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].start, 'Opening. '.length);
    assert.equal(applyReviewChanges(source, changes, changes.map(c => c.id)), target);
});

test('stale, overlapping, malformed and unknown review choices fail closed', () => {
    const source = 'One two three.';
    const changes = createReviewChanges(source, 'One four three.');
    assert.throws(() => applyReviewChanges('One six three.', changes, [changes[0].id]), /matches/);
    assert.throws(() => applyReviewChanges(source, changes, ['missing']), /unknown/);
    const overlap = { ...changes[0], id: 'other' };
    assert.throws(() => applyReviewChanges(source, [...changes, overlap], []), /Overlapping/);
    assert.throws(() => applyReviewChanges(source, [changes[0], changes[0]], []), /matches/);
    assert.throws(() => applyReviewChanges(source, [{ ...changes[0], end: 100 }], []), /matches/);
    assert.throws(() => applyReviewChanges('😀', [
        { id: 'split', start: 1, end: 2, original: '\uDE00', replacement: '' }
    ], ['split']), /matches/);
    assert.throws(() => createReviewChanges(null, source), TypeError);
});

test('composing every change reconstructs randomized small passages', () => {
    let seed = 101;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
    const tokens = ['cat', 'dog', ' ', '\n', ',', '.', '😀', 'é'];
    const passage = () => Array.from({ length: random() % 30 },
        () => tokens[random() % tokens.length]).join('');
    for (let i = 0; i < 200; i += 1) {
        const source = passage();
        const target = passage();
        const changes = createReviewChanges(source, target);
        assert.equal(applyReviewChanges(source, changes, changes.map(c => c.id)), target);
    }
});
