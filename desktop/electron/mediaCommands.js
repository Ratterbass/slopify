'use strict';

const COMMANDS = new Set(['toggle', 'next', 'previous']);

function sendMediaCommand(win, command) {
  if (!COMMANDS.has(command) || !win || win.isDestroyed()) return false;
  win.webContents.send('media-command', command);
  return true;
}

module.exports = { sendMediaCommand };
