import { describe, expect, it } from 'vitest';
import { copyToClipboard, writeToProgram, type ClipboardSystem } from '../src/clipboard.js';

/** A system whose programs succeed when their name is in `working`, and whose terminal records what it is sent. */
function fakeSystem(working: string[], isTTY = false) {
  const started: Array<{ file: string; args: string[]; input: Buffer }> = [];
  const written: string[] = [];
  const system: ClipboardSystem = {
    writeTo: async (file, args, input) => {
      started.push({ file, args, input });
      return working.includes(file);
    },
    terminal: { isTTY, write: (text) => written.push(text) },
  };
  return { system, started, written };
}

describe('copyToClipboard', () => {
  it('uses clip on Windows, with the text as UTF-16 behind a byte order mark', async () => {
    const { system, started, written } = fakeSystem(['clip']);
    expect(await copyToClipboard('Grüße', 'win32', system)).toBe(true);
    expect(started).toEqual([{ file: 'clip', args: [], input: Buffer.from('\uFEFFGrüße', 'utf16le') }]);
    expect(written).toEqual([]);
  });

  it('uses pbcopy on macOS, with the text as UTF-8', async () => {
    const { system, started } = fakeSystem(['pbcopy']);
    expect(await copyToClipboard('Grüße', 'darwin', system)).toBe(true);
    expect(started).toEqual([{ file: 'pbcopy', args: [], input: Buffer.from('Grüße', 'utf8') }]);
  });

  it('tries wl-copy, xclip and xsel on Linux, in that order, until one works', async () => {
    const { system, started } = fakeSystem(['xclip']);
    expect(await copyToClipboard('x', 'linux', system)).toBe(true);
    expect(started.map(({ file, args }) => [file, ...args])).toEqual([['wl-copy'], ['xclip', '-selection', 'clipboard']]);
  });

  it('asks the terminal (OSC 52) when no program works and there is a terminal', async () => {
    const { system, started, written } = fakeSystem([], true);
    expect(await copyToClipboard('hi ü', 'linux', system)).toBe(true);
    expect(started.map(({ file }) => file)).toEqual(['wl-copy', 'xclip', 'xsel']);
    expect(written).toEqual([`\x1b]52;c;${Buffer.from('hi ü').toString('base64')}\x07`]);
  });

  it('fails when no program works and there is no terminal', async () => {
    const { system, written } = fakeSystem([], false);
    expect(await copyToClipboard('x', 'darwin', system)).toBe(false);
    expect(written).toEqual([]);
  });
});

describe('writeToProgram', () => {
  /** Runs Node with a script: a program that is sure to be there. */
  const node = (script: string) => [process.execPath, ['-e', script]] as const;

  it('hands the input to the program and is true when it ends with code 0', async () => {
    const [file, args] = node('let n=0;process.stdin.on("data",d=>n+=d.length).on("end",()=>process.exit(n===5?0:3))');
    expect(await writeToProgram(file, [...args], Buffer.from('hello'))).toBe(true);
  });

  it('is false when the program ends with another code', async () => {
    const [file, args] = node('process.stdin.resume();process.stdin.on("end",()=>process.exit(2))');
    expect(await writeToProgram(file, [...args], Buffer.from('x'))).toBe(false);
  });

  it('is false when the program does not exist', async () => {
    expect(await writeToProgram('brain-no-such-program-for-tests', [], Buffer.from('x'))).toBe(false);
  });

  it('is false when the program ends without taking the text', async () => {
    const [file, args] = node('process.exit(0)');
    expect(await writeToProgram(file, [...args], Buffer.alloc(16 * 1024 * 1024, 'x'))).toBe(false);
  });

  it('is false when the program cannot even be started', async () => {
    expect(await writeToProgram('bad\0name', [], Buffer.from('x'))).toBe(false);
  });
});
