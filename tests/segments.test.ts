import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {callSegments, MAX_UNFOLDED, pendingOf, segmentsOf, SegmentStore, settled, takesOver, viewOf, type SegmentState, type SegmentTurn} from '../src/segments.js';
import {noopLog} from '../src/testing.js';

const chat = (n: number, text: (i: number) => string = i => `said ${i}`) => {
	const turns: SegmentTurn[] = Array.from({length: n}, (_, i) => ({uuid: `u${i + 1}`, text: `ask ${i + 1}`, tokens: 1000, out: false}));
	let state: SegmentState | undefined;
	const run = (action: string, ...parts: Record<string, unknown>[]) => {
		const r = callSegments({action, ...(parts.length > 0 && {parts})}, {
			source: {turns: () => turns, text: uuids => uuids.map(u => text(Number(u.slice(1)))).join('\n')},
			state,
			save: s => (state = s),
		});
		return {text: r.content[0]!.text, error: r.isError === true};
	};
	const view = () => viewOf(segmentsOf(turns, state?.marks ?? []));
	return {turns, run, view, state: () => state};
};

test('a chat is divided in order; what has a name is listed without its messages', () => {
	const c = chat(5);
	assert.match(c.run('list').text, /^1-5 · \(no name\) · open · ~5k tokens · the chat is here\n {4}1\. ask 1\n/);
	const {text} = c.run('split', {from: 1, title: 'The "door"'}, {from: 4, title: 'Window'});
	assert.equal(text, '1-3 · "The \'door\'" · open · ~3k tokens\n4-5 · "Window" · open · ~2k tokens · the chat is here');
	assert.match(c.run('list', {from: 4}).text, /"Window".*\n {4}4\. ask 4\n {4}5\. ask 5$/);
	c.run('split', {from: 2, title: 'Lock'});
	assert.deepEqual(segmentsOf(c.turns, c.state()!.marks).map(s => [s.from, s.to, s.title]), [[1, 1, "The 'door'"], [2, 3, 'Lock'], [4, 5, 'Window']]);
});

test('a folded segment leaves a line, a deleted one nothing', () => {
	const c = chat(6);
	c.run('split', {from: 1, title: 'A'}, {from: 3, title: 'B'}, {from: 5, title: 'C'});
	assert.equal(c.run('fold', {from: 1, summary: 'the key is under the mat'}).error, false);
	// Numbers move when something was erased, so a segment is erased by its name too.
	assert.match(c.run('delete', {from: 3}).text, /3-4 "B"; give that title/);
	assert.equal(c.run('delete', {from: 3, title: 'A'}).error, true);
	assert.equal(c.run('delete', {from: 3, title: 'B'}).error, false);
	const {hidden, gone, stubs} = c.view();
	assert.deepEqual([...gone], ['u3', 'u4']);
	assert.deepEqual(settled(c.state()!, gone).marks.map(m => m.at), ['u1', 'u5']);
	assert.deepEqual([...hidden], ['u1', 'u2', 'u3', 'u4']);
	assert.equal(stubs.length, 1);
	assert.match(stubs[0]!.text, /messages 1-2 "A"\. the key is under the mat .*unfold from 1/);
	assert.deepEqual(pendingOf(c.turns, hidden), {leaves: 4000, returns: 0});
	assert.match(c.run('list').text, /1-2 · "A" · folded, leaves the context with a later message/);
	assert.match(c.run('list').text, /3-4 · \(no name\) · deleted/);
	assert.equal(c.run('unfold', {from: 3}).error, true);
});

test('what cannot be done is refused as a whole', () => {
	const c = chat(4);
	c.run('split', {from: 3, title: 'Now'});
	assert.match(c.run('fold', {from: 3}).text, /The chat is in the segment 3-4 "Now" now/);
	assert.match(c.run('fold', {from: 1}).text, /has no name/);
	assert.match(c.run('fold', {from: 2, title: 'x'}).text, /No segment starts at message 2\. They start at: 1, 3/);
	assert.match(c.run('split', {from: 9, title: 'x'}).text, /no message 9/);
	assert.match(c.run('fold', {from: 1, title: 'x'}, {from: 3}).text, /The chat is in/);
	assert.equal(c.state()!.marks.length, 1);
	assert.equal(c.run('fold').error, true);
	assert.equal(c.run('burn', {from: 1}).error, true);
	assert.equal(callSegments({action: 'fold', parts: [{from: '1'}]}, {source: {turns: () => c.turns, text: () => ''}, state: undefined, save: () => assert.fail()}).isError, true);
	c.run('fold', {from: 1, title: 'Old'});
	assert.match(c.run('split', {from: 2, title: 'x'}).text, /unfold it first/);
});

test('unfold: nothing to read while it has not left, its text after, all of a long one with the next message', () => {
	const c = chat(4, i => (i === 1 ? 'x'.repeat(MAX_UNFOLDED + 5) : `said ${i}`));
	c.run('split', {from: 1, title: 'Long'}, {from: 2, title: 'Short'}, {from: 3, title: 'Now'});
	c.run('fold', {from: 1}, {from: 2});
	assert.match(c.run('unfold', {from: 2}).text, /had not left your context/);
	c.run('fold', {from: 2});
	for (const t of c.turns.slice(0, 2)) t.out = true;
	assert.equal(c.run('unfold', {from: 2}).text, '[Unfolded segment 2 "Short"]\nsaid 2');
	assert.equal(c.state()!.force, undefined);
	assert.match(c.run('unfold', {from: 1}).text, /cut here/);
	assert.equal(c.state()!.force, true);
	assert.deepEqual(pendingOf(c.turns, c.view().hidden), {leaves: 0, returns: 2000});
});

test('changes wait for a cold cache, for half of the context or for little room', () => {
	const p = {force: false, cold: false, leaves: 10_000, context: 100_000};
	assert.equal(takesOver(p), false);
	assert.equal(takesOver({...p, cold: true}), true);
	assert.equal(takesOver({...p, force: true}), true);
	assert.equal(takesOver({...p, leaves: 50_000}), true);
	assert.equal(takesOver({...p, limit: 110_000}), true);
	assert.equal(takesOver({...p, leaves: 0, limit: 110_000}), false);
});

test('the segments of a chat are kept, moved and copied', () => {
	const s = new SegmentStore(path.join(mkdtempSync(path.join(tmpdir(), 'segments-')), 'segments'), noopLog);
	assert.equal(s.read('a'), undefined);
	s.carry('a', 'b', false);
	const state: SegmentState = {marks: [{at: 'u1', title: 'A', state: 'folded'}], force: true};
	s.write('a', state);
	s.carry('a', 'b', true);
	s.carry('a', 'c', false);
	assert.equal(s.read('a'), undefined);
	assert.deepEqual([s.read('b'), s.read('c')], [state, state]);
	assert.throws(() => s.read('../a') ?? s.write('../a', state), /Invalid session id/);
});
