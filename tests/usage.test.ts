import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resultUsage, TurnMeter} from '../src/usage.js';

const zero = {calls: 1, input: 0, cacheWrite: 0, cacheRead: 0, output: 0};
const turn = (m: TurnMeter, updates: Record<string, unknown>[], result: unknown = {}) => {
	m.begin();
	for (const u of updates) m.update(u);
	return m.end(result);
};

test('calls told one by one are added up', () => {
	const u = {sessionUpdate: 'token_usage', usage: {inputTokens: 100, cachedReadTokens: 60, outputTokens: 5}};
	assert.deepEqual(turn(new TurnMeter(), [u, u]), {calls: 2, input: 80, cacheWrite: 0, cacheRead: 120, output: 10});
});

test('a total of the session counts by what a turn added; one that began anew counts whole', () => {
	const m = new TurnMeter();
	const total = (inputTokens: number, outputTokens: number) => ({sessionUpdate: 'usage_update', used: 1, cumulativeUsage: {inputTokens, outputTokens}});
	assert.deepEqual(turn(m, [total(100, 10)]), {...zero, input: 100, output: 10});
	assert.deepEqual(turn(m, [total(120, 11), total(150, 15)]), {...zero, input: 50, output: 5});
	assert.deepEqual(turn(m, [total(30, 3)]), {...zero, input: 30, output: 3});
	assert.equal(turn(m, []), undefined);
});

test('the answer itself: the old field and gemini\'s own', () => {
	assert.deepEqual(resultUsage({usage: {inputTokens: 7, outputTokens: 2}}), {...zero, input: 7, output: 2});
	assert.deepEqual(resultUsage({_meta: {quota: {token_count: {input_tokens: 9, output_tokens: 4}}}}), {...zero, input: 9, output: 4});
	for (const bad of [undefined, null, 'x', {}, {usage: {inputTokens: -1, outputTokens: 'x'}}, {_meta: []}]) assert.equal(resultUsage(bad), undefined);
});

test('a CLI that tells nothing counts by the growth of its context, marked as about', () => {
	const m = new TurnMeter();
	const context = (used: number) => ({sessionUpdate: 'usage_update', used});
	assert.deepEqual(turn(m, [context(100), context(250)]), {...zero, input: 250, about: true});
	assert.deepEqual(turn(m, [context(300)]), {...zero, input: 50, about: true});
	assert.deepEqual(turn(m, [context(40)]), {...zero, input: 40, about: true}, 'summed up');
});
