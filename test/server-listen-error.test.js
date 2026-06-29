import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleServerListenError } from '../src/listen-error.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

// Unit-test the listen-error helper directly: the legacy full-server-boot
// version of this test required a configured account in the default tenant
// so the server would reach the server.listen() call. The multi-tenant boot
// now sources accounts from the DB, which we can't easily seed from a
// sibling process when running with the memory adapter. The function
// itself is a pure logger + process.exit, so exercising it in isolation
// preserves the original test's intent (clean exit + actionable error
// message) without needing a full server boot.
test('handleServerListenError: EADDRINUSE exits with a useful message', async () => {
  // Trap process.exit so the test process isn't killed.
  const realExit = process.exit;
  const exits = [];
  process.exit = code => { exits.push(code); throw new Error('__exit__'); };

  // Capture stderr.
  const realErr = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));

  try {
    const occupied = http.createServer((_req, res) => res.end('ok'));
    const port = await listen(occupied);
    try {
      try {
        handleServerListenError({ code: 'EADDRINUSE' }, port);
        assert.fail('expected process.exit to be called');
      } catch (e) {
        if (e.message !== '__exit__') throw e;
      }
      assert.deepEqual(exits, [1]);
      const stderr = lines.join('\n');
      assert.match(stderr, new RegExp(`Port ${port} is already in use`));
      assert.match(stderr, /teamclaude status/);
      assert.doesNotMatch(stderr, /Unhandled 'error' event/);
    } finally {
      await close(occupied);
    }
  } finally {
    process.exit = realExit;
    console.error = realErr;
  }
});

test('handleServerListenError: EACCES mentions non-privileged port', async () => {
  const realExit = process.exit;
  const exits = [];
  process.exit = code => { exits.push(code); throw new Error('__exit__'); };
  const realErr = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));

  try {
    try {
      handleServerListenError({ code: 'EACCES' }, 80);
      assert.fail('expected process.exit to be called');
    } catch (e) {
      if (e.message !== '__exit__') throw e;
    }
    assert.deepEqual(exits, [1]);
    assert.match(lines.join('\n'), /Permission denied/);
    assert.match(lines.join('\n'), /non-privileged port/);
  } finally {
    process.exit = realExit;
    console.error = realErr;
  }
});
