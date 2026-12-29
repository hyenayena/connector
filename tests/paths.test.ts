import assert from 'node:assert/strict';
import {test} from 'node:test';
import {editableIn, isInside, literal, userDecides} from '../src/paths.js';

test('literal and isInside', () => {
	assert.equal(literal('/'), undefined);
	assert.equal(literal('/nope/nowhere'), undefined);
	assert.equal(literal('/tmp/../tmp'), '/tmp');
	assert.equal(isInside('/w/p/a.ts', ['/w/p']), true);
	assert.equal(isInside('/w/pp/a.ts', ['/w/p']), false);
	assert.equal(isInside('/w/p/../q/a.ts', ['/w/p']), false);
});

test('a path a rules file asks about is left to the user in every mode', () => {
	const asks = userDecides({askRead: ['/app/secret.txt'], askWrite: ['/app/deploy']}, '/app');
	assert.equal(asks({toolName: 'Edit', path: '/app/deploy/x.sh', input: {}}), true);
	assert.equal(asks({toolName: 'Edit', path: 'deploy/x.sh', input: {}}), true);
	assert.equal(asks({toolName: 'Edit', path: '/app/src/x.ts', input: {}}), false);
	assert.equal(asks({toolName: 'Bash', input: {command: 'cat ./secret.txt'}}), true);
	assert.equal(asks({toolName: 'Bash', input: {command: 'ls'}}), false);
	const editable = editableIn(['/app'], ['/app/deploy']);
	assert.equal(editable('/app/src/x.ts'), true);
	assert.equal(editable('/app/deploy/x.sh'), false);
	assert.equal(editable('/etc/passwd'), false);
});
