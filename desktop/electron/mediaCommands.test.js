'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sendMediaCommand } = require('./mediaCommands');

test('tray and media-key actions reach the renderer player', () => {
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
  for (const command of ['toggle', 'next', 'previous']) assert.equal(sendMediaCommand(win, command), true);
  assert.deepEqual(sent, ['toggle', 'next', 'previous'].map((command) => ['media-command', command]));
});

test('unknown commands and destroyed windows are ignored', () => {
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
  assert.equal(sendMediaCommand(win, 'execute arbitrary script'), false);
  assert.equal(sendMediaCommand({ isDestroyed: () => true }, 'next'), false);
  assert.deepEqual(sent, []);
});
