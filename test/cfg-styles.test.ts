import { describe, expect, it } from 'vitest';
import { findStyle, loadOutputStyles } from '../src/styles.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-styles-');

describe('loadOutputStyles', () => {
  it('has the built-in styles, the default one without text', () => {
    const { styles, problems } = loadOutputStyles(scratch.root);
    expect(styles.map((style) => style.name)).toEqual(['default', 'concise', 'explanatory', 'learning', 'proactive']);
    expect(styles[0]).toMatchObject({ prompt: '', keepCodingInstructions: true, source: 'built-in' });
    expect(styles.slice(1).every((style) => style.prompt.startsWith(`Output style: ${style.name}.`))).toBe(true);
    expect(problems).toEqual([]);
  });

  it("adds the user's, the plugins' and the project's; a later one replaces one of the same name in any case", () => {
    const cwd = scratch.folder('project');
    const terse = scratch.write('config/output-styles/terse.md', '---\nname: Terse\ndescription: Few words.\nkeep-coding-instructions: true\n---\nBe terse.');
    scratch.write('config/output-styles/Concise.md', 'My own concise.');
    scratch.write('config/output-styles/notes.txt', 'not a style');
    const pluginDir = scratch.folder('plugin-styles');
    scratch.write('plugin-styles/fancy.md', 'Be fancy.');
    scratch.write('project/.brain/output-styles/TERSE.md', '---\nname: terse\n---\nThe project is terser.');
    const { styles, problems } = loadOutputStyles(cwd, [{ plugin: 'kit', dir: pluginDir }]);
    expect(problems).toEqual([]);
    expect(styles.map((style) => [style.name, style.source, style.description, style.keepCodingInstructions])).toEqual([
      ['default', 'built-in', 'brain as it is: gets the work done and reports briefly', true],
      ['Concise', 'user', 'a style of yours', false],
      ['explanatory', 'built-in', 'explains why it does things the way it does while it works', true],
      ['learning', 'built-in', 'works together with you: leaves small, instructive pieces for you to write', true],
      ['proactive', 'built-in', 'takes the next sensible step on its own instead of asking', true],
      ['terse', 'project', 'a style of this project', false],
      ['kit:fancy', 'plugin', 'a style of a plugin', false],
    ]);
    expect(findStyle(styles, 'TERSE')).toMatchObject({ prompt: 'The project is terser.', file: scratch.at('project', '.brain', 'output-styles', 'TERSE.md') });
    expect(terse).toContain('terse.md');
  });

  it('names the files it cannot use', () => {
    const empty = scratch.write('config/output-styles/empty.md', '---\nname: empty\n---\n  ');
    const folder = scratch.folder('config', 'output-styles', 'folder.md');
    const { problems } = loadOutputStyles(scratch.root);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toBe(`Output style ${empty} is ignored: it has no text.`);
    expect(problems[1]).toContain(`Output style ${folder} is ignored: EISDIR`);
  });
});

describe('findStyle', () => {
  it('finds a style by its name in any case, and the default one without a name', () => {
    const { styles } = loadOutputStyles(scratch.root);
    expect(findStyle(styles, ' Concise ')?.name).toBe('concise');
    expect(findStyle(styles, undefined)?.name).toBe('default');
    expect(findStyle(styles, 'missing')).toBeUndefined();
  });
});
