import assert from 'node:assert/strict';
import { errorCode, errorMessage, toError } from '../../src/errors.js';

export function testAThrownNonErrorReadsAsTheFallback(): void {
  assert.equal(errorMessage({ code: 1 }), 'Unknown error');
  assert.equal(errorMessage(Object.create(null)), 'Unknown error');
  assert.equal(errorMessage(Symbol('x'), 'gone'), 'gone');
  assert.equal(errorMessage('plain'), 'plain');
  assert.equal(errorMessage(7), '7');
  assert.equal(errorMessage(Object.assign(new Error('x'), { message: '' })), 'Unknown error');
  assert.equal(errorCode(Object.assign(new Error('x'), { code: 'EEXIST' })), 'EEXIST');
  assert.equal(errorCode({ code: 'EEXIST' }), undefined);
  const own = new Error('kept');
  assert.equal(toError(own), own, 'an Error passes through with its own stack');
  const wrapped = toError({ code: 1 });
  assert.equal(wrapped.message, 'Unknown error');
  assert.deepEqual(wrapped.cause, { code: 1 }, 'the thrown value is kept on cause');
  assert.equal(toError('plain').message, 'plain');
}
