import { spawn } from 'node:child_process';

/**
 * Puts text into the clipboard of the computer. Where a program for that exists (clip on
 * Windows, pbcopy on macOS, wl-copy, xclip or xsel on Linux) it is used; the terminal is
 * asked as well (OSC 52), which also works over SSH where the terminal supports it.
 */

/** What copying needs from the computer; replaced in tests. */
export interface ClipboardSystem {
  /** Starts a program, writes `input` to its standard input, and tells whether it ended well. */
  writeTo: (file: string, args: string[], input: Buffer) => Promise<boolean>;
  /** Where the OSC 52 request goes when no program worked: the terminal, if there is one. */
  terminal: { isTTY?: boolean; write: (text: string) => unknown };
}

/** A program that puts its standard input into the clipboard. */
interface ClipboardProgram {
  file: string;
  args: string[];
  encoding: BufferEncoding;
}

/** The programs to try, in order, on each kind of system. */
function clipboardPrograms(platform: NodeJS.Platform): ClipboardProgram[] {
  // clip.exe reads UTF-16 with a byte order mark; without the mark it takes the text for the old code page.
  if (platform === 'win32') return [{ file: 'clip', args: [], encoding: 'utf16le' }];
  if (platform === 'darwin') return [{ file: 'pbcopy', args: [], encoding: 'utf8' }];
  return [
    { file: 'wl-copy', args: [], encoding: 'utf8' },
    { file: 'xclip', args: ['-selection', 'clipboard'], encoding: 'utf8' },
    { file: 'xsel', args: ['--clipboard', '--input'], encoding: 'utf8' },
  ];
}

const realSystem: ClipboardSystem = { writeTo: writeToProgram, terminal: process.stderr };

/** Resolves to true when one of the ways worked. */
export async function copyToClipboard(text: string, platform: NodeJS.Platform = process.platform, system: ClipboardSystem = realSystem): Promise<boolean> {
  for (const program of clipboardPrograms(platform)) {
    const input = Buffer.from(program.encoding === 'utf16le' ? `\uFEFF${text}` : text, program.encoding);
    if (await system.writeTo(program.file, program.args, input)) return true;
  }
  if (system.terminal.isTTY) {
    system.terminal.write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`);
    return true;
  }
  return false;
}

/** Starts a program, writes `input` to its standard input, and resolves to true when it ends with code 0. */
export function writeToProgram(file: string, args: string[], input: Buffer): Promise<boolean> {
  return new Promise((done) => {
    try {
      const child = spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child.on('error', () => done(false));
      child.on('close', (code) => done(code === 0));
      // A program that ends before it read everything closes the pipe: it did not take the text.
      child.stdin.on('error', () => done(false));
      child.stdin.end(input);
    } catch {
      // Arguments the system cannot pass on at all.
      done(false);
    }
  });
}
