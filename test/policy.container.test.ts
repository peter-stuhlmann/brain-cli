import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DENIED, FORBIDDEN } from '../src/approval.js';
import { policyPath } from '../src/policy.js';
import { FakeModel, removeDir, runBrain } from './helpers.js';

/**
 * The settings of an administrator, tried on a whole run of brain. The file they come from is
 * one for the whole computer and only an administrator can write it. So this test runs only
 * in a throwaway container as root, and by itself, because the file would get in the way of
 * every other test that runs at the same time:
 *
 *     BRAIN_TEST_POLICY=1 npx vitest run test/policy.container.test.ts
 */
const inContainer = process.env.BRAIN_TEST_POLICY === '1' && process.platform === 'linux' && process.getuid?.() === 0;

const model = new FakeModel();
let workDir: string;

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'brain-policy-'));
  await model.start();
});
afterEach(async () => {
  await model.stop();
  await removeDir(workDir);
});

describe('settings of an administrator', () => {
  it.runIf(inContainer)('hold for a whole run of brain', async () => {
    const brain = (args: string[]) => runBrain(workDir, [...args, '--base-url', model.baseURL, '--model', 'm']);
    const toolResults = () => model.lastMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    const file = policyPath();
    mkdirSync(join(file, '..'), { recursive: true });
    try {
      writeFileSync(
        file,
        JSON.stringify({
          permissions: { deny: ['Bash(rm:*)'], disableBypassPermissionsMode: 'disable' },
          allowManagedHooksOnly: true,
          allowManagedPermissionRulesOnly: true,
          deniedMcpServers: ['blocked'],
          hooks: { UserPromptSubmit: [{ command: 'echo "Policy: be careful."' }] },
        }),
      );
      mkdirSync(join(workDir, '.brain-config'), { recursive: true });
      writeFileSync(
        join(workDir, '.brain-config', 'config.json'),
        JSON.stringify({
          profiles: {},
          permissions: { allow: ['shell'] },
          hooks: { UserPromptSubmit: [{ command: 'echo "My own hook."' }] },
          mcpServers: { blocked: { command: 'node', args: ['-e', '1'] } },
        }),
      );
      model.script = [{ tool: { name: 'shell', args: { command: 'rm -rf x' } } }, { tool: { name: 'shell', args: { command: 'touch made.txt' } } }, { text: 'done' }];
      const r = await brain(['-p', 'x', '--yes']);
      expect(r.stderr).toContain('--yes is switched off by the administrator');
      expect(r.stderr).toContain('MCP server "blocked" is not started: the administrator has blocked it.');
      const results = toolResults();
      expect(results[0]).toContain(`${FORBIDDEN} (shell:rm)`);
      // Neither --yes nor the user's own "allow" rule counts, and nobody can be asked: denied.
      expect(results[1]).toBe(DENIED);
      expect(existsSync(join(workDir, 'made.txt'))).toBe(false);
      const first = String(model.requests[0]!.body.messages.filter((m) => m.role === 'user').at(-1)!.content);
      expect(first).toContain('Policy: be careful.');
      expect(first).not.toContain('My own hook.');

      // A file that cannot be understood stops brain rather than letting it run without the rules.
      writeFileSync(file, '{ broken');
      const broken = await brain(['-p', 'x']);
      expect(broken.code).toBe(1);
      expect(broken.stderr).toContain('The settings of the administrator');
      expect(model.requests).toHaveLength(3);
    } finally {
      rmSync(file, { force: true });
    }
  });
});
