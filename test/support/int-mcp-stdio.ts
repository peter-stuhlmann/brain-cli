import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A small MCP server that is started as a program and speaks JSON-RPC over stdin and stdout.
 * Its tools tell what the program got: `pid` its process id, `env` an environment variable
 * (argument `name`), `args` its command line arguments. With HANG set it never answers.
 */
const STDIO_SERVER = `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const tools = ['pid', 'env', 'args'].map((name) => ({ name, inputSchema: { type: 'object' } }));
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (process.env.HANG || message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  const text = (value) => reply({ content: [{ type: 'text', text: String(value) }] });
  const params = message.params ?? {};
  if (message.method === 'initialize') reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stdio', version: '1' } });
  else if (message.method === 'tools/list') reply({ tools });
  else if (message.method === 'tools/call' && params.name === 'pid') text(process.pid);
  else if (message.method === 'tools/call' && params.name === 'env') text(process.env[params.arguments.name] ?? '(unset)');
  else if (message.method === 'tools/call' && params.name === 'args') text(JSON.stringify(process.argv.slice(2)));
  else send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

/** Writes the server into `dir` and returns its file. */
export function writeStdioServer(dir: string): string {
  const file = join(dir, 'stdio-server.mjs');
  writeFileSync(file, STDIO_SERVER);
  return file;
}

/** True while a process of that id runs. */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
