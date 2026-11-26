import { describe, expect, it } from 'vitest';
import { permissionRule, toolNames, toolPattern } from '../src/compat.js';

describe('toolNames', () => {
  it('is undefined without a list', () => {
    expect(toolNames(undefined)).toBeUndefined();
  });

  it("translates Claude Code's tool names, drops limits and blanks, and keeps unknown names", () => {
    expect(toolNames(['Read', ' Bash(git add:*) ', '', '  ', 'my_tool', 'grep', 'KillBash', 'Agent'])).toEqual([
      'read_file',
      'shell',
      'shell_output',
      'shell_stop',
      'my_tool',
      'grep',
      'task',
    ]);
  });

  it('names each tool once', () => {
    expect(toolNames(['Edit', 'MultiEdit', 'edit'])).toEqual(['edit_file']);
  });
});

describe('permissionRule', () => {
  it('is undefined for an empty entry and for tools that need no rule', () => {
    expect(permissionRule('   ')).toBeUndefined();
    expect(permissionRule('Read')).toBeUndefined();
    expect(permissionRule('Grep(src/**)')).toBeUndefined();
    // Forbidding some reading forbids reading outside the project, the only reading that is asked about.
    for (const tool of ['Read(./.env)', 'Grep(src/**)', 'Glob(src/*.ts)', 'LS(x)']) expect(permissionRule(tool, true)).toBe('read');
    expect(permissionRule('Read', true)).toBeUndefined();
    expect(permissionRule('Task(x)', true)).toBeUndefined();
  });

  it("passes brain's own rules through", () => {
    expect(permissionRule('edit')).toBe('edit');
    expect(permissionRule(' shell:git status ')).toBe('shell:git status');
    expect(permissionRule('web:example.com')).toBe('web:example.com');
    expect(permissionRule('read')).toBe('read');
  });

  it('turns shell tools into shell rules, with the command they are limited to', () => {
    expect(permissionRule('Bash')).toBe('shell');
    expect(permissionRule('Bash(Git Add:*)')).toBe('shell:git add');
    expect(permissionRule('PowerShell(npm run *)')).toBe('shell:npm run');
    expect(permissionRule('Bash(*)')).toBe('shell');
  });

  it('turns every tool that changes files into "edit"', () => {
    for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) expect(permissionRule(tool)).toBe('edit');
    // A rule for some paths cannot be said: allowing would allow every change, forbidding forbids every one.
    expect(permissionRule('Write(src/**)')).toBeUndefined();
    expect(permissionRule('Edit(src/**)', true)).toBe('edit');
  });

  it('turns web tools into web rules, with the domain where one is named', () => {
    expect(permissionRule('WebFetch')).toBe('web');
    expect(permissionRule('WebFetch(domain: Example.COM)')).toBe('web:example.com');
    expect(permissionRule('WebFetch(https://example.com)')).toBeUndefined();
    expect(permissionRule('WebFetch(https://example.com)', true)).toBe('web');
    expect(permissionRule('WebSearch')).toBe('web');
  });

  it('turns MCP tool names into MCP rules', () => {
    expect(permissionRule('mcp__GitHub__create_issue')).toBe('mcp:github/create_issue');
    expect(permissionRule('mcp__my_server')).toBe('mcp:my_server');
  });
});

describe('toolPattern', () => {
  it('leaves no pattern and "*" alone', () => {
    expect(toolPattern(undefined)).toBeUndefined();
    expect(toolPattern('')).toBe('');
    expect(toolPattern('*')).toBe('*');
  });

  it('leaves real regular expressions alone', () => {
    expect(toolPattern('Edit.*')).toBe('Edit.*');
    expect(toolPattern('mcp__.*')).toBe('mcp__.*');
  });

  it('translates lists of names, each name once, and keeps unknown names', () => {
    expect(toolPattern('Edit|Write')).toBe('edit_file|write_file');
    expect(toolPattern('Bash|PowerShell|custom')).toBe('shell|shell_output|shell_stop|custom');
  });
});
