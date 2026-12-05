#!/usr/bin/env node
import { main } from '../src/cli.mjs';
import { nodeSupportWarning } from '../src/node-support.mjs';
import { printError } from '../src/terminal-text.mjs';

// stderr, so it never mixes into `pikelet mcp`'s protocol stream on stdout.
const nodeWarning = process.env.PIKELET_NO_NODE_WARNING ? null : nodeSupportWarning();
if (nodeWarning) console.error(nodeWarning);

main(process.argv).catch((error) => {
  const code = Number.isInteger(error?.exitCode) ? error.exitCode : 2;
  printError(error?.message || String(error));
  // Exit on our own rather than through process.exit(): on Node 26,
  // process.exit() can deadlock against a background V8 compile that is
  // waiting for a GC. The unref'd timer forces the exit only if something
  // still holds the event loop open.
  process.exitCode = code;
  setTimeout(() => process.exit(code), 1000).unref();
});
