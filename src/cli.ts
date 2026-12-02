#!/usr/bin/env node
/* v8 ignore file -- @preserve the program entry runs only as a process of its own (dist/cli.js); everything it does is in main(), which the tests run in-process */
import { main } from './main.js';
import { exitOnSignals } from './signals.js';

exitOnSignals();
const code = await main(process.argv.slice(2));
// Everything written to stdout leaves the process before it ends.
process.stdout.write('', () => process.exit(code));
