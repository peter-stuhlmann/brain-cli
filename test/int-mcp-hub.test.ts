import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../src/approval.js';
import type { ImageAttachment } from '../src/images.js';
import { describeTarget, expandEnv, isMcpServer, McpError, McpHub, promptArguments, readProjectServers, splitArguments, type HubOptions } from '../src/mcp.js';
import { McpToolError } from '../src/mcp-content.js';
import { removeDir } from './helpers.js';
import { FakeHttpMcp, RpcFailure } from './support/int-mcp-http.js';
import { processRuns, writeStdioServer } from './support/int-mcp-stdio.js';

let workDir: string;
let savedConfigDir: string | undefined;
let fake: FakeHttpMcp;
const hubs: McpHub[] = [];

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-int-mcp-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = join(workDir, 'cfg');
  fake = new FakeHttpMcp();
  await fake.start();
});
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
  await fake.stop();
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await removeDir(workDir);
});

/** Records what is asked, and answers with `denial` (null allows). */
function recordingApprover(denial: string | null = null) {
  const asked: ApprovalRequest[] = [];
  return { asked, approver: { request: async (request: ApprovalRequest) => (asked.push(request), denial) } };
}

function hubFor(options: Partial<HubOptions> = {}): McpHub {
  const hub = new McpHub({ cwd: workDir, approver: recordingApprover().approver, ...options });
  hubs.push(hub);
  return hub;
}

/** Connects a hub to the fake server, as "fake". */
async function connectFake(options: Partial<HubOptions> = {}) {
  const hub = hubFor(options);
  const tools = await hub.connect({ fake: { url: fake.url } });
  return { hub, tools, status: hub.statuses[0]! };
}

/** Calls a tool the way the agent does. */
function run(tools: ToolSet, name: string, input: unknown, extra: Record<string, unknown> = {}): Promise<unknown> {
  const found = tools[name];
  if (!found?.execute) throw new Error(`There is no tool ${name}.`);
  return Promise.resolve(found.execute(input as never, { toolCallId: 'call', messages: [], context: undefined, ...extra }));
}

const PNG = { type: 'image', mimeType: 'image/png', data: 'AAAA' };

describe('tools of a server', () => {
  it('lists them page by page and describes each one', async () => {
    fake.capabilities = { tools: {} };
    fake.instructions = '  Use it well.  ';
    fake.methods['tools/list'] = (params) =>
      params.cursor === 'page2'
        ? { tools: [{ name: 'second', title: 'The second', inputSchema: { type: 'object' } }] }
        : {
            tools: [
              { name: 'first', description: '  Does the first thing  ', inputSchema: { type: 'object', properties: { a: { type: 'string' } } }, annotations: { readOnlyHint: true } },
              { name: 'bare.tool', inputSchema: { type: 'object' } },
            ],
            nextCursor: 'page2',
          };
    const { hub, tools, status } = await connectFake();
    expect(status).toMatchObject({ name: 'fake', source: 'user', target: fake.url, state: 'connected', instructions: 'Use it well.', resources: [], resourceTemplates: [], prompts: [] });
    expect(status.tools).toEqual([
      { name: 'mcp__fake__first', tool: 'first', description: 'Does the first thing', readOnly: true },
      { name: 'mcp__fake__bare_tool', tool: 'bare.tool', description: 'bare.tool', readOnly: false },
      { name: 'mcp__fake__second', tool: 'second', description: 'The second', readOnly: false },
    ]);
    expect(Object.keys(tools)).toEqual(['mcp__fake__first', 'mcp__fake__bare_tool', 'mcp__fake__second']);
    expect(hub.instructions()).toBe('Instructions from the MCP server "fake" for using its tools:\nUse it well.');
  });

  it('stops listing after 500 tools', async () => {
    let page = 0;
    fake.methods['tools/list'] = () => ({ tools: Array.from({ length: 300 }, (_, i) => ({ name: `t${page}_${i}`, inputSchema: { type: 'object' } })), nextCursor: `p${++page}` });
    const { status } = await connectFake();
    expect(status.tools).toHaveLength(500);
    expect(fake.calls.filter((method) => method === 'tools/list')).toHaveLength(2);
  });

  it('asks before each call, and returns the text of the result', async () => {
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }, { name: 'quiet', inputSchema: { type: 'object' } }] });
    fake.methods['tools/call'] = (params) => (params.name === 'quiet' ? { content: [] } : { content: [{ type: 'text', text: JSON.stringify(params.arguments) }] });
    const busy: string[] = [];
    const { asked, approver } = recordingApprover();
    const { tools } = await connectFake({ approver, busy: (label) => busy.push(label) });
    expect(await run(tools, 'mcp__fake__echo', { a: 1 }, { asker: 'helper' })).toBe('{"a":1}');
    // Input that is not an object is sent as no arguments at all.
    expect(await run(tools, 'mcp__fake__echo', undefined)).toBe('{}');
    expect(await run(tools, 'mcp__fake__quiet', {})).toBe('(no output)');
    expect(asked[0]).toEqual({ kind: 'mcp', subject: 'fake/echo', group: 'fake', readOnly: false, asker: 'helper' });
    expect(busy).toEqual(['Calling', 'Calling', 'Calling']);
  });

  it('returns the refusal instead of calling, and refuses everything without an approver', async () => {
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] });
    fake.methods['tools/call'] = () => ({ content: [{ type: 'text', text: 'called' }] });
    const refused = await connectFake({ approver: recordingApprover('No, thanks.').approver });
    expect(await run(refused.tools, 'mcp__fake__echo', {})).toBe('No, thanks.');
    const unattended = hubFor({ approver: undefined });
    const tools = await unattended.connect({ fake: { url: fake.url } });
    expect(await run(tools, 'mcp__fake__echo', {})).toBe('Not allowed: nobody is there to approve calls of MCP tools here.');
    expect(fake.calls).not.toContain('tools/call');
  });

  it('turns a failed call into an error with the message of the server', async () => {
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'fail', inputSchema: { type: 'object' } }, { name: 'mute', inputSchema: { type: 'object' } }] });
    fake.methods['tools/call'] = (params) => ({ content: params.name === 'fail' ? [{ type: 'text', text: 'it broke' }] : [], isError: true });
    const { hub, tools } = await connectFake();
    await expect(run(tools, 'mcp__fake__fail', {})).rejects.toThrow(new McpToolError('it broke'));
    await expect(run(tools, 'mcp__fake__mute', {})).rejects.toThrow('The tool reported an error without a message.');
    await expect(hub.callTool('fake', 'fail', {})).rejects.toBeInstanceOf(McpToolError);
  });

  it('shows the images of a result to the model that made the call, five at most', async () => {
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'shoot', inputSchema: { type: 'object' } }, { name: 'many', inputSchema: { type: 'object' } }] });
    fake.methods['tools/call'] = (params) =>
      params.name === 'many'
        ? { content: Array.from({ length: 6 }, () => PNG) }
        : { content: [{ type: 'text', text: 'Here:' }, PNG, { type: 'resource', resource: { uri: 'shot://2', mimeType: 'image/png', blob: 'AAAA' } }, { type: 'image', mimeType: 'image/tiff', data: 'AAAA' }] };
    const { tools } = await connectFake();
    const shown: string[] = [];
    const showImage = (image: ImageAttachment, why?: string) => (shown.push(`${image.path} ${why}`), `[shown ${image.path}]`);
    expect(await run(tools, 'mcp__fake__shoot', {}, { showImage })).toBe('Here:\n[shown fake/shoot #1]\n[shown shot://2]\n[image image/tiff, not shown]');
    expect(shown).toEqual(['fake/shoot #1 returned', 'shot://2 returned']);
    const many = String(await run(tools, 'mcp__fake__many', {}, { showImage }));
    expect(many.split('\n')).toEqual(['[shown fake/many #1]', '[shown fake/many #2]', '[shown fake/many #3]', '[shown fake/many #4]', '[shown fake/many #5]', '[image image/png, not shown]']);
    // Where the images cannot be handed over, they are named.
    const failing = () => {
      throw new Error('no room');
    };
    expect(await run(tools, 'mcp__fake__shoot', {}, { showImage: failing })).toBe('Here:\n[image image/png, not shown]\n[image/png, 3 B, not shown: shot://2]\n[image image/tiff, not shown]');
  });

  it('is called directly by name, as hooks do', async () => {
    fake.methods['tools/call'] = (params) => ({ content: [{ type: 'text', text: `${params.name} ${JSON.stringify(params.arguments)}` }] });
    const { hub } = await connectFake();
    expect(await hub.callTool('fake', 'anything', { x: 1 })).toBe('anything {"x":1}');
    await expect(hub.callTool('nope', 'x', {})).rejects.toThrow(new McpError('There is no connected MCP server "nope".'));
  });
});

describe('resources of a server', () => {
  const RESOURCES = [
    { uri: 'a://1', name: 'one', title: 'One', description: '  The first  ' },
    { uri: 'a://2', name: 'two', description: '   ' },
  ];
  beforeEach(() => {
    fake.methods['resources/list'] = (params) => (params.cursor ? { resources: [{ uri: 'a://3', name: 'three', mimeType: 'text/plain' }] } : { resources: RESOURCES, nextCursor: 'more' });
    fake.methods['resources/templates/list'] = () => ({ resourceTemplates: [{ uriTemplate: 'a://{id}', name: 'any' }] });
  });

  it('lists them page by page, with the patterns for further ones', async () => {
    const { hub, status, tools } = await connectFake();
    expect(status.resources).toEqual([
      { uri: 'a://1', name: 'One', description: 'The first', mimeType: undefined },
      { uri: 'a://2', name: 'two', description: undefined, mimeType: undefined },
      { uri: 'a://3', name: 'three', description: undefined, mimeType: 'text/plain' },
    ]);
    expect(status.resourceTemplates).toEqual(['a://{id}']);
    expect(hub.hasResources('fake')).toBe(true);
    expect(hub.resourceMentions()).toEqual([
      { mention: 'fake:a://1', hint: 'The first' },
      { mention: 'fake:a://2', hint: 'two' },
      { mention: 'fake:a://3', hint: 'three' },
    ]);
    expect(Object.keys(tools).sort()).toEqual(['list_mcp_resources', 'read_mcp_resource']);
    const listed = await run(tools, 'list_mcp_resources', {});
    expect(listed).toBe(['Server fake:', '  a://1  One · The first', '  a://2  two', '  a://3  three · text/plain', '  a://{id}  (a pattern: fill in the parts in braces)'].join('\n'));
    expect(await run(tools, 'list_mcp_resources', { server: 'fake' })).toBe(listed);
    expect(await run(tools, 'list_mcp_resources', { server: 'other' })).toBe('There is no MCP server "other" with resources. Servers with resources: fake.');
  });

  it('counts a server with only patterns as one with resources', async () => {
    fake.methods['resources/list'] = () => ({ resources: [] });
    const { hub } = await connectFake();
    expect(hub.hasResources('fake')).toBe(true);
    expect(hub.resourceMentions()).toEqual([]);
  });

  it('lists them again for the model, keeping what was known when that fails', async () => {
    const { tools, status } = await connectFake();
    fake.methods['resources/list'] = () => {
      throw new RpcFailure('down for maintenance');
    };
    fake.methods['resources/templates/list'] = () => {
      throw new RpcFailure('down for maintenance');
    };
    expect(await run(tools, 'list_mcp_resources', {})).toContain('a://3  three');
    expect(status.resources).toHaveLength(3);
    fake.methods['resources/list'] = () => ({ resources: [] });
    fake.methods['resources/templates/list'] = () => ({ resourceTemplates: [] });
    expect(await run(tools, 'list_mcp_resources', {})).toBe('Server fake:\n  (nothing)');
  });

  it('reads one for the model after asking, showing its images', async () => {
    fake.methods['resources/read'] = (params) => {
      if (params.uri === 'a://empty') return { contents: [] };
      if (params.uri === 'a://picture') return { contents: [{ uri: 'a://picture', mimeType: 'image/png', blob: 'AAAA' }] };
      return { contents: [{ uri: params.uri, mimeType: 'text/plain', text: `the text of ${params.uri}` }] };
    };
    const busy: string[] = [];
    const { asked, approver } = recordingApprover();
    const { tools } = await connectFake({ approver, busy: (label) => busy.push(label) });
    expect(await run(tools, 'read_mcp_resource', { server: 'fake', uri: 'a://1' }, { asker: 'helper' })).toBe('the text of a://1');
    expect(asked).toEqual([{ kind: 'mcp', subject: 'fake/resources', group: 'fake', readOnly: true, asker: 'helper' }]);
    expect(busy).toEqual(['Reading']);
    expect(await run(tools, 'read_mcp_resource', { server: 'fake', uri: 'a://empty' })).toBe('(the resource is empty)');
    const showImage = (image: ImageAttachment) => `[shown ${image.path}]`;
    expect(await run(tools, 'read_mcp_resource', { server: 'fake', uri: 'a://picture' }, { showImage })).toBe('[shown a://picture]');
    expect(await run(tools, 'read_mcp_resource', { server: 'gone', uri: 'x' })).toBe('There is no MCP server "gone". Servers with resources: fake.');
  });

  it('does not read one the user refuses', async () => {
    fake.methods['resources/read'] = () => ({ contents: [{ uri: 'a://1', text: 'secret' }] });
    const { tools } = await connectFake({ approver: recordingApprover('Denied.').approver });
    expect(await run(tools, 'read_mcp_resource', { server: 'fake', uri: 'a://1' })).toBe('Denied.');
    expect(fake.calls).not.toContain('resources/read');
  });

  it('reads one for a message of the user, with its images, cut off when it is very long', async () => {
    const long = 'x'.repeat(60_001);
    fake.methods['resources/read'] = (params) =>
      params.uri === 'a://long'
        ? { contents: [{ uri: 'a://long', text: long }] }
        : { contents: [{ uri: 'a://p', mimeType: 'image/png', blob: 'AAAA' }, { uri: 'a://t', mimeType: 'image/tiff', blob: 'AAAA' }] };
    const { hub } = await connectFake();
    const read = await hub.readResource('fake', 'a://long');
    expect(read.text).toBe(`${'x'.repeat(60_000)}\n… [cut off after 60000 characters]`);
    expect(await hub.readResource('fake', 'a://images')).toEqual({
      text: '[image a://p: attached to the message]\n[image/tiff, 3 B, not shown: a://t]',
      images: [{ image: { mediaType: 'image/png', data: 'AAAA' }, name: 'a://p' }],
    });
  });

  it('are left out when the server does not list them in time', async () => {
    fake.hanging.add('resources/list');
    const { status, tools } = await connectFake({ timeouts: { list: 200 } });
    expect(status.state).toBe('connected');
    expect(status.resources).toEqual([]);
    expect(status.resourceTemplates).toEqual(['a://{id}']);
    expect(Object.keys(tools)).toContain('list_mcp_resources');
  });

  it('are not offered by a server without them', async () => {
    fake.capabilities = { tools: {} };
    const { hub, tools } = await connectFake();
    expect(hub.hasResources('fake')).toBe(false);
    expect(tools).toEqual({});
  });
});

describe('prompts of a server', () => {
  beforeEach(() => {
    fake.methods['prompts/list'] = (params) =>
      params.cursor
        ? { prompts: [{ name: 'plain' }] }
        : {
            prompts: [
              { name: 'review', description: '  Review a change  ', arguments: [{ name: 'number', required: true }, { name: 'focus', description: 'What to look at', required: false }, { name: 'tone' }] },
              { name: 'titled', title: 'Has a title' },
            ],
            nextCursor: 'next',
          };
  });

  it('lists them page by page', async () => {
    const { hub } = await connectFake();
    expect(hub.prompts()).toEqual([
      {
        command: 'mcp__fake__review',
        name: 'review',
        description: 'Review a change',
        arguments: [
          { name: 'number', description: undefined, required: true },
          { name: 'focus', description: 'What to look at', required: false },
          { name: 'tone', description: undefined, required: false },
        ],
      },
      { command: 'mcp__fake__titled', name: 'titled', description: 'Has a title', arguments: [] },
      { command: 'mcp__fake__plain', name: 'plain', description: undefined, arguments: [] },
    ]);
  });

  it('runs one with the words typed after it', async () => {
    fake.methods['prompts/get'] = (params) => {
      if (params.name === 'plain') return { messages: [] };
      if (params.name === 'titled') return { messages: [{ role: 'user', content: PNG }] };
      return {
        messages: [
          { role: 'user', content: { type: 'text', text: `Review ${JSON.stringify(params.arguments)}` } },
          { role: 'assistant', content: { type: 'text', text: 'I will.' } },
        ],
      };
    };
    const { hub } = await connectFake();
    expect(await hub.runPrompt('mcp__fake__review', ['12', 'tests', 'in', 'a', 'kind', 'way'])).toEqual({
      text: 'Review {"number":"12","focus":"tests","tone":"in a kind way"}\n\n(An answer of the assistant that belongs to this request:)\nI will.',
      images: [],
    });
    expect(await hub.runPrompt('mcp__fake__titled', [])).toEqual({
      text: '[image prompt image 1: attached to the message]',
      images: [{ image: { mediaType: 'image/png', data: 'AAAA' }, name: 'prompt image 1' }],
    });
    await expect(hub.runPrompt('mcp__fake__plain', [])).rejects.toThrow(new McpError('The prompt /mcp__fake__plain is empty.'));
    await expect(hub.runPrompt('mcp__fake__nothing', [])).rejects.toThrow('There is no MCP prompt /mcp__fake__nothing.');
  });

  it('names every argument that is missing', () => {
    const prompt = { command: 'mcp__x__y', name: 'y', arguments: [{ name: 'a', required: true }, { name: 'b', required: true }, { name: 'c', required: false }] };
    expect(() => promptArguments(prompt, [])).toThrow(new McpError('Missing arguments a, b. Usage: /mcp__x__y <a> <b> [c]'));
    expect(() => promptArguments(prompt, ['1'])).toThrow(new McpError('Missing argument b. Usage: /mcp__x__y <a> <b> [c]'));
  });

  it('keeps the name an image of a prompt comes with', async () => {
    fake.methods['prompts/list'] = () => ({ prompts: [{ name: 'logo' }] });
    fake.methods['prompts/get'] = () => ({ messages: [{ role: 'user', content: { type: 'resource', resource: { uri: 'img://logo', mimeType: 'image/png', blob: 'AAAA' } } }] });
    const { hub } = await connectFake();
    expect(await hub.runPrompt('mcp__fake__logo', [])).toEqual({
      text: '[image img://logo: attached to the message]',
      images: [{ image: { mediaType: 'image/png', data: 'AAAA' }, name: 'img://logo' }],
    });
  });

  it('are none when the server cannot list them', async () => {
    fake.methods['prompts/list'] = () => {
      throw new RpcFailure('no prompts here');
    };
    const { status } = await connectFake();
    expect(status).toMatchObject({ state: 'connected', prompts: [] });
  });
});

describe('connecting', () => {
  it('gives up on a server that does not answer in time', async () => {
    fake.hanging.add('initialize');
    const { status } = await connectFake({ timeouts: { connect: 300 } });
    expect(status).toMatchObject({ state: 'failed', error: 'No answer within 0.3 seconds.' });
  });

  it('gives up on a server that does not list its tools in time', async () => {
    fake.hanging.add('tools/list');
    const { status, tools } = await connectFake({ timeouts: { connect: 300 } });
    expect(status).toMatchObject({ state: 'failed', error: 'Listing the tools took too long.' });
    expect(tools).toEqual({});
  });

  it('reports a server that fails to list its tools', async () => {
    fake.methods['tools/list'] = () => {
      throw new RpcFailure('the tool list is broken');
    };
    const { status } = await connectFake();
    expect(status.state).toBe('failed');
    expect(status.error).toContain('the tool list is broken');
  });

  it('uses a server that offers no tools at all, and has no instructions', async () => {
    fake.capabilities = {};
    fake.instructions = '   ';
    const { hub, status, tools } = await connectFake();
    expect(status).toMatchObject({ state: 'connected', tools: [], instructions: undefined });
    expect(tools).toEqual({});
    expect(hub.instructions()).toBeUndefined();
  });

  it('sends the headers with variables filled in, and then asks for no sign-in', async () => {
    const hub = hubFor({ env: { TOKEN: 'secret' } });
    await hub.connect({ fake: { url: fake.url, headers: { Authorization: 'Bearer ${TOKEN}' } } });
    expect(hub.statuses[0]!.state).toBe('connected');
    expect(fake.received[0]!.authorization).toBe('Bearer secret');

    fake.unauthorized = true;
    const status = await hub.reconnect('fake');
    expect(status.state).toBe('failed');
    expect(status.needsSignIn).toBeUndefined();
    expect(status.error).toContain('401');
  });

  it('fills in the address from the environment, and speaks the older SSE transport when told', async () => {
    const hub = hubFor({ env: { FAKE_URL: fake.url } });
    await hub.connect({ fake: { url: 'env:FAKE_URL', type: 'sse' } });
    const [status] = hub.statuses;
    expect(status).toMatchObject({ target: 'env:FAKE_URL', state: 'failed' });
    expect(status!.error).toContain('SSE');
  });

  it('reports a server without a command or an address, and whatever else goes wrong', async () => {
    const hub = hubFor();
    const odd = {
      command: 'node',
      get env(): Record<string, string> {
        throw 'a setting that cannot be read'; // not an Error
      },
    };
    await hub.connect({ nothing: {}, odd });
    expect(hub.statuses.map((status) => [status.name, status.target, status.error])).toEqual([
      ['nothing', '', 'The server needs a "command" or a "url".'],
      ['odd', 'node', 'a setting that cannot be read'],
    ]);
  });

  it('keeps where a server was set up', async () => {
    const hub = hubFor();
    await hub.connect({ fake: { url: fake.url, source: 'project' } });
    expect(hub.statuses[0]!.source).toBe('project');
  });

  it('closes a connection that comes about only after it was given up', async () => {
    fake.slow.set('initialize', 600);
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'late', inputSchema: { type: 'object' } }] });
    const { status, tools } = await connectFake({ timeouts: { connect: 200 } });
    expect(status).toMatchObject({ state: 'failed', error: 'No answer within 0.2 seconds.' });
    await new Promise((done) => setTimeout(done, 900));
    // The late connection was not used: its tools were never asked for.
    expect(fake.calls).toContain('initialize');
    expect(fake.calls).not.toContain('tools/list');
    expect(tools).toEqual({});
  });
});

/** A program that says its process id in `pidFile` and never answers: a server that takes long to start. */
function slowServer(pidFile: string): { command: string; args: string[] } {
  const script = join(workDir, 'slow-server.mjs');
  writeFileSync(script, ["import { writeFileSync } from 'node:fs';", 'writeFileSync(process.argv[2], String(process.pid));', 'process.stdin.resume();'].join('\n'));
  return { command: process.execPath, args: [script, pidFile] };
}

/** The process id `slowServer` says, once it has started. */
async function startedPid(pidFile: string): Promise<number> {
  for (const end = Date.now() + 10_000; !existsSync(pidFile); ) {
    if (Date.now() > end) throw new Error('The server did not start.');
    await new Promise((done) => setTimeout(done, 10));
  }
  return Number(readFileSync(pidFile, 'utf8'));
}

describe('what happens to a server while it connects', () => {
  const pidFile = () => join(workDir, 'server.pid');

  it('a close ends its program at once, not only once connecting is over', async () => {
    const hub = hubFor({ timeouts: { connect: 20_000 } });
    const connecting = hub.connect({ slow: slowServer(pidFile()) });
    const pid = await startedPid(pidFile());
    const started = Date.now();
    await hub.close();
    expect(processRuns(pid)).toBe(false);
    await connecting;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(hub.tools).toEqual({});
    expect(hub.statuses[0]).toMatchObject({ state: 'failed', tools: [] });
  });

  it('one added again under its name replaces it: the first program ends, its tools never come', async () => {
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] });
    const hub = hubFor({ timeouts: { connect: 20_000 } });
    const first = hub.add('one', slowServer(pidFile()));
    const pid = await startedPid(pidFile());
    const second = await hub.add('one', { url: fake.url });
    expect(processRuns(pid)).toBe(false);
    expect((await first).state).toBe('failed');
    expect(second.state).toBe('connected');
    expect(hub.statuses).toEqual([second]);
    expect(Object.keys(hub.tools)).toEqual(['mcp__one__echo']);
  });

  it('switched off while it connects, it stays off', async () => {
    const hub = hubFor({ timeouts: { connect: 20_000 } });
    const connecting = hub.connect({ slow: slowServer(pidFile()) });
    const pid = await startedPid(pidFile());
    await hub.disable('slow');
    expect(processRuns(pid)).toBe(false);
    await connecting;
    expect(hub.statuses[0]).toMatchObject({ state: 'failed', error: 'switched off in this session' });
  });

  it('one that cannot be reached has its program ended right away, not only when the session ends', async () => {
    const hub = hubFor({ timeouts: { connect: 300 } });
    await hub.connect({ slow: slowServer(pidFile()) });
    expect(hub.statuses[0]).toMatchObject({ state: 'failed', error: 'No answer within 0.3 seconds.' });
    expect(processRuns(await startedPid(pidFile()))).toBe(false);
  });
});

describe('the names of the tools', () => {
  const offering = (...names: string[]) => () => ({ tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) });
  const marked = (server: string, tool: string) => `${`mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 55)}_${createHash('sha256').update(JSON.stringify([server, tool])).digest('hex').slice(0, 8)}`;

  it('stay apart where cutting them to 64 characters makes them alike', async () => {
    fake.methods['tools/list'] = offering('get_entity_state', 'get_entity_history');
    const server = 'plugin_claude-code-home-assistant_home-assistant';
    const hub = hubFor();
    const tools = await hub.connect({ [server]: { url: fake.url } });
    const plain = `mcp__${server}__get_entit`;
    expect(plain).toHaveLength(64);
    expect(hub.statuses[0]!.tools.map((info) => [info.name, info.tool])).toEqual([
      [plain, 'get_entity_state'],
      [marked(server, 'get_entity_history'), 'get_entity_history'],
    ]);
    expect(Object.keys(tools).filter((name) => name.startsWith('mcp__'))).toHaveLength(2);
    expect(Object.keys(tools).every((name) => name.length <= 64)).toBe(true);
  });

  it('stay apart for servers whose names are alike once made plain, and switching one off leaves the other', async () => {
    fake.methods['tools/list'] = offering('echo');
    const hub = hubFor();
    await hub.connect({ 'my.db': { url: fake.url } });
    await hub.add('my_db', { url: fake.url });
    const named = () => Object.fromEntries(hub.statuses.map((status) => [status.name, status.tools.map((info) => info.name)]));
    expect(named()).toEqual({ 'my.db': ['mcp__my_db__echo'], my_db: [marked('my_db', 'echo')] });
    await hub.disable('my_db');
    expect(Object.keys(hub.tools).filter((name) => name.startsWith('mcp__'))).toEqual(['mcp__my_db__echo']);
    await hub.disable('my.db');
    expect(hub.tools).toEqual({});
  });

  it('a tool a server lists twice is offered once', async () => {
    fake.methods['tools/list'] = offering('echo', 'echo', 'echo');
    const { status, tools } = await connectFake();
    expect(status.tools.map((info) => info.name)).toEqual(['mcp__fake__echo']);
    expect(Object.keys(tools).filter((name) => name.startsWith('mcp__'))).toEqual(['mcp__fake__echo']);
  });
});

describe('switching servers off and on', () => {
  beforeEach(() => {
    fake.methods['tools/list'] = () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] });
    fake.methods['resources/list'] = () => ({ resources: [{ uri: 'a://1', name: 'one' }] });
  });

  it('takes the tools of a server away and brings them back', async () => {
    const { hub, tools } = await connectFake();
    expect(Object.keys(tools).sort()).toEqual(['list_mcp_resources', 'mcp__fake__echo', 'read_mcp_resource']);
    await hub.disable('fake');
    expect(tools).toEqual({});
    expect(hub.statuses[0]).toMatchObject({ state: 'failed', error: 'switched off in this session', tools: [], resources: [], resourceTemplates: [], prompts: [] });
    expect(hub.prompts()).toEqual([]);
    await expect(hub.callTool('fake', 'echo', {})).rejects.toThrow('There is no connected MCP server "fake".');

    const status = await hub.enable('fake');
    expect(status.state).toBe('connected');
    expect(Object.keys(tools).sort()).toEqual(['list_mcp_resources', 'mcp__fake__echo', 'read_mcp_resource']);
    expect((await hub.reconnect('fake')).state).toBe('connected');
    expect(hub.statuses).toHaveLength(1);
  });

  it('adds one more server', async () => {
    const hub = hubFor();
    const status = await hub.add('fake', { url: fake.url });
    expect(status.state).toBe('connected');
    expect(Object.keys(hub.tools).sort()).toEqual(['list_mcp_resources', 'mcp__fake__echo', 'read_mcp_resource']);
  });

  it('replaces a server that is added again under the same name', async () => {
    const { hub, tools } = await connectFake();
    const status = await hub.add('fake', { command: 'this-program-does-not-exist-anywhere' });
    expect(status.state).toBe('failed');
    expect(tools).toEqual({});
    expect(hub.statuses.map((one) => one.target)).toEqual(['this-program-does-not-exist-anywhere']);
  });

  it('knows no server it was not given', async () => {
    const hub = hubFor();
    const unknown = new McpError('There is no MCP server "ghost".');
    await expect(hub.reconnect('ghost')).rejects.toThrow(unknown);
    await expect(hub.disable('ghost')).rejects.toThrow(unknown);
    await expect(hub.enable('ghost')).rejects.toThrow(unknown);
  });
});

describe('servers that are programs', () => {
  it('starts the program with the environment and arguments, and ends it again', async () => {
    const file = writeStdioServer(workDir);
    const env = { ...process.env, SECRET: 'from-env', NOT_SET: undefined };
    const hub = hubFor({ env, approver: recordingApprover().approver, platform: 'linux' });
    const tools = await hub.connect({ local: { command: process.execPath, args: [file, '${SECRET}', 'plain'], env: { FROM_CONFIG: 'env:SECRET' } } });
    expect(hub.statuses[0]).toMatchObject({ state: 'connected', target: `${process.execPath} ${file} \${SECRET} plain` });
    expect(await run(tools, 'mcp__local__args', {})).toBe('["from-env","plain"]');
    expect(await run(tools, 'mcp__local__env', { name: 'FROM_CONFIG' })).toBe('from-env');
    expect(await run(tools, 'mcp__local__env', { name: 'NOT_SET' })).toBe('(unset)');
    const pid = Number(await run(tools, 'mcp__local__pid', {}));
    expect(processRuns(pid)).toBe(true);
    await hub.close();
    expect(processRuns(pid)).toBe(false);
  });

  it('ends the whole program tree when a server is switched off (Windows)', async () => {
    const file = writeStdioServer(workDir);
    const hub = hubFor({ platform: process.platform });
    const tools = await hub.connect({ local: { command: process.execPath, args: [file] } });
    const pid = Number(await run(tools, 'mcp__local__pid', {}));
    await hub.disable('local');
    expect(processRuns(pid)).toBe(false);
  });

  it('ends a program that never answered', async () => {
    const file = writeStdioServer(workDir);
    const hub = hubFor({ env: { ...process.env, HANG: '1' }, timeouts: { connect: 500 } });
    await hub.connect({ silent: { command: process.execPath, args: [file] } });
    expect(hub.statuses[0]).toMatchObject({ state: 'failed', error: 'No answer within 0.5 seconds.' });
    await hub.close();
  });

  it('reports a program that cannot be started', async () => {
    const hub = hubFor();
    await hub.connect({ ghost: { command: 'this-program-does-not-exist-anywhere' } });
    expect(hub.statuses[0]!.state).toBe('failed');
    await hub.close();
  });
});

describe("a project's .mcp.json", () => {
  const write = (content: string) => writeFileSync(join(workDir, '.mcp.json'), content);

  it('is read with the servers that have the shape of one', () => {
    expect(readProjectServers(workDir)).toBeUndefined();
    const text = JSON.stringify({ mcpServers: { good: { command: 'node', args: ['x'] }, remote: { url: 'https://x', type: 'sse', headers: { A: 'b' } }, bad: { command: 5 }, worse: 'text' } });
    write(text);
    const found = readProjectServers(workDir);
    expect(found?.servers).toEqual({ good: { command: 'node', args: ['x'] }, remote: { url: 'https://x', type: 'sse', headers: { A: 'b' } } });
    expect(found?.file).toBe(join(workDir, '.mcp.json'));
    expect(found?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('counts as none when it lists nothing usable or cannot be read', () => {
    for (const content of ['{ not json', 'null', '{}', '{"mcpServers": []}', '{"mcpServers": {}}', '{"mcpServers": {"x": {"args": "one"}}}']) {
      write(content);
      expect(readProjectServers(workDir)).toBeUndefined();
    }
  });

  it('checks each setting of a server', () => {
    expect(isMcpServer({})).toBe(true);
    expect(isMcpServer({ command: 'a', args: ['b'], env: { C: 'd' }, url: 'https://e', headers: { F: 'g' }, type: 'http' })).toBe(true);
    for (const bad of [null, [], 'x', { command: 1 }, { args: [1] }, { args: 'a' }, { env: { A: 1 } }, { env: [] }, { url: true }, { headers: { A: null } }, { type: 'websocket' }]) {
      expect(isMcpServer(bad)).toBe(false);
    }
  });
});

describe('MCP helpers', () => {
  it('reads variables from the environment of the process by default', () => {
    process.env.BRAIN_INT_MCP_VALUE = 'here';
    try {
      expect(expandEnv('${BRAIN_INT_MCP_VALUE}/x')).toBe('here/x');
      expect(expandEnv('env:BRAIN_INT_MCP_MISSING')).toBe('');
      expect(expandEnv('${BRAIN_INT_MCP_MISSING}x')).toBe('x');
    } finally {
      delete process.env.BRAIN_INT_MCP_VALUE;
    }
  });

  it('keeps quoted words together, even empty ones', () => {
    expect(splitArguments(`a "" 'b c' d`)).toEqual(['a', '', 'b c', 'd']);
  });

  it('describes where a server is', () => {
    expect(describeTarget({ url: 'https://x/mcp', command: 'ignored' })).toBe('https://x/mcp');
    expect(describeTarget({ command: 'npx', args: ['-y', 'server'] })).toBe('npx -y server');
    expect(describeTarget({ args: ['alone'] })).toBe('alone');
  });
});
