import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStreamCodec } from '@smithy/eventstream-codec';
import { fromUtf8, toUtf8 } from '@smithy/util-utf8';
import type { ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, CallLock, type AgentOptions } from '../src/agent.js';
import { loadAgents, parseAgentFile, parseFrontmatter } from '../src/agents.js';
import { Approver, DENIED } from '../src/approval.js';
import { awsConfigRegion, resolveProfile } from '../src/config.js';
import { mergeHooks } from '../src/hooks.js';
import { PasteFilter } from '../src/input.js';
import { McpHub, promptArguments, promptUsage, splitArguments, type McpPromptInfo } from '../src/mcp.js';
import { attachMentions } from '../src/mentions.js';
import { isProjectTrusted, readProjectHooks, trustProject } from '../src/project.js';
import { cacheMarker } from '../src/providers.js';
import { planSandbox } from '../src/sandbox.js';
import { suggestFor } from '../src/repl.js';
import { type ChatRequestBody, FakeModel, partsOf, removeDir, runBrain, silentTerminal } from './helpers.js';

const model = new FakeModel();
let workDir: string;
const configDir = () => join(workDir, '.brain-config');
const brain = (args: string[], stdin?: string, env?: Record<string, string>) => runBrain(workDir, args, stdin, env);
const endpoint = () => ['--base-url', model.baseURL, '--model', 'm'];
const toolResults = () => model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const toolNames = (request: { body: ChatRequestBody }) => request.body.tools!.map((t) => t.function.name);
const never = () => new AbortController().signal;

/** The smallest valid PNG: one transparent pixel. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

function localAgent(options: Partial<AgentOptions> = {}) {
  const { term, logs, spinners } = silentTerminal();
  const profile = resolveProfile({ profiles: {} }, { baseURL: model.baseURL, model: 'm' }, {});
  const approver = new Approver(term, { yes: true });
  const agent = new Agent(profile, { term, approver, cwd: workDir, maxSteps: 20, tools: true, ...options });
  return { agent, approver, logs, spinners, text: () => logs.join('\n') };
}

function writeConfig(config: object): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ profiles: {}, ...config }));
}

let savedConfigDir: string | undefined;
beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-parity-'));
  savedConfigDir = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir();
  await model.start();
});
afterEach(async () => {
  process.env.BRAIN_CONFIG_DIR = savedConfigDir;
  await model.stop();
  await removeDir(workDir);
});

// ---------------------------------------------------------------------------------------------

/** The parts of a Bedrock Converse request that the tests read. */
interface ConverseRequestBody {
  system: unknown[];
  messages: Array<{ role: string; content: unknown[] }>;
  toolConfig?: { tools: Array<{ toolSpec: { name: string } }> };
  [key: string]: unknown;
}

/** A stand-in for Amazon Bedrock: answers `converse-stream` requests from a script, in the AWS event stream format. */
class FakeBedrock {
  script: Array<{ text?: string; tool?: { name: string; args: unknown } }> = [];
  readonly requests: Array<{ path: string; authorization?: string; body: ConverseRequestBody }> = [];
  baseURL = '';
  private server?: Server;
  private codec = new EventStreamCodec(toUtf8, fromUtf8);

  private event(type: string, payload: object): Uint8Array {
    return this.codec.encode({
      headers: {
        ':message-type': { type: 'string', value: 'event' },
        ':event-type': { type: 'string', value: type },
        ':content-type': { type: 'string', value: 'application/json' },
      },
      body: fromUtf8(JSON.stringify(payload)),
    });
  }

  async start(): Promise<void> {
    this.script = [];
    this.requests.length = 0;
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        this.requests.push({ path: req.url ?? '', authorization: req.headers.authorization, body: JSON.parse(raw) as ConverseRequestBody });
        const next = this.script.shift() ?? { text: '(script exhausted)' };
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.write(this.event('messageStart', { role: 'assistant' }));
        if (next.tool) {
          res.write(this.event('contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: `tool_${this.requests.length}`, name: next.tool.name } } }));
          res.write(this.event('contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input: JSON.stringify(next.tool.args) } } }));
        } else {
          res.write(this.event('contentBlockDelta', { contentBlockIndex: 0, delta: { text: next.text ?? '' } }));
        }
        res.write(this.event('contentBlockStop', { contentBlockIndex: 0 }));
        res.write(this.event('messageStop', { stopReason: next.tool ? 'tool_use' : 'end_turn' }));
        res.end(this.event('metadata', { usage: { inputTokens: 20, outputTokens: 5, totalTokens: 125, cacheReadInputTokens: 100, cacheWriteInputTokens: 0 } }));
      });
    });
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done));
    this.baseURL = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise((done) => this.server?.close(done));
  }
}

describe('Amazon Bedrock', () => {
  const bedrock = new FakeBedrock();
  beforeEach(() => bedrock.start());
  afterEach(() => bedrock.stop());
  /** No AWS setting of the machine that runs the tests may leak into them. */
  const cleanAws = { AWS_PROFILE: '', AWS_BEARER_TOKEN_BEDROCK: '', AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', AWS_SESSION_TOKEN: '', AWS_REGION: 'eu-central-1' };

  it('finds the region where the AWS tools look for it', () => {
    const awsConfig = join(workDir, 'aws-config');
    writeFileSync(awsConfig, '[default]\nregion = eu-west-1\noutput = json\n\n[profile work]\nregion=ap-south-1\n');
    const config = { profiles: { b: { provider: 'bedrock' as const, model: 'x' }, w: { provider: 'bedrock' as const, model: 'x', awsProfile: 'work' }, r: { provider: 'bedrock' as const, model: 'x', region: 'us-west-2' } } };
    const region = (profile: string, env: NodeJS.ProcessEnv) => resolveProfile(config, { profile }, env).region;

    expect(region('r', { AWS_REGION: 'eu-north-1' })).toBe('us-west-2');
    expect(region('b', { AWS_REGION: 'eu-north-1', AWS_DEFAULT_REGION: 'sa-east-1' })).toBe('eu-north-1');
    expect(region('b', { AWS_DEFAULT_REGION: 'sa-east-1', AWS_CONFIG_FILE: awsConfig })).toBe('sa-east-1');
    expect(region('b', { AWS_CONFIG_FILE: awsConfig })).toBe('eu-west-1');
    expect(region('b', { AWS_CONFIG_FILE: awsConfig, AWS_PROFILE: 'work' })).toBe('ap-south-1');
    expect(region('w', { AWS_CONFIG_FILE: awsConfig })).toBe('ap-south-1');
    expect(region('b', { AWS_CONFIG_FILE: join(workDir, 'missing') })).toBe('us-east-1');
    expect(awsConfigRegion('nobody', { AWS_CONFIG_FILE: awsConfig })).toBeUndefined();
    // Other providers carry no region.
    expect(resolveProfile({ profiles: {} }, { baseURL: 'http://x/v1', model: 'm' }, { AWS_REGION: 'eu-north-1' }).region).toBeUndefined();
  });

  it('marks what to cache only for the models that accept it', () => {
    expect(cacheMarker({ provider: 'anthropic', model: 'claude' })).toEqual({ anthropic: { cacheControl: { type: 'ephemeral' } } });
    expect(cacheMarker({ provider: 'bedrock', model: 'eu.anthropic.claude-sonnet-v1:0' })).toEqual({ bedrock: { cachePoint: { type: 'default' } } });
    expect(cacheMarker({ provider: 'bedrock', model: 'meta.llama3-70b-instruct-v1:0' })).toBeUndefined();
    expect(cacheMarker({ provider: 'openai-compatible', model: 'anthropic.claude' })).toBeUndefined();
  });

  it('talks to Bedrock with an API key, runs tools, and counts what was cached', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'x');
    bedrock.script = [{ tool: { name: 'list_dir', args: {} } }, { text: 'There is one file.' }];
    const r = await brain(['-p', 'what is here?', '--provider', 'bedrock', '--model', 'eu.anthropic.claude-test-v1:0', '--base-url', bedrock.baseURL, '--api-key', 'bedrock-key'], undefined, cleanAws);
    expect(r.stderr).toContain('List .');
    expect(r.stdout).toBe('There is one file.\n');
    expect(r.code).toBe(0);

    const [first, second] = bedrock.requests;
    expect(first!.path).toBe(`/model/${encodeURIComponent('eu.anthropic.claude-test-v1:0')}/converse-stream`);
    expect(first!.authorization).toBe('Bearer bedrock-key');
    expect(first!.body.system.at(-1)).toEqual({ cachePoint: { type: 'default' } });
    expect(first!.body.messages.at(-1)!.content.at(-1)).toEqual({ cachePoint: { type: 'default' } });
    expect(first!.body.toolConfig!.tools.map((t) => t.toolSpec.name)).toContain('list_dir');
    // The result of the tool went back to the model.
    expect(JSON.stringify(second!.body.messages.at(-1))).toContain('a.txt');

    const usage = JSON.parse(readFileSync(join(configDir(), 'usage.json'), 'utf8'));
    expect(Object.keys(usage.models)).toEqual(['eu.anthropic.claude-test-v1:0 (bedrock)']);
    expect(usage.total).toMatchObject({ requests: 2, cached: 200, output: 10 });
  });

  it('signs requests with AWS credentials when there is no API key, and sets no cache marks for other models', async () => {
    bedrock.script = [{ text: 'signed' }];
    const env = { ...cleanAws, AWS_ACCESS_KEY_ID: 'AKIATESTTESTTESTTEST', AWS_SECRET_ACCESS_KEY: 'test-secret' };
    const r = await brain(['-p', 'hi', '--no-tools', '--provider', 'bedrock', '--model', 'meta.llama-test', '--base-url', bedrock.baseURL], undefined, env);
    expect(r.stdout).toBe('signed\n');
    expect(bedrock.requests[0]!.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATESTTESTTESTTEST\/\d{8}\/eu-central-1\/bedrock\/aws4_request/);
    expect(JSON.stringify(bedrock.requests[0]!.body)).not.toContain('cachePoint');
  });

  it('says what to do when no AWS sign-in can be found', async () => {
    const env = { ...cleanAws, AWS_SHARED_CREDENTIALS_FILE: join(workDir, 'none'), AWS_CONFIG_FILE: join(workDir, 'none'), AWS_EC2_METADATA_DISABLED: 'true' };
    const r = await brain(['-p', 'hi', '--no-tools', '--provider', 'bedrock', '--model', 'meta.llama-test', '--base-url', bedrock.baseURL], undefined, env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No AWS credentials found');
    expect(r.stderr).toContain('aws sso login');
    expect(bedrock.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------

/** A minimal MCP server with tools, resources and prompts. With NO_TOOLS set it offers no tools at all. */
const MCP_SERVER = `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const noTools = Boolean(process.env.NO_TOOLS);
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  const fail = (text) => send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: text } });
  const params = message.params ?? {};
  if (message.method === 'initialize') {
    reply({ protocolVersion: params.protocolVersion, capabilities: { ...(noTools ? {} : { tools: {} }), resources: {}, prompts: {} }, serverInfo: { name: 'notes', version: '1.0.0' } });
  } else if (message.method === 'tools/list') {
    reply({ tools: [
      { name: 'ping', description: 'Answers pong', inputSchema: { type: 'object' } },
      { name: 'screenshot', description: 'Takes a picture of the page', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    ] });
  } else if (message.method === 'tools/call') {
    if (params.name === 'screenshot') reply({ content: [{ type: 'text', text: 'Took it.' }, { type: 'image', mimeType: 'image/png', data: process.env.PNG_DATA ?? 'AAAA' }, { type: 'image', mimeType: 'image/tiff', data: 'AAAA' }] });
    else reply({ content: [{ type: 'text', text: 'pong' }] });
  } else if (message.method === 'resources/list') {
    reply({ resources: [
      { uri: 'note://welcome', name: 'Welcome note', description: 'The text new people get', mimeType: 'text/plain' },
      { uri: 'note://logo', name: 'Logo', mimeType: 'image/png' },
    ] });
  } else if (message.method === 'resources/templates/list') reply({ resourceTemplates: [{ uriTemplate: 'note://{name}', name: 'Any note' }] });
  else if (message.method === 'resources/read') {
    if (params.uri === 'note://missing') fail('No such note');
    else if (params.uri === 'note://logo') reply({ contents: [{ uri: params.uri, mimeType: 'image/png', blob: 'AAAA' }] });
    else reply({ contents: [{ uri: params.uri, mimeType: 'text/plain', text: 'Welcome to the team.\\nAsk before you push.' }] });
  } else if (message.method === 'prompts/list') {
    reply({ prompts: [
      { name: 'review', description: 'Review a change', arguments: [{ name: 'number', required: true }, { name: 'focus', description: 'What to look at' }] },
      { name: 'standup', description: 'Write the standup note' },
      { name: 'logo', description: 'Describe the logo' },
    ] });
  } else if (message.method === 'prompts/get') {
    const args = params.arguments ?? {};
    if (params.name === 'review') reply({ messages: [{ role: 'user', content: { type: 'text', text: 'Review change ' + args.number + ' with focus on ' + (args.focus ?? 'everything') + '.' } }] });
    else if (params.name === 'logo') reply({ messages: [
      { role: 'user', content: { type: 'text', text: 'Describe this logo.' } },
      { role: 'user', content: { type: 'image', mimeType: 'image/png', data: 'AAAA' } },
    ] });
    else reply({ messages: [
      { role: 'user', content: { type: 'text', text: 'Write the standup note.' } },
      { role: 'user', content: { type: 'resource', resource: { uri: 'note://welcome', text: 'Welcome to the team.' } } },
    ] });
  } else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

describe('MCP resources and prompts', () => {
  const serverFile = () => join(workDir, 'notes-server.mjs');
  const server = (env?: Record<string, string>) => ({ command: process.execPath, args: [serverFile()], ...(env ? { env } : {}) });
  const call = (tools: ToolSet, name: string, input: unknown) => tools[name]!.execute!(input, { toolCallId: 'call', messages: [], abortSignal: never(), context: undefined });
  beforeEach(() => writeFileSync(serverFile(), MCP_SERVER));

  it('reads the words after a prompt as its arguments', () => {
    const review: McpPromptInfo = { command: 'mcp__notes__review', name: 'review', arguments: [{ name: 'number', required: true }, { name: 'focus', required: false }] };
    expect(splitArguments(' 12 "error handling" plain \'two words\' ')).toEqual(['12', 'error handling', 'plain', 'two words']);
    expect(promptUsage(review)).toBe('/mcp__notes__review <number> [focus]');
    expect(promptArguments(review, ['12'])).toEqual({ number: '12' });
    // What is left over belongs to the last argument, so a sentence needs no quotes.
    expect(promptArguments(review, ['12', 'the', 'error', 'handling'])).toEqual({ number: '12', focus: 'the error handling' });
    expect(() => promptArguments(review, [])).toThrow('Missing argument number. Usage: /mcp__notes__review <number> [focus]');
    expect(promptArguments({ ...review, arguments: [] }, ['ignored'])).toEqual({});
  });

  it('lists what a server offers, and reads and runs it', async () => {
    const { term } = silentTerminal();
    const approver = new Approver(term);
    const hub = new McpHub({ cwd: workDir, approver });
    try {
      const tools = await hub.connect({ notes: server() });
      const [status] = hub.statuses;
      expect(status).toMatchObject({ state: 'connected', resourceTemplates: ['note://{name}'] });
      expect(status!.resources).toEqual([
        { uri: 'note://welcome', name: 'Welcome note', description: 'The text new people get', mimeType: 'text/plain' },
        { uri: 'note://logo', name: 'Logo', description: undefined, mimeType: 'image/png' },
      ]);
      expect(status!.prompts.map((prompt) => promptUsage(prompt))).toEqual(['/mcp__notes__review <number> [focus]', '/mcp__notes__standup', '/mcp__notes__logo']);
      expect(hub.hasResources('notes')).toBe(true);
      expect(hub.hasResources('other')).toBe(false);
      expect(hub.resourceMentions()).toEqual([
        { mention: 'notes:note://welcome', hint: 'The text new people get' },
        { mention: 'notes:note://logo', hint: 'Logo' },
      ]);

      // For the user: reading a resource and running a prompt.
      expect(await hub.readResource('notes', 'note://welcome')).toEqual({ text: 'Welcome to the team.\nAsk before you push.', images: [] });
      // An image in a resource is handed over as an image; the text says where it stood.
      expect(await hub.readResource('notes', 'note://logo')).toEqual({
        text: '[image note://logo: attached to the message]',
        images: [{ image: { mediaType: 'image/png', data: 'AAAA' }, name: 'note://logo' }],
      });
      await expect(hub.readResource('notes', 'note://missing')).rejects.toThrow('No such note');
      await expect(hub.readResource('nobody', 'x')).rejects.toThrow('There is no connected MCP server "nobody"');
      expect(await hub.runPrompt('mcp__notes__review', ['12', 'tests'])).toEqual({ text: 'Review change 12 with focus on tests.', images: [] });
      expect((await hub.runPrompt('mcp__notes__standup', [])).text).toBe('Write the standup note.\n\nWelcome to the team.');
      expect(await hub.runPrompt('mcp__notes__logo', [])).toEqual({
        text: 'Describe this logo.\n\n[image prompt image 1: attached to the message]',
        images: [{ image: { mediaType: 'image/png', data: 'AAAA' }, name: 'prompt image 1' }],
      });
      await expect(hub.runPrompt('mcp__notes__review', [])).rejects.toThrow('Missing argument number');
      await expect(hub.runPrompt('mcp__notes__nothing', [])).rejects.toThrow('There is no MCP prompt');

      // For the model: tools to find and read resources. Reading asks like any call of that server.
      expect(Object.keys(tools).sort()).toEqual(['list_mcp_resources', 'mcp__notes__ping', 'mcp__notes__screenshot', 'read_mcp_resource']);
      const listed = await call(tools, 'list_mcp_resources', {});
      expect(listed).toContain('note://welcome  Welcome note · text/plain · The text new people get');
      expect(listed).toContain('note://{name}  (a pattern');
      expect(await call(tools, 'list_mcp_resources', { server: 'x' })).toContain('There is no MCP server "x" with resources');
      expect(await call(tools, 'read_mcp_resource', { server: 'notes', uri: 'note://welcome' })).toBe(DENIED);
      approver.mode = 'plan'; // reading changes nothing, so it may happen in plan mode
      approver.autoApprove = true;
      expect(await call(tools, 'read_mcp_resource', { server: 'notes', uri: 'note://welcome' })).toContain('Ask before you push.');
      expect(await call(tools, 'read_mcp_resource', { server: 'x', uri: 'y' })).toContain('There is no MCP server "x"');
      // Called without anybody to show images to, they are named, not included.
      expect(await call(tools, 'read_mcp_resource', { server: 'notes', uri: 'note://logo' })).toBe('[image/png, 3 B, not shown: note://logo]');
      expect(await call(tools, 'mcp__notes__screenshot', {})).toBe('Took it.\n[image image/png, not shown]\n[image image/tiff, not shown]');
    } finally {
      await hub.close();
    }
  });

  it('works with a server that offers no tools at all', async () => {
    const hub = new McpHub({ cwd: workDir, approver: new Approver(silentTerminal().term) });
    try {
      const tools = await hub.connect({ notes: server({ NO_TOOLS: '1' }), plain: { command: process.execPath, args: ['-e', 'process.exit(1)'] } });
      const notes = hub.statuses.find((status) => status.name === 'notes')!;
      expect(notes).toMatchObject({ state: 'connected', tools: [] });
      expect(notes.resources).toHaveLength(2);
      expect(Object.keys(tools).sort()).toEqual(['list_mcp_resources', 'read_mcp_resource']);
    } finally {
      await hub.close();
    }
  });

  it('attaches a resource that a message mentions with "@server:uri"', async () => {
    const hub = new McpHub({ cwd: workDir, approver: new Approver(silentTerminal().term) });
    try {
      await hub.connect({ notes: server() });
      writeFileSync(join(workDir, 'a.txt'), 'file content\n');
      const seen = new Map<string, number>();
      const found = await attachMentions('compare @notes:note://welcome, @a.txt and @notes:note://missing with @unknown:thing', workDir, seen, [], hub);
      expect(found.attached).toEqual([
        { path: 'notes:note://welcome', kind: 'resource', count: 2 },
        { path: 'a.txt', kind: 'file', count: 1 },
      ]);
      expect(found.text).toContain('<resource server="notes" uri="note://welcome">\nWelcome to the team.\nAsk before you push.\n</resource>');
      expect(found.text).toContain('<file path="a.txt">');
      expect(found.problems).toEqual(['notes:note://missing could not be read: No such note']);
      // Without a server of that name the mention means a file, as before.
      expect((await attachMentions('see @notes:note://welcome', workDir, seen)).attached).toEqual([]);

      const { agent, text } = localAgent({ resources: hub });
      model.script = [{ text: 'ok' }];
      await agent.send('what does @notes:note://welcome say?', never());
      expect(model.lastUserMessage).toContain('<resource server="notes" uri="note://welcome">');
      expect(text()).toContain('attached notes:note://welcome (resource, 2 lines)');
    } finally {
      await hub.close();
    }
  });

  it('shows the model the images a server returns, each in the conversation of the assistant that asked', async () => {
    const hub = new McpHub({ cwd: workDir, approver: new Approver(silentTerminal().term, { yes: true }) });
    const imagesIn = (request: { body: ChatRequestBody }) => request.body.messages.filter((m) => Array.isArray(m.content) && m.content.some((part) => part.type !== 'text'));
    try {
      const extraTools = await hub.connect({ notes: server({ PNG_DATA: PNG.toString('base64') }) });
      const { agent } = localAgent({ extraTools, resources: hub });

      // The main assistant calls the tool: the picture follows the result as a message, and stays in the conversation.
      model.script = [{ tool: { name: 'mcp__notes__screenshot', args: {} } }, { text: 'I see the page.' }];
      expect(await agent.send('take a screenshot', never())).toBe('ok');
      // A kind of image no model is shown (tiff) is still only named.
      expect(toolResults()[0]).toBe(`Took it.\nThe image notes/screenshot #1 (${PNG.length} B) is shown to you in the next message.\n[image image/tiff, not shown]`);
      const [shown] = imagesIn(model.requests[1]!);
      expect(shown!.role).toBe('user');
      expect(partsOf(shown)[0]!.text).toBe('This is the image notes/screenshot #1 that the tool returned.');
      expect(JSON.stringify(partsOf(shown)[1])).toContain(PNG.toString('base64'));
      expect(JSON.stringify(agent.messages)).toContain('This is the image notes/screenshot #1 that the tool returned.');

      // A sub-agent calls it: the picture goes to the sub-agent, not into the main conversation.
      agent.clear();
      model.requests.length = 0;
      model.script = [
        { tool: { name: 'task', args: { description: 'look at the page', prompt: 'Take a screenshot and describe it.', type: 'general' } } },
        { tool: { name: 'mcp__notes__screenshot', args: {} } },
        { text: 'The page is empty.' },
        { text: 'It is empty.' },
      ];
      expect(await agent.send('what is on the page?', never())).toBe('ok');
      expect(imagesIn(model.requests[2]!)).toHaveLength(1); // the sub-agent's second request
      expect(imagesIn(model.requests[3]!)).toHaveLength(0); // the main assistant's last request
      expect(JSON.stringify(agent.messages)).not.toContain('that the tool returned');

      // A resource with an image that a message mentions comes along as an image, and so does one the model reads itself.
      agent.clear();
      model.requests.length = 0;
      model.script = [{ tool: { name: 'read_mcp_resource', args: { server: 'notes', uri: 'note://logo' } } }, { text: 'A logo.' }];
      expect(await agent.send('describe @notes:note://logo', never())).toBe('ok');
      const first = partsOf(model.requests[0]!.body.messages.at(-1));
      expect(first[0]!.text).toContain('<resource server="notes" uri="note://logo">\n[image note://logo: attached to the message]\n</resource>');
      expect(first.filter((part) => part.type !== 'text')).toHaveLength(1);
      expect(toolResults()[0]).toBe('The image note://logo (3 B) is shown to you in the next message.');
      expect(imagesIn(model.requests[1]!)).toHaveLength(2);
    } finally {
      await hub.close();
    }
  });

  it('is offered while typing: resources after "@", prompts after "/"', () => {
    const mcp = {
      resources: [{ mention: 'notes:note://welcome', hint: 'The text new people get' }],
      prompts: [{ command: 'mcp__notes__review', name: 'review', description: 'Review a change', arguments: [{ name: 'number', required: true }] }],
    };
    expect(suggestFor('read @wel', ['src/welcome.ts'], mcp)).toEqual([
      { value: 'read @src/welcome.ts', label: 'src/welcome.ts' },
      { value: 'read @notes:note://welcome', label: 'notes:note://welcome', hint: 'The text new people get' },
    ]);
    expect(suggestFor('/mc', [], mcp)).toEqual([
      expect.objectContaining({ value: '/mcp ' }),
      { value: '/mcp__notes__review ', label: '/mcp__notes__review <number>', hint: 'Review a change (MCP)' },
    ]);
    expect(suggestFor('/mc', [])).toHaveLength(1);
  });

  it('reaches the model from the command line', async () => {
    writeConfig({ mcpServers: { notes: server() } });
    model.script = [{ tool: { name: 'read_mcp_resource', args: { server: 'notes', uri: 'note://welcome' } } }, { text: 'It says to ask.' }];
    const r = await brain(['-p', 'sum up @notes:note://welcome', '--allow', 'mcp:notes', ...endpoint()]);
    expect(r.stdout).toBe('It says to ask.\n');
    expect(toolNames(model.requests[0]!)).toEqual(expect.arrayContaining(['list_mcp_resources', 'read_mcp_resource', 'mcp__notes__ping']));
    expect(String(model.requests[0]!.body.messages.at(-1)!.content)).toContain('<resource server="notes" uri="note://welcome">');
    expect(toolResults()[0]).toBe('Welcome to the team.\nAsk before you push.');
    expect(r.stderr).toContain('attached notes:note://welcome (resource, 2 lines)');
    expect(r.stderr).toContain('Read resource notes:note://welcome');

    const listed = await brain(['mcp', 'list']);
    expect(listed.stderr).toContain('@notes:note://welcome');
    expect(listed.stderr).toContain('/mcp__notes__review <number> [focus]');
  });

  it('runs a prompt of a server given with -p', async () => {
    writeConfig({ mcpServers: { notes: server() } });
    model.script = [{ text: 'Reviewed.' }];
    const r = await brain(['-p', '/mcp__notes__review 12 the error handling', '--no-tools', ...endpoint()]);
    // Without tools no server is connected, so there is no such prompt.
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('There is no MCP prompt /mcp__notes__review.');

    const ok = await brain(['-p', '/mcp__notes__review 12 the error handling', ...endpoint()]);
    expect(ok.stdout).toBe('Reviewed.\n');
    expect(model.lastUserMessage).toMatch(/Review change 12 with focus on the error handling\.$/);
  });

  it('sends along the image a prompt of a server brings', async () => {
    writeConfig({ mcpServers: { notes: server() } });
    model.script = [{ text: 'A logo.' }];
    await brain(['-p', '/mcp__notes__logo', ...endpoint()]);
    const content = partsOf(model.lastMessages.at(-1));
    expect(content[0]!.text).toContain('Describe this logo.');
    expect(content.filter((part) => part.type !== 'text')).toHaveLength(1);
  });

  it('says what a prompt of a server is missing, and which prompts there are, without asking the model', async () => {
    writeConfig({ mcpServers: { notes: server() } });
    const missing = await brain(['-p', '/mcp__notes__review', ...endpoint()]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('Missing argument number. Usage: /mcp__notes__review <number> [focus]');
    const unknown = await brain(['-p', '/mcp__notes__nothing', ...endpoint()]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('There is no MCP prompt /mcp__notes__nothing. Known: /mcp__notes__review');
    expect(model.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe('hooks of a project', () => {
  const settings = (name: string, hooks: object) => {
    mkdirSync(join(workDir, '.brain'), { recursive: true });
    writeFileSync(join(workDir, '.brain', name), JSON.stringify({ hooks }));
  };
  const block = (file: string, message: string) => {
    writeFileSync(join(workDir, file), `console.error(${JSON.stringify(message)}); process.exit(2);\n`);
    return `node ${file}`;
  };

  it('puts hooks from several places together, each one once', () => {
    const a = { PreToolUse: [{ matcher: 'shell', command: 'check' }], Stop: [{ command: 'test' }] };
    const b = { PreToolUse: [{ matcher: 'shell', command: 'check' }, { command: 'check' }], PostToolUse: [{ command: 'format' }] };
    expect(mergeHooks(a, b)).toEqual({
      PreToolUse: [{ matcher: 'shell', command: 'check' }, { command: 'check' }],
      PostToolUse: [{ command: 'format' }],
      Stop: [{ command: 'test' }],
    });
    expect(mergeHooks()).toEqual({});
  });

  it('reads the settings files of the project', () => {
    expect(readProjectHooks(workDir)).toBeUndefined();
    settings('settings.json', { PreToolUse: [{ matcher: 'shell', command: 'shared' }] });
    const shared = readProjectHooks(workDir)!;
    expect(shared.files).toEqual(['.brain/settings.json']);
    expect(shared.hooks).toEqual({ PreToolUse: [{ matcher: 'shell', command: 'shared', timeout: undefined }] });

    settings('settings.local.json', { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] });
    const both = readProjectHooks(workDir)!;
    expect(both.files).toEqual(['.brain/settings.json', '.brain/settings.local.json']);
    expect(Object.keys(both.hooks)).toEqual(['PreToolUse', 'Stop']);
    expect(both.hash).not.toBe(shared.hash);

    // The agreement is kept apart from the one for .mcp.json.
    trustProject(workDir, both.hash, 'hooks');
    expect(isProjectTrusted(workDir, both.hash, 'hooks')).toBe(true);
    expect(isProjectTrusted(workDir, both.hash)).toBe(false);
    expect(isProjectTrusted(workDir, shared.hash, 'hooks')).toBe(false);

    writeFileSync(join(workDir, '.brain', 'settings.json'), 'not json');
    expect(readProjectHooks(workDir)!.files).toEqual(['.brain/settings.local.json']);
  });

  it('run only after the user agreed to exactly these files, next to the own hooks', async () => {
    writeConfig({ hooks: { PostToolUse: [{ matcher: 'shell', command: block('own.js', 'from my own config') }] } });
    settings('settings.json', { PreToolUse: [{ matcher: 'write_file', command: block('guard.js', 'this project does not allow new files') }] });
    const script = () => [
      { tool: { name: 'write_file', args: { path: 'new.txt', content: 'x' } } },
      { tool: { name: 'shell', args: { command: 'echo hi' } } },
      { text: 'done' },
    ];

    // Nobody agreed yet, and nobody can be asked: the hooks of the project do not run.
    model.script = script();
    const before = await brain(['-p', 'x', '--yes', ...endpoint()]);
    expect(before.stderr).toContain('Skipping the hooks of .brain/settings.json: start brain interactively once to allow them.');
    expect(existsSync(join(workDir, 'new.txt'))).toBe(true);
    expect(toolResults()[1]).toContain('from my own config');

    // After the agreement they do.
    trustProject(workDir, readProjectHooks(workDir)!.hash, 'hooks');
    model.script = script();
    const after = await brain(['-p', 'x', '--yes', ...endpoint()]);
    expect(after.stderr).not.toContain('Skipping the hooks');
    expect(toolResults()[0]).toContain('A hook of the user blocked this call: this project does not allow new files');
    expect(toolResults()[1]).toContain('from my own config');

    // A changed file needs a new agreement.
    settings('settings.json', { PreToolUse: [{ command: 'node something-else.js' }] });
    model.script = [{ text: 'ok' }];
    expect((await brain(['-p', 'x', ...endpoint()])).stderr).toContain('Skipping the hooks of .brain/settings.json');
  });

  it('tells a hook where the project is', async () => {
    const out = JSON.stringify(join(workDir, 'seen.txt'));
    writeFileSync(join(workDir, 'where.js'), `require('node:fs').writeFileSync(${out}, process.env.BRAIN_PROJECT_DIR ?? 'unset');\n`);
    writeConfig({ hooks: { SessionStart: [{ command: 'node where.js' }] } });
    model.script = [{ text: 'ok' }];
    await brain(['-p', 'x', '--no-tools', ...endpoint()]);
    expect(realpathSync.native(readFileSync(join(workDir, 'seen.txt'), 'utf8'))).toBe(realpathSync.native(workDir));
  });
});

// ---------------------------------------------------------------------------------------------

describe('sub-agents of the user', () => {
  const define = (dir: string, name: string, text: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const userDir = () => join(configDir(), 'agents');
  const projectDir = () => join(workDir, '.brain', 'agents');
  const REVIEWER = '---\nname: reviewer\ndescription: Reviews a change for bugs.\ntools: read_file, grep\nmodel: small-model\nmaxTurns: 5\n---\n\nYou review code.\nReport bugs with file and line.\n';

  it('reads the head of a definition in the usual ways of writing it', () => {
    expect(parseFrontmatter('no head')).toBeUndefined();
    const head = parseFrontmatter('---\r\nname: "a b"\r\n# a comment\r\ntools:\r\n  - read_file\r\n  - \'grep\'\r\nlist: [x, "y z"]\r\nempty:\r\nmaxTurns: 5\r\nbackground: true\r\nhooks:\r\n  Stop:\r\n    - command: check\r\n---\r\nBody\r\ntext\r\n')!;
    expect(head.fields).toEqual({ name: 'a b', tools: ['read_file', 'grep'], list: ['x', 'y z'], empty: [], maxTurns: '5', background: 'true' });
    expect(head.body).toBe('Body\r\ntext');
    // Nested fields are kept as YAML reads them; the untouched text of a line is there too.
    expect(head.raw.hooks).toEqual({ Stop: [{ command: 'check' }] });
    expect(head.lines.list).toBe('[x, "y z"]');
    // A head that is not valid YAML (a colon in plain text) is still read, line by line.
    expect(parseFrontmatter('---\nname: a\ndescription: Use it when: always\ntools: read_file, grep\n---\nx')!.fields).toEqual({ name: 'a', description: 'Use it when: always', tools: 'read_file, grep' });

    expect(parseAgentFile(REVIEWER, 'x.md')).toEqual({
      name: 'reviewer',
      description: 'Reviews a change for bugs.',
      tools: ['read_file', 'grep'],
      disallowedTools: undefined,
      model: 'small-model',
      profile: undefined,
      maxTurns: 5,
      prompt: 'You review code.\nReport bugs with file and line.',
    });
    // The file name is the name when the head gives none; "inherit" means the model of the session.
    expect(parseAgentFile('---\ndescription: d\nmodel: inherit\ndisallowedTools:\n  - shell\n---\nDo it.', join('agents', 'doc-writer.md'))).toMatchObject({
      name: 'doc-writer',
      model: undefined,
      tools: undefined,
      disallowedTools: ['shell'],
    });
    expect(parseAgentFile('Just text', 'a.md')).toContain('no head');
    expect(parseAgentFile('---\nname: a b\ndescription: d\n---\nx', 'a.md')).toContain('may only contain');
    expect(parseAgentFile('---\nname: explore\ndescription: d\n---\nx', 'a.md')).toContain('taken by a built-in');
    expect(parseAgentFile('---\nname: a\n---\nx', 'a.md')).toContain('no "description"');
    expect(parseAgentFile('---\nname: a\ndescription: d\n---\n', 'a.md')).toContain('no instructions');
  });

  it('loads them for the user and for the project, the project first', () => {
    expect(loadAgents(workDir)).toEqual({ agents: [], problems: [] });
    define(userDir(), 'reviewer.md', REVIEWER);
    define(userDir(), 'writer.md', '---\ndescription: Writes docs.\nprofile: cheap\n---\nWrite docs.');
    define(userDir(), 'broken.md', 'nothing here');
    define(userDir(), 'ghost.md', '---\ndescription: d\nprofile: nowhere\n---\nx');
    define(userDir(), 'notes.txt', 'not a definition');
    define(projectDir(), 'reviewer.md', '---\nname: reviewer\ndescription: Reviews the way this project wants it.\n---\nBe strict.');

    const config = { profiles: { cheap: { provider: 'openai-compatible' as const, baseURL: 'http://cheap/v1', model: 'tiny' } } };
    const { agents, problems } = loadAgents(workDir, (name) => resolveProfile(config, { profile: name }, {}));
    expect(agents.map((agent) => [agent.name, agent.source, agent.description])).toEqual([
      ['reviewer', 'project', 'Reviews the way this project wants it.'],
      ['writer', 'user', 'Writes docs.'],
    ]);
    expect(agents[1]!.target).toMatchObject({ name: 'cheap', model: 'tiny', baseURL: 'http://cheap/v1' });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('broken.md is ignored: it has no head');
    expect(problems[1]).toContain('ghost.md is ignored: Profile "nowhere" not found');
  });

  it('work with their own instructions, tools and model', async () => {
    writeFileSync(join(workDir, 'a.ts'), 'let a = 1\n');
    const { agents } = (define(userDir(), 'reviewer.md', REVIEWER), loadAgents(workDir));
    const { agent } = localAgent({ agents });
    expect(agent.subAgents.map((item) => `${item.name} (${item.source})`)).toEqual(['explore (built-in)', 'plan (built-in)', 'general (built-in)', 'reviewer (user)']);
    expect(agent.subAgents[3]!.detail).toBe('tools: read_file, grep · model small-model');

    model.script = [
      { tool: { name: 'task', args: { description: 'review a.ts', prompt: 'Review a.ts.', type: 'reviewer' } }, usage: { input: 100, output: 10 } },
      { tool: { name: 'read_file', args: { path: 'a.ts' } }, usage: { input: 300, output: 10 } },
      { text: 'a.ts:1 misses a semicolon.', usage: { input: 400, output: 10 } },
      { text: 'One finding.', usage: { input: 200, output: 10 } },
    ];
    expect(await agent.send('review my change', never())).toBe('ok');

    const [main, sub] = model.requests.map((request) => request.body);
    const task = main!.tools!.find((t) => t.function.name === 'task')!.function;
    expect(task.parameters.properties!.type!.enum).toEqual(['explore', 'plan', 'general', 'reviewer']);
    expect(task.description).toContain('"reviewer": Reviews a change for bugs.');
    expect(sub!.model).toBe('small-model');
    expect(toolNames(model.requests[1]!).sort()).toEqual(['grep', 'read_file']);
    const system = String(sub!.messages[0]!.content);
    expect(system).toContain('You are working as a sub-agent');
    expect(system).toContain('Your role in this task, as the user defined it for the sub-agent "reviewer":\nYou review code.\nReport bugs with file and line.');
    expect(system).toContain('You are powered by the model "small-model"');
    expect(toolResults()[0]).toMatch(/^a\.ts:1 misses a semicolon\.\n\n\(Sub-agent agent\d+: send_message continues it/);

    // What it used is counted for the session, under the model it ran on.
    expect(agent.usage).toMatchObject({ requests: 4, input: 1000 });
    const usage = JSON.parse(readFileSync(join(configDir(), 'usage.json'), 'utf8'));
    expect(usage.models['small-model (openai-compatible)']).toMatchObject({ requests: 2, input: 700 });
    expect(usage.models['m (openai-compatible)']).toMatchObject({ requests: 2, input: 300 });
  });

  it('get every tool but the ones taken away, and are refused when unknown', async () => {
    define(projectDir(), 'careful.md', '---\ndescription: Changes files but runs nothing.\ndisallowedTools: shell, shell_stop\n---\nBe careful.');
    const { agent } = localAgent({ agents: loadAgents(workDir).agents });
    model.script = [
      { tool: { name: 'task', args: { description: 'x', prompt: 'y', type: 'careful' } } },
      { text: 'report' },
      { tool: { name: 'task', args: { description: 'x', prompt: 'y', type: 'nobody' } } },
      { text: 'done' },
    ];
    await agent.send('go', never());
    const names = toolNames(model.requests[1]!);
    // "Every tool" includes handing work on to sub-agents of its own.
    expect(names).toEqual(expect.arrayContaining(['write_file', 'edit_file', 'read_file', 'shell_output', 'task']));
    for (const name of ['shell', 'shell_stop', 'todo_write']) expect(names).not.toContain(name);
    // A type that does not exist never starts a sub-agent: the model is told so.
    expect(model.requests).toHaveLength(4);
    expect(toolResults().at(-1)).toMatch(/nobody/);
  });

  it('start sub-agents of their own only when their tools allow it', async () => {
    define(projectDir(), 'solo.md', '---\ndescription: Works alone.\ndisallowedTools: task\n---\nDo it yourself.');
    define(projectDir(), 'reader.md', '---\ndescription: Only reads.\ntools: read_file, grep\n---\nRead.');
    define(projectDir(), 'lead.md', '---\ndescription: Splits work up.\ntools: read_file, task\n---\nSplit it.');
    const { agent } = localAgent({ agents: loadAgents(workDir).agents });
    const ask = (type: string) => ({ tool: { name: 'task', args: { description: 'x', prompt: 'y', type } } });
    model.script = [ask('solo'), { text: 'r' }, ask('reader'), { text: 'r' }, ask('lead'), { text: 'r' }, { text: 'done' }];
    await agent.send('go', never());
    const [, solo, , reader, , lead] = model.requests;
    expect(toolNames(solo!)).not.toContain('task');
    expect(toolNames(reader!).sort()).toEqual(['grep', 'read_file']);
    expect(toolNames(lead!).sort()).toEqual(['read_file', 'task']);
    expect(String(lead!.body.messages[0]!.content)).toContain('sub-agents of your own');
    expect(String(reader!.body.messages[0]!.content)).not.toContain('sub-agents of your own');
  });

  it('are found by the command line', async () => {
    define(projectDir(), 'reviewer.md', REVIEWER);
    define(projectDir(), 'broken.md', '---\nname: x\n---\ny');
    model.script = [{ tool: { name: 'task', args: { description: 'review', prompt: 'Review.', type: 'reviewer' } } }, { text: 'Nothing found.' }, { text: 'All good.' }];
    const r = await brain(['-p', 'review', ...endpoint()]);
    expect(r.stdout).toBe('All good.\n');
    expect(r.stderr).toContain('Task review (reviewer)');
    expect(r.stderr).toContain('broken.md is ignored: it has no "description"');
    expect(model.requests[1]!.body.model).toBe('small-model');
  });
});

describe('sub-agents that start their own', () => {
  const system = (request: { body: ChatRequestBody }) => String(request.body.messages[0]!.content);
  const down = (description: string) => ({ tool: { name: 'task', args: { description, prompt: 'Go on.', type: 'general' } } });

  it('hand work down level by level, and report back up', async () => {
    writeFileSync(join(workDir, 'a.txt'), 'the answer is 42\n');
    const { agent, text } = localAgent();
    model.script = [
      { tool: { name: 'task', args: { description: 'outer job', prompt: 'Find the answer, with help.', type: 'general' } } },
      { tool: { name: 'task', args: { description: 'inner job', prompt: 'Search the text files for the answer.' } } },
      { tool: { name: 'grep', args: { pattern: 'answer' } } },
      { text: 'INNER: a.txt:1 says 42.' },
      { text: 'OUTER: the answer is 42.' },
      { text: 'It is 42.' },
    ];
    expect(await agent.send('what is the answer?', never())).toBe('ok');
    expect(model.requests).toHaveLength(6);
    const [, outer, inner, , outerAgain, mainAgain] = model.requests;

    // The one that may change things may also hand work on, and is told to hold back with it.
    expect(toolNames(outer!)).toEqual(expect.arrayContaining(['task', 'write_file', 'shell']));
    expect(toolNames(outer!)).not.toContain('todo_write');
    expect(system(outer!)).toContain('You can hand parts of your task on to sub-agents of your own');
    expect(system(outer!)).toContain('- task hands a self-contained job');
    expect(system(outer!)).not.toContain('todo_write');
    // The one that only reads starts nobody, and is not told about tools it lacks.
    expect(toolNames(inner!).sort()).toEqual(['glob', 'grep', 'list_dir', 'read_file', 'view_image', 'web_fetch', 'web_search']);
    expect(system(inner!)).toContain('You are working as a sub-agent');
    expect(system(inner!)).not.toContain('task hands');
    expect(system(inner!)).not.toContain('sub-agents of your own');

    // Each report goes to the one who asked for it.
    expect(outerAgain!.body.messages.at(-1)).toMatchObject({ role: 'tool', content: 'INNER: a.txt:1 says 42.' });
    // Only the main assistant can continue a sub-agent, so only its reports name the sub-agent.
    expect(mainAgain!.body.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringMatching(/^OUTER: the answer is 42\.\n\n\(Sub-agent agent\d+:/) });
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(agent.usage.requests).toBe(6);

    // On the screen the deeper level stands further in. Nothing ran side by side, so no line names its task.
    const lines = text().split('\n');
    expect(lines).toContain('  │ Task inner job');
    expect(lines).toContain('  │   │ Search "answer"');
    expect(lines.some((line) => line.startsWith('  │   │ 1 tool call · '))).toBe(true);
    expect(lines.some((line) => line.startsWith('  │ 1 tool call · '))).toBe(true);
    expect(text()).not.toContain('outer job: ');
    expect(text()).not.toContain('inner job: ');
  });

  it('stop at the third level, or where the setting says', async () => {
    const three = localAgent();
    model.script = [down('level one'), down('level two'), down('level three'), { text: 'bottom' }, { text: 'two' }, { text: 'one' }, { text: 'done' }];
    expect(await three.agent.send('go', never())).toBe('ok');
    // main, level one, level two, level three, then back up: only the third level has no way further down.
    expect(model.requests.map((request) => toolNames(request).includes('task'))).toEqual([true, true, true, false, true, true, true]);
    expect(three.text().split('\n')).toContain('  │   │ Task level three (may change things)');

    model.requests.length = 0;
    const one = localAgent({ maxTaskDepth: 1 });
    model.script = [down('only level'), { text: 'report' }, { text: 'done' }];
    await one.agent.send('go', never());
    expect(toolNames(model.requests[1]!)).not.toContain('task');
    expect(system(model.requests[1]!)).not.toContain('task hands');
  });

  it('follow the setting in the config', async () => {
    writeConfig({ subAgentDepth: 1 });
    model.script = [down('only level'), { text: 'report' }, { text: 'done' }];
    const r = await brain(['-p', 'go', '--yes', ...endpoint()]);
    expect(r.stdout).toBe('done\n');
    expect(toolNames(model.requests[1]!)).not.toContain('task');

    writeConfig({ subAgentDepth: 0 });
    const wrong = await brain(['-p', 'go', ...endpoint()]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('"subAgentDepth" in the config must be a whole number, at least 1.');
  });

  it('name their tasks when two of the same sub-agent work at once, but not the one that waits for them', async () => {
    const { agent, text } = localAgent();
    const report = { text: 'REPORT', delayMs: 800 };
    model.script = [
      down('the parent'),
      { tools: [{ name: 'task', args: { description: 'child one', prompt: 'One.' } }, { name: 'task', args: { description: 'child two', prompt: 'Two.' } }] },
      report,
      report,
      { text: 'parent report' },
      { text: 'done' },
    ];
    const started = Date.now();
    expect(await agent.send('go', never())).toBe('ok');
    expect(Date.now() - started).toBeLessThan(1500 + 1500); // the two children did not wait for each other
    const log = text();
    expect(log).toContain('  │   │ child one: 0 tool calls');
    expect(log).toContain('  │   │ child two: 0 tool calls');
    expect(log).not.toContain('the parent: ');
  });
});

describe('a sandbox that cannot be had', () => {
  it('is worked without when it is a setting, and stops the start when it was asked for', () => {
    const none = { reason: 'no sandbox here' };
    const bwrap = { kind: 'bwrap' as const };
    expect(planSandbox(false, undefined, none)).toBeUndefined();
    expect(planSandbox(false, false, bwrap)).toBeUndefined();
    expect(planSandbox(false, true, bwrap)).toEqual({ use: 'bwrap', config: {} });
    expect(planSandbox(true, { network: true }, bwrap)).toEqual({ use: 'bwrap', config: { network: true } });
    expect(planSandbox(false, true, none)).toEqual({ skip: 'no sandbox here' });
    expect(planSandbox(false, { network: true }, none)).toEqual({ skip: 'no sandbox here' });
    expect(planSandbox(false, { failIfUnavailable: true }, none)).toEqual({ fail: 'no sandbox here' });
    expect(planSandbox(true, undefined, none)).toEqual({ fail: 'no sandbox here' });
    expect(planSandbox(true, true, none)).toEqual({ fail: 'no sandbox here' });
  });

  it.runIf(process.platform === 'win32')('leaves commands under the usual rules for asking', async () => {
    writeConfig({ sandbox: true });
    model.script = [{ tool: { name: 'shell', args: { command: 'echo hi > out.txt' } } }, { text: 'done' }];
    const r = await brain(['-p', 'x', ...endpoint()]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('No sandbox: The sandbox is available on macOS and Linux only');
    expect(r.stderr).toContain('Commands run without it, under the usual rules for asking.');
    // Nobody can be asked here, so the command is denied rather than run unasked.
    expect(toolResults()[0]).toBe(DENIED);
    expect(existsSync(join(workDir, 'out.txt'))).toBe(false);
    const shell = model.requests[0]!.body.tools!.find((t) => t.function.name === 'shell')!.function;
    expect(shell.description).not.toContain('sandbox');

    writeConfig({ sandbox: { failIfUnavailable: true } });
    const strict = await brain(['-p', 'x', ...endpoint()]);
    expect(strict.code).toBe(1);
    expect(strict.stderr).toContain('The sandbox is available on macOS and Linux only');
    expect(model.requests).toHaveLength(2);
  });
});

describe('sub-agents at the same time', () => {
  it('lets tasks share a turn and gives every other call the stage to itself, in order', async () => {
    const lock = new CallLock(2);
    const events: string[] = [];
    const releases: Record<string, () => void> = {};
    const start = (name: string, shared: boolean) => void lock.acquire(shared).then((release) => (events.push(name), (releases[name] = release)));
    const settle = () => new Promise((r) => setTimeout(r, 5));

    start('task1', true);
    start('task2', true);
    start('task3', true); // over the limit of two at once
    start('edit', false);
    start('task4', true);
    await settle();
    expect(events).toEqual(['task1', 'task2']);
    releases.task1!();
    releases.task1!(); // giving the turn back twice counts once
    await settle();
    expect(events).toEqual(['task1', 'task2', 'task3']);
    releases.task2!();
    await settle();
    expect(events).toEqual(['task1', 'task2', 'task3']); // the edit waits for all tasks before it
    releases.task3!();
    await settle();
    expect(events).toEqual(['task1', 'task2', 'task3', 'edit']); // and the task after it waits for the edit
    releases.edit!();
    await settle();
    expect(events).toEqual(['task1', 'task2', 'task3', 'edit', 'task4']);
  });

  it('works on several tasks of one answer side by side', async () => {
    const { agent, text, spinners } = localAgent();
    const report = { text: 'REPORT', delayMs: 1500 };
    model.script = [
      {
        tools: [
          { name: 'task', args: { description: 'first job', prompt: 'Do the first.' } },
          { name: 'task', args: { description: 'second job', prompt: 'Do the second.' } },
          { name: 'write_file', args: { path: 'after.txt', content: 'written after the tasks\n' } },
        ],
      },
      report,
      report,
      { text: 'Both are done.' },
    ];
    const started = Date.now();
    expect(await agent.send('do both', never())).toBe('ok');
    const elapsed = Date.now() - started;
    // One after the other they would take at least three seconds.
    expect(elapsed).toBeLessThan(2800);

    expect(model.requests).toHaveLength(4);
    expect(model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content).split('\n\n(Sub-agent')[0])).toEqual(['REPORT', 'REPORT', 'Created after.txt (1 line).']);
    // Their lines say whose they are, and the file was written only after both had finished.
    const log = text();
    expect(log).toContain('first job: 0 tool calls');
    expect(log).toContain('second job: 0 tool calls');
    expect(log).toContain('first job: REPORT');
    expect(log.indexOf('Write after.txt')).toBeGreaterThan(log.indexOf('second job: 0 tool calls'));
    expect(readFileSync(join(workDir, 'after.txt'), 'utf8')).toBe('written after the tasks\n');
    // The spinner counts them as soon as the second one starts, also when neither calls a tool.
    expect(spinners).toContain('2 sub-agents working');
  });

  it('keeps a single task unlabelled', async () => {
    const { agent, text, spinners } = localAgent();
    model.script = [{ tool: { name: 'task', args: { description: 'only job', prompt: 'Do it.' } } }, { text: 'REPORT' }, { text: 'Done.' }];
    await agent.send('go', never());
    expect(text()).toContain('0 tool calls');
    expect(text()).not.toContain('only job: ');
    expect(spinners).toContain('Sub-agent working');
    expect(spinners.join()).not.toContain('sub-agents working');
  });
});

// ---------------------------------------------------------------------------------------------

describe('images from the clipboard', () => {
  it('attaches each pasted image under the name it has in the message', async () => {
    const files = ['one.png', 'two.png'].map((name) => {
      writeFileSync(join(workDir, name), PNG);
      return join(workDir, name);
    });
    const pasted = files.map((file, i) => ({ file, label: `[Image #${i + 1}]` }));
    const found = await attachMentions('compare [Image #1] with [Image #2]', workDir, new Map(), pasted);
    expect(found.images.map((image) => image.path)).toEqual(['[Image #1]', '[Image #2]']);
    expect(found.attached).toEqual([
      { path: '[Image #1]', kind: 'image', count: PNG.length },
      { path: '[Image #2]', kind: 'image', count: PNG.length },
    ]);
    expect(found.text).toBe('compare [Image #1] with [Image #2]');

    const { agent, text } = localAgent();
    model.script = [{ text: 'They are the same.' }];
    await agent.send('compare [Image #1] with [Image #2]', never(), { images: pasted });
    const content = partsOf(model.lastMessages.at(-1));
    expect(content.filter((part) => part.type !== 'text')).toHaveLength(2);
    expect(content[0]!.text).toContain('compare [Image #1] with [Image #2]');
    expect(text()).toContain('attached [Image #1] (image, ');
  });

  it('takes a paste without text as a request for the image in the clipboard', () => {
    const forwarded: string[] = [];
    let empty = 0;
    const filter = new PasteFilter((text) => forwarded.push(text));
    filter.onEmptyPaste = () => empty++;
    filter.feed('\x1b[200~\x1b[201~');
    filter.feed('\x1b[200~ \n\x1b[201~');
    expect(empty).toBe(2);
    filter.feed('\x1b[200~text\x1b[201~');
    expect(empty).toBe(2);
    expect(forwarded).toEqual(['text']);
  });
});
