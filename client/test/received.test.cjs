const assert = require('node:assert/strict');
const test = require('node:test');

const {resolveReceivedLimit, trimReceived} = require('../src/received.js');

test('uses the queue size reported by the server', () => {
    assert.equal(resolveReceivedLimit(50, 100), 50);
    assert.equal(resolveReceivedLimit('25', 100), 25);
    assert.equal(resolveReceivedLimit(1, 100), 1);
});

test('falls back when the server reports no usable queue size', () => {
    assert.equal(resolveReceivedLimit(undefined, 100), 100);
    assert.equal(resolveReceivedLimit(null, 100), 100);
    assert.equal(resolveReceivedLimit(0, 100), 100);
    assert.equal(resolveReceivedLimit(-1, 100), 100);
    assert.equal(resolveReceivedLimit('nonsense', 100), 100);
});

test('drops the oldest messages once the list exceeds the limit', () => {
    const received = [{id: 5}, {id: 4}, {id: 3}, {id: 2}, {id: 1}];

    assert.equal(trimReceived(received, 3), received);
    assert.deepEqual(received.map(item => item.id), [5, 4, 3]);
});

test('leaves a list that fits untouched', () => {
    const received = [{id: 2}, {id: 1}];

    trimReceived(received, 2);

    assert.deepEqual(received.map(item => item.id), [2, 1]);
});
