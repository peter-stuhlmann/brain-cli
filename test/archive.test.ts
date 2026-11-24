import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveError, extractTarGz, extractZip } from '../src/archive.js';

let work: string;
/** Where the tests unpack to: two levels down, so that a path that climbs out still ends in the test folder. */
const target = () => join(work, 'a', 'target');
const read = (file: string) => readFileSync(join(target(), file), 'utf8');

/** Every file below a folder, as paths with forward slashes, sorted. */
function tree(dir: string): string[] {
  const paths = readdirSync(dir, { recursive: true }) as string[];
  return paths.filter((path) => statSync(join(dir, path)).isFile()).map((path) => path.replaceAll('\\', '/')).sort();
}

/** Damages `data` by inverting the bits of its byte at `offset`, which must be inside it. */
function flipByte(data: Buffer, offset: number): void {
  data.writeUInt8(data.readUInt8(offset) ^ 0xff, offset);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipItem {
  name: string;
  data?: string | Buffer;
  /** 0 keeps the bytes as they are (the default), 8 deflates them. Anything else is written into the header only. */
  method?: number;
  flags?: number;
  /** A Unix mode. Giving one also marks the entry as made on Unix. */
  mode?: number;
  /** A size to state instead of the true one. */
  size?: number;
  /** The bytes to store instead of the ones the method makes of the data. */
  packed?: Buffer;
}

/** Builds a ZIP archive: each file with its header, then the list of entries, then the record that ends it. */
function zip(items: ZipItem[]): Buffer {
  const files: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name);
    const data = Buffer.from(item.data ?? '');
    const method = item.method ?? 0;
    const packed = item.packed ?? (method === 8 ? deflateRawSync(data) : data);
    const flags = item.flags ?? 0x800;
    const size = item.size ?? data.length;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(name.length, 26);

    const listed = Buffer.alloc(46);
    listed.writeUInt32LE(0x02014b50, 0);
    listed.writeUInt16LE(item.mode === undefined ? 20 : 0x0314, 4);
    listed.writeUInt16LE(20, 6);
    listed.writeUInt16LE(flags, 8);
    listed.writeUInt16LE(method, 10);
    listed.writeUInt32LE(crc32(data), 16);
    listed.writeUInt32LE(packed.length, 20);
    listed.writeUInt32LE(size, 24);
    listed.writeUInt16LE(name.length, 28);
    listed.writeUInt32LE(((item.mode ?? 0) << 16) >>> 0, 38);
    listed.writeUInt32LE(offset, 42);

    files.push(header, name, packed);
    list.push(listed, name);
    offset += header.length + name.length + packed.length;
  }
  const listBytes = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(listBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, listBytes, end]);
}

interface TarItem {
  /** Cut off after 100 bytes, which is all the field holds. */
  name: string;
  data?: string | Buffer;
  /** '0' a file (the default), '5' a folder, '2' a symbolic link, '1' a hard link, '3' a device, 'x' and 'g' pax headers, 'L' a GNU long name. */
  type?: string;
  /** The ustar field for the front of a long path. */
  prefix?: string;
  link?: string;
  mode?: number;
  /** A size to state instead of the true one. */
  size?: number;
  /** Bytes written into the header at these offsets after all else, before the checksum is made. */
  raw?: Array<[offset: number, bytes: string | Buffer]>;
}

const octal = (value: number, width: number) => value.toString(8).padStart(width, '0');

/** One entry of a tar archive: its header block and its content, filled up to whole blocks. */
function tarEntry(item: TarItem): Buffer {
  const data = Buffer.from(item.data ?? '');
  const header = Buffer.alloc(512);
  header.write(item.name, 0, 100);
  header.write(octal(item.mode ?? 0o644, 7), 100);
  header.write(octal(0, 7), 108);
  header.write(octal(0, 7), 116);
  header.write(octal(item.size ?? data.length, 11), 124);
  header.write(octal(0, 11), 136);
  header.fill(' ', 148, 156);
  header.write(item.type ?? '0', 156);
  header.write(item.link ?? '', 157, 100);
  header.write('ustar', 257);
  header.write('00', 263);
  header.write(item.prefix ?? '', 345, 155);
  for (const [offset, bytes] of item.raw ?? []) Buffer.from(bytes).copy(header, offset);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(octal(sum, 6), 148);
  header[154] = 0;
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/** The bytes of a tar archive, ended the way tar ends one: with two empty blocks. */
const tar = (items: TarItem[]) => Buffer.concat([...items.map(tarEntry), Buffer.alloc(1024)]);
const tgz = (items: TarItem[]) => gzipSync(tar(items));

/** A pax header: records that say about the next entry what does not fit its own header. */
function pax(records: Record<string, string>, type = 'x'): TarItem {
  const lines = Object.entries(records).map(([key, value]) => {
    const body = ` ${key}=${value}\n`;
    const bytes = Buffer.byteLength(body);
    let length = bytes + 1;
    while (String(length).length + bytes !== length) length++;
    return `${length}${body}`;
  });
  return { name: 'PaxHeader/entry', type, data: lines.join('') };
}

/** Bytes that are no archive of any kind, the same on every run. */
const garbage = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37 + 11) % 251));

const MB = 1024 * 1024;

/** Where the list of entries of a ZIP archive starts, as the record at its end says. */
const listStart = (archive: Buffer) => archive.readUInt32LE(archive.length - 22 + 16);

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'brain-archive-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('extractZip', () => {
  it('unpacks nested folders, stored and deflated entries', () => {
    const long = 'brain '.repeat(2000);
    const archive = zip([
      { name: 'plugin.json', data: '{"name":"demo"}' },
      { name: 'skills/hello/SKILL.md', data: long, method: 8 },
      { name: 'skills/hello/assets/logo.bin', data: Buffer.from([0, 1, 2, 255]) },
      { name: 'empty.txt', method: 8 },
    ]);
    expect(archive.length).toBeLessThan(long.length);
    expect(extractZip(archive, target())).toEqual(['empty.txt', 'plugin.json', 'skills/hello/SKILL.md', 'skills/hello/assets/logo.bin']);
    expect(tree(target())).toEqual(['empty.txt', 'plugin.json', 'skills/hello/SKILL.md', 'skills/hello/assets/logo.bin']);
    expect(read('plugin.json')).toBe('{"name":"demo"}');
    expect(read('skills/hello/SKILL.md')).toBe(long);
    expect(readFileSync(join(target(), 'skills/hello/assets/logo.bin'))).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(read('empty.txt')).toBe('');
  });

  it('reads the archive from a file and replaces what was unpacked before', () => {
    const file = join(work, 'plugin.zip');
    writeFileSync(file, zip([{ name: 'a.txt', data: 'first' }, { name: 'b.txt', data: 'kept' }]));
    expect(extractZip(file, target())).toEqual(['a.txt', 'b.txt']);
    writeFileSync(file, zip([{ name: 'a.txt', data: 'second', method: 8 }]));
    expect(extractZip(file, target())).toEqual(['a.txt']);
    expect([read('a.txt'), read('b.txt')]).toEqual(['second', 'kept']);
  });

  it('makes the folder of a directory entry and does not list it', () => {
    const archive = zip([{ name: 'docs/' }, { name: 'docs/empty/' }, { name: 'docs/a.txt', data: 'a' }]);
    expect(extractZip(archive, target())).toEqual(['docs/a.txt']);
    expect(statSync(join(target(), 'docs/empty')).isDirectory()).toBe(true);
    expect(readdirSync(join(target(), 'docs/empty'))).toEqual([]);
  });

  it('unpacks into folders that are there already', () => {
    const archive = zip([{ name: 'docs/deep/a.txt', data: 'first' }]);
    expect(extractZip(archive, target())).toEqual(['docs/deep/a.txt']);
    expect(extractZip(zip([{ name: 'docs/deep/a.txt', data: 'second' }, { name: 'docs/b.txt', data: 'b' }]), target())).toEqual(['docs/b.txt', 'docs/deep/a.txt']);
    expect(read('docs/deep/a.txt')).toBe('second');
  });

  it('reads file names as UTF-8 and a backslash as a separator', () => {
    const archive = zip([{ name: 'grüße/日本語.txt', data: 'héllo' }, { name: 'win\\style.txt', data: 'w' }]);
    expect(extractZip(archive, target())).toEqual(['grüße/日本語.txt', 'win/style.txt']);
    expect(read('grüße/日本語.txt')).toBe('héllo');
    expect(tree(target())).toEqual(['grüße/日本語.txt', 'win/style.txt']);
  });

  it('makes the target folder for an archive with nothing in it', () => {
    expect(extractZip(zip([]), target())).toEqual([]);
    expect(readdirSync(target())).toEqual([]);
  });

  it('leaves out a symbolic link', () => {
    const archive = zip([{ name: 'link', data: '../../outside', mode: 0o120777 }, { name: 'real.txt', data: 'real', mode: 0o100644 }]);
    expect(extractZip(archive, target())).toEqual(['real.txt']);
    expect(readdirSync(target())).toEqual(['real.txt']);
  });

  it('refuses encrypted entries', () => {
    const archive = zip([{ name: 'good.txt', data: 'fine' }, { name: 'secret.txt', data: 'x', flags: 0x801 }]);
    expect(() => extractZip(archive, target())).toThrow(ArchiveError);
    expect(() => extractZip(archive, target())).toThrow(/encrypted/);
    expect(tree(work)).toEqual([]);
  });

  it('refuses a compression method it does not know', () => {
    const archive = zip([{ name: 'good.txt', data: 'fine' }, { name: 'bzip2.txt', data: 'x', method: 12 }]);
    expect(() => extractZip(archive, target())).toThrow(ArchiveError);
    expect(() => extractZip(archive, target())).toThrow(/compression method 12/);
    expect(tree(work)).toEqual([]);
  });

  it('refuses ZIP64 archives', () => {
    const plain = zip([{ name: 'a.txt', data: 'a' }]);
    const end = plain.length - 22;
    const counted = Buffer.from(plain);
    counted.writeUInt16LE(0xffff, end + 10);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    const located = Buffer.concat([plain.subarray(0, end), locator, plain.subarray(end)]);
    for (const archive of [counted, located]) {
      expect(() => extractZip(archive, target())).toThrow(ArchiveError);
      expect(() => extractZip(archive, target())).toThrow(/ZIP64/);
    }
    expect(tree(work)).toEqual([]);
  });

  it('refuses more than the limit, by the sizes stated and by the real ones', () => {
    const archive = zip([{ name: 'a.txt', data: 'x'.repeat(600), method: 8 }, { name: 'b.txt', data: 'y'.repeat(600) }]);
    expect(() => extractZip(archive, target(), { maxBytes: 1000 })).toThrow(ArchiveError);
    expect(() => extractZip(archive, target(), { maxBytes: 1000 })).toThrow(/more than 1000 bytes/);
    expect(tree(work)).toEqual([]);
    expect(extractZip(archive, target(), { maxBytes: 1200 })).toEqual(['a.txt', 'b.txt']);

    const lying = zip([{ name: 'bomb.bin', data: Buffer.alloc(1024 * 1024), method: 8, size: 10 }]);
    expect(lying.length).toBeLessThan(5000);
    expect(() => extractZip(lying, target(), { maxBytes: 1000 })).toThrow(ArchiveError);
    expect(tree(target())).toEqual(['a.txt', 'b.txt']);
  });

  it('refuses a file that does not match its checksum', () => {
    const archive = zip([{ name: 'a.txt', data: 'hello world' }]);
    flipByte(archive, archive.indexOf('hello world'));
    expect(() => extractZip(archive, target())).toThrow(ArchiveError);
    expect(tree(work)).toEqual([]);
  });

  it('states a limit of a megabyte or more in megabytes, and uses 200 MB without a usable one', () => {
    const big = (size: number) => zip([{ name: 'big.bin', data: 'x', size }]);
    expect(() => extractZip(big(MB + 1), target(), { maxBytes: MB })).toThrow('the archive unpacks to more than 1 MB');
    expect(() => extractZip(big(3 * MB), target(), { maxBytes: 2.5 * MB })).toThrow('the archive unpacks to more than 2 MB');
    for (const options of [undefined, {}, { maxBytes: -1 }, { maxBytes: Number.NaN }]) {
      expect(() => extractZip(big(200 * MB + 1), target(), options)).toThrow('the archive unpacks to more than 200 MB');
    }
    expect(tree(work)).toEqual([]);
  });

  it('skips an entry that names the target folder itself', () => {
    expect(extractZip(zip([{ name: './' }, { name: '.', data: 'no name' }, { name: 'a.txt', data: 'a' }]), target())).toEqual(['a.txt']);
    expect(tree(target())).toEqual(['a.txt']);
  });

  it('unpacks a program like every other file', () => {
    const archive = zip([{ name: 'bin/run.sh', data: '#!/bin/sh', mode: 0o100755 }, { name: 'notes.txt', data: 'x', mode: 0o100644 }]);
    expect(extractZip(archive, target())).toEqual(['bin/run.sh', 'notes.txt']);
    expect(read('bin/run.sh')).toBe('#!/bin/sh');
  });

  it('says so when the target folder cannot be made', () => {
    writeFileSync(join(work, 'a'), 'a file where the folder should be');
    expect(() => extractZip(zip([{ name: 'a.txt', data: 'a' }]), target())).toThrow(ArchiveError);
    expect(() => extractZip(zip([{ name: 'a.txt', data: 'a' }]), target())).toThrow(`cannot unpack into ${target()}:`);
  });

  it('refuses a file whose content is not where the list says', () => {
    const misplaced = zip([{ name: 'a.txt', data: 'hello' }]);
    misplaced.writeUInt32LE(0x12345678, 0);
    const beyond = zip([{ name: 'a.txt', data: 'hello' }]);
    beyond.writeUInt32LE(beyond.length, listStart(beyond) + 42);
    for (const archive of [misplaced, beyond]) expect(() => extractZip(archive, target())).toThrow('damaged zip archive: a.txt is not where it should be');
    const cutShort = zip([{ name: 'a.txt', data: 'hello' }]);
    cutShort.writeUInt16LE(0xffff, 28);
    expect(() => extractZip(cutShort, target())).toThrow('damaged zip archive: a.txt is cut short');
    expect(tree(work)).toEqual([]);
  });

  it('refuses a file that cannot be inflated', () => {
    const archive = zip([{ name: 'a.txt', data: 'hello', method: 8, packed: Buffer.from([0xff, 0xff, 0xff, 0xff]) }]);
    expect(() => extractZip(archive, target())).toThrow('damaged zip archive: a.txt cannot be unpacked');
    expect(tree(work)).toEqual([]);
  });

  it('refuses an archive in several parts', () => {
    for (const field of [4, 6]) {
      const archive = zip([{ name: 'a.txt', data: 'a' }]);
      archive.writeUInt16LE(1, archive.length - 22 + field);
      expect(() => extractZip(archive, target())).toThrow('zip archives in several parts are not supported');
    }
  });

  it('refuses a list of entries that cannot be read', () => {
    const tooLong = zip([{ name: 'a.txt', data: 'a' }]);
    tooLong.writeUInt32LE(1000, tooLong.length - 22 + 12);
    const tooMany = zip([{ name: 'a.txt', data: 'a' }]);
    tooMany.writeUInt16LE(2, tooMany.length - 22 + 10);
    const unsigned = zip([{ name: 'a.txt', data: 'a' }]);
    unsigned.writeUInt32LE(0, listStart(unsigned));
    const longExtra = zip([{ name: 'a.txt', data: 'a' }]);
    longExtra.writeUInt16LE(0xffff, listStart(longExtra) + 30);
    for (const archive of [tooLong, tooMany, unsigned, longExtra]) {
      expect(() => extractZip(archive, target())).toThrow('damaged zip archive: its list of entries cannot be read');
    }
    expect(tree(work)).toEqual([]);
  });

  it('refuses an entry whose sizes or place are kept in ZIP64 fields', () => {
    for (const field of [20, 24, 42]) {
      const archive = zip([{ name: 'a.txt', data: 'a' }]);
      archive.writeUInt32LE(0xffffffff, listStart(archive) + field);
      expect(() => extractZip(archive, target())).toThrow('ZIP64 archives are not supported');
    }
  });

  it('refuses what is not a zip archive', () => {
    const whole = zip([{ name: 'a.txt', data: 'a' }]);
    const inputs = [garbage, Buffer.alloc(0), Buffer.from('this is not an archive'), whole.subarray(0, whole.length - 10), tgz([{ name: 'a.txt', data: 'a' }])];
    for (const input of inputs) expect(() => extractZip(input, target())).toThrow(ArchiveError);
    expect(() => extractZip(garbage, target())).toThrow(/not a zip archive/);
    expect(() => extractZip(join(work, 'missing.zip'), target())).toThrow(ArchiveError);
    expect(tree(work)).toEqual([]);
  });
});

describe('extractTarGz', () => {
  it('unpacks nested folders', () => {
    const archive = tgz([
      { name: './', type: '5' },
      { name: 'skills/', type: '5' },
      { name: 'skills/hello/SKILL.md', data: '# hello' },
      { name: './plugin.json', data: '{}' },
      { name: 'docs/empty/', type: '5', size: 4096 },
      { name: 'big.txt', data: 'tar '.repeat(700) },
    ]);
    expect(extractTarGz(archive, target())).toEqual(['big.txt', 'plugin.json', 'skills/hello/SKILL.md']);
    expect(tree(target())).toEqual(['big.txt', 'plugin.json', 'skills/hello/SKILL.md']);
    expect(read('skills/hello/SKILL.md')).toBe('# hello');
    expect(read('big.txt')).toBe('tar '.repeat(700));
    expect(statSync(join(target(), 'docs/empty')).isDirectory()).toBe(true);
  });

  it('reads the archive from a file', () => {
    const file = join(work, 'plugin.tgz');
    writeFileSync(file, tgz([{ name: 'a.txt', data: 'from a file' }]));
    expect(extractTarGz(file, target())).toEqual(['a.txt']);
    expect(read('a.txt')).toBe('from a file');
  });

  it('strips the leading folder of an npm tarball', () => {
    const archive = tgz([
      { name: 'package/', type: '5' },
      { name: 'package/package.json', data: '{"name":"demo"}' },
      { name: 'package/skills/hello/SKILL.md', data: '# hello' },
      { name: 'top-level.txt', data: 'nothing is left of this path' },
    ]);
    expect(extractTarGz(archive, target(), { strip: 1 })).toEqual(['package.json', 'skills/hello/SKILL.md']);
    expect(tree(target())).toEqual(['package.json', 'skills/hello/SKILL.md']);
    expect(read('package.json')).toBe('{"name":"demo"}');
  });

  it('reads a long path from the ustar prefix field', () => {
    const prefix = `${'a'.repeat(50)}/${'b'.repeat(50)}`;
    const name = `${'c'.repeat(20)}/file.txt`;
    expect(`${prefix}/${name}`.length).toBeGreaterThan(100);
    expect(extractTarGz(tgz([{ name, prefix, data: 'deep' }]), target())).toEqual([`${prefix}/${name}`]);
    expect(read(`${prefix}/${name}`)).toBe('deep');
  });

  it('reads a long path from a pax header and skips a global one', () => {
    const path = `package/${'p'.repeat(60)}/${'q'.repeat(60)}/file.txt`;
    const archive = tgz([
      pax({ comment: 'for the whole archive', path: 'never-used.txt' }, 'g'),
      pax({ mtime: '1700000000.5', path }),
      { name: path, data: 'deep' },
      { name: 'package/after.txt', data: 'has its own name again' },
      pax({ path: 'package/ünï/cödé.txt' }),
      { name: 'package/ascii.txt', data: 'named in UTF-8' },
    ]);
    const unpacked = [path, 'package/after.txt', 'package/ünï/cödé.txt'].sort();
    expect(extractTarGz(archive, target())).toEqual(unpacked);
    expect(tree(target())).toEqual(unpacked);
    expect(read(path)).toBe('deep');
    expect(extractTarGz(archive, join(work, 'stripped'), { strip: 1 })).toEqual(unpacked.map((file) => file.slice('package/'.length)).sort());
  });

  it('reads a GNU long name', () => {
    const path = `${'g'.repeat(60)}/${'n'.repeat(60)}/file.txt`;
    const archive = tgz([{ name: '././@LongLink', type: 'L', data: `${path}\0` }, { name: path, data: 'deep' }, { name: 'after.txt', data: 'short' }]);
    expect(extractTarGz(archive, target())).toEqual(['after.txt', path].sort());
    expect(read(path)).toBe('deep');
  });

  it('leaves out symbolic links, hard links and devices', () => {
    const archive = tgz([
      { name: 'link', type: '2', link: '../../outside' },
      { name: 'hard', type: '1', link: 'real.txt' },
      { name: 'device', type: '3' },
      { name: 'pipe', type: '6' },
      { name: 'real.txt', data: 'real' },
      { name: 'link/inside.txt', data: 'stays inside' },
    ]);
    expect(extractTarGz(archive, target())).toEqual(['link/inside.txt', 'real.txt']);
    expect(readdirSync(target()).sort()).toEqual(['link', 'real.txt']);
    expect(lstatSync(join(target(), 'link')).isDirectory()).toBe(true);
    expect(tree(work)).toEqual(['a/target/link/inside.txt', 'a/target/real.txt']);
  });

  it('refuses more than the limit', () => {
    const archive = tgz([{ name: 'a.txt', data: 'x'.repeat(600) }, { name: 'b.txt', data: 'y'.repeat(600) }]);
    expect(() => extractTarGz(archive, target(), { maxBytes: 1000 })).toThrow(ArchiveError);
    expect(() => extractTarGz(archive, target(), { maxBytes: 1000 })).toThrow(/more than 1000 bytes/);
    expect(tree(work)).toEqual([]);
    expect(extractTarGz(archive, target(), { maxBytes: 1200 })).toEqual(['a.txt', 'b.txt']);
  });

  it('stops inflating a small file that unpacks to far more than the limit', () => {
    const zeros = gzipSync(Buffer.alloc(8 * 1024 * 1024));
    expect(zeros.length).toBeLessThan(20_000);
    expect(extractTarGz(zeros, join(work, 'empty'))).toEqual([]);
    expect(() => extractTarGz(zeros, target(), { maxBytes: 1000 })).toThrow(/more than 1000 bytes/);
    const bomb = tgz([{ name: 'zeros.bin', data: Buffer.alloc(8 * 1024 * 1024) }]);
    expect(() => extractTarGz(bomb, target(), { maxBytes: 1000 })).toThrow(ArchiveError);
    expect(existsSync(target())).toBe(false);
  });

  it('reads a size that GNU tar wrote in binary', () => {
    const binary = Buffer.alloc(12);
    binary[0] = 0x80;
    binary.writeUInt16BE(700, 10);
    const archive = tgz([{ name: 'big.txt', data: 'b'.repeat(700), raw: [[124, binary]] }, { name: 'after.txt', data: 'after' }]);
    expect(extractTarGz(archive, target())).toEqual(['after.txt', 'big.txt']);
    expect(read('big.txt')).toBe('b'.repeat(700));
    expect(read('after.txt')).toBe('after');
  });

  it('refuses a header whose size is no number', () => {
    const huge = Buffer.alloc(12, 0xff);
    for (const field of [huge, 'zzzzzzzzzzz\0']) {
      const archive = tgz([{ name: 'a.txt', data: 'a' }, { name: 'b.txt', data: 'b', raw: [[124, field]] }]);
      expect(() => extractTarGz(archive, target())).toThrow('damaged tar archive: a header cannot be read');
      expect(() => extractTarGz(tgz([{ name: 'b.txt', data: 'b', raw: [[124, field]] }]), target())).toThrow('not a tar archive');
    }
    expect(tree(work)).toEqual([]);
  });

  it('refuses a header that is cut off', () => {
    const archive = gzipSync(Buffer.concat([tar([{ name: 'a.txt', data: 'a' }]).subarray(0, 1024), Buffer.from('a header cut off')]));
    expect(() => extractTarGz(archive, target())).toThrow('damaged tar archive: a header cannot be read');
  });

  it('reads an empty number field as 0', () => {
    expect(extractTarGz(tgz([{ name: 'a.txt', data: 'a', raw: [[100, Buffer.alloc(8)]] }]), target())).toEqual(['a.txt']);
    expect(read('a.txt')).toBe('a');
  });

  it('takes the prefix field only from a ustar header', () => {
    const old = tgz([{ name: 'file.txt', prefix: 'not-a-prefix', data: 'old', raw: [[257, Buffer.alloc(8)]] }]);
    expect(extractTarGz(old, target())).toEqual(['file.txt']);
    expect(read('file.txt')).toBe('old');
  });

  it('keeps an entry its own name after a pax header without a path', () => {
    const long = `${'l'.repeat(60)}/${'n'.repeat(60)}/file.txt`;
    const archive = tgz([
      pax({ mtime: '1700000000' }),
      { name: 'own.txt', data: 'own name' },
      { name: '././@LongLink', type: 'L', data: `${long}\0` },
      pax({ mtime: '1700000000' }),
      { name: 'short.txt', data: 'long name' },
    ]);
    expect(extractTarGz(archive, target())).toEqual([long, 'own.txt'].sort());
    expect([read('own.txt'), read(long)]).toEqual(['own name', 'long name']);
  });

  it('passes over a pax record without a value', () => {
    const archive = tgz([{ name: 'PaxHeader/entry', type: 'x', data: '11 noequal\n14 path=p.txt\n' }, { name: 'own.txt', data: 'p' }]);
    expect(extractTarGz(archive, target())).toEqual(['p.txt']);
  });

  it('reads a name that fills its field and a GNU long name without a zero byte at its end', () => {
    const full = `${'f'.repeat(96)}.txt`;
    expect(full).toHaveLength(100);
    const long = `${'g'.repeat(60)}/${'h'.repeat(60)}.txt`;
    const archive = tgz([{ name: full, data: 'full' }, { name: '././@LongLink', type: 'L', data: long }, { name: 'short.txt', data: 'long' }]);
    expect(extractTarGz(archive, target())).toEqual([full, long].sort());
    expect([read(full), read(long)]).toEqual(['full', 'long']);
  });

  it('refuses a pax header that cannot be read', () => {
    for (const data of ['nospace', '99 path=a.txt\n', '2 path=a.txt\n', 'x path=a.txt\n']) {
      const archive = tgz([{ name: 'PaxHeader/entry', type: 'x', data }, { name: 'a.txt', data: 'a' }]);
      expect(() => extractTarGz(archive, target()), data).toThrow('damaged tar archive: a pax header cannot be read');
    }
    expect(tree(work)).toEqual([]);
  });

  it('refuses what is not a tarball', () => {
    const whole = tgz([{ name: 'a.txt', data: 'a'.repeat(3000) }]);
    const cutShort = gzipSync(tar([{ name: 'a.txt', data: 'short', size: 5000 }]));
    const badHeader = tar([{ name: 'a.txt', data: 'a' }, { name: 'b.txt', data: 'b' }]);
    flipByte(badHeader, 1024 + 10);
    const inputs = [garbage, Buffer.alloc(0), Buffer.from('this is not an archive'), gzipSync(garbage), whole.subarray(0, whole.length - 20), cutShort, gzipSync(badHeader), zip([{ name: 'a.txt', data: 'a' }])];
    for (const input of inputs) expect(() => extractTarGz(input, target())).toThrow(ArchiveError);
    expect(() => extractTarGz(garbage, target())).toThrow(/not a gzip archive/);
    expect(() => extractTarGz(gzipSync(garbage), target())).toThrow(/not a tar archive/);
    expect(() => extractTarGz(join(work, 'missing.tgz'), target())).toThrow(ArchiveError);
    expect(tree(work)).toEqual([]);
  });

  it('unpacks a program like every other file', () => {
    expect(extractTarGz(tgz([{ name: 'run.sh', data: '#!/bin/sh', mode: 0o755 }]), target())).toEqual(['run.sh']);
    expect(read('run.sh')).toBe('#!/bin/sh');
  });

  // Windows keeps no mode bits that say a file is a program, so only the content can be checked there (above).
  it.skipIf(process.platform === 'win32')('keeps a program executable and nothing else of its mode', () => {
    extractTarGz(tgz([{ name: 'run.sh', data: '#!/bin/sh', mode: 0o4755 }, { name: 'notes.txt', data: 'x' }]), target());
    extractZip(zip([{ name: 'zip/run.sh', data: '#!/bin/sh', mode: 0o104755 }, { name: 'zip/notes.txt', data: 'x', mode: 0o100644 }]), target());
    const mode = (file: string) => statSync(join(target(), file)).mode;
    expect(['run.sh', 'notes.txt', 'zip/run.sh', 'zip/notes.txt'].map((file) => (mode(file) & 0o100) !== 0)).toEqual([true, false, true, false]);
    expect(['run.sh', 'zip/run.sh'].map((file) => mode(file) & 0o7000)).toEqual([0, 0]);
  });
});

describe('paths that lead outside the target folder', () => {
  const escapes = ['../evil.txt', '/abs.txt', 'sub/../../evil.txt', '..\\evil.txt', 'sub\\..\\..\\evil.txt', '..', 'C:\\evil.txt', 'C:evil.txt', 'sub/C:/evil.txt', '\\\\server\\share\\evil.txt', '//server/share/evil.txt', '.. /evil.txt', 'nul\0/evil.txt'];

  it.each(escapes)('refuses %j in a zip archive', (name) => {
    const archive = zip([{ name: 'good.txt', data: 'fine' }, { name, data: 'evil', method: 8 }]);
    expect(() => extractZip(archive, target())).toThrow(ArchiveError);
    expect(() => extractZip(archive, target())).toThrow(/unsafe path/);
    expect(tree(work)).toEqual([]);
  });

  it.each(escapes.filter((name) => !name.includes('\0')))('refuses %j in a tarball', (name) => {
    const archive = tgz([{ name: 'good.txt', data: 'fine' }, { name, data: 'evil' }]);
    expect(() => extractTarGz(archive, target())).toThrow(ArchiveError);
    expect(() => extractTarGz(archive, target())).toThrow(/unsafe path/);
    expect(tree(work)).toEqual([]);
  });

  it('refuses a name that Windows reads as a hidden stream of another file', () => {
    const windows = { platform: 'win32' } as const;
    expect(() => extractZip(zip([{ name: 'notes.txt:hidden', data: 'evil' }]), target(), windows)).toThrow(/unsafe path/);
    expect(() => extractTarGz(tgz([{ name: 'sub/notes.txt:hidden', data: 'evil' }]), target(), windows)).toThrow(/unsafe path/);
    expect(readdirSync(work)).toEqual([]);
  });

  it('allows a colon in a name elsewhere, where it is an ordinary character', () => {
    // A limit of 0 bytes stops the unpacking after the paths were checked, so nothing is written on this machine.
    const linux = { platform: 'linux', maxBytes: 0 } as const;
    expect(() => extractZip(zip([{ name: 'notes.txt:hidden', data: 'fine' }]), target(), linux)).toThrow(/more than 0 bytes/);
    expect(() => extractTarGz(tgz([{ name: 'sub/notes.txt:hidden', data: 'fine' }]), target(), linux)).toThrow(/more than 0 bytes/);
    expect(readdirSync(work)).toEqual([]);
  });

  it('refuses an absolute path that points into a real folder', () => {
    for (const name of [join(work, 'evil.txt'), join(work, 'evil.txt').replaceAll('\\', '/')]) {
      expect(() => extractZip(zip([{ name, data: 'evil' }]), target())).toThrow(ArchiveError);
      expect(() => extractTarGz(tgz([pax({ path: name }), { name: 'harmless.txt', data: 'evil' }]), target())).toThrow(ArchiveError);
    }
    expect(tree(work)).toEqual([]);
  });

  it('refuses a climbing path wherever a tarball can put it', () => {
    const archives = [
      tgz([pax({ path: '../evil.txt' }), { name: 'harmless.txt', data: 'evil' }]),
      tgz([{ name: 'evil.txt', prefix: '..', data: 'evil' }]),
      tgz([{ name: '././@LongLink', type: 'L', data: 'sub/../../evil.txt\0' }, { name: 'harmless.txt', data: 'evil' }]),
      tgz([{ name: '../evil/', type: '5' }]),
    ];
    for (const archive of archives) expect(() => extractTarGz(archive, target())).toThrow(/unsafe path/);
    expect(tree(work)).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  it('refuses a climbing path even where stripping would take the climb away', () => {
    for (const name of ['../evil.txt', 'package/../../evil.txt', '../../evil.txt']) {
      expect(() => extractTarGz(tgz([{ name, data: 'evil' }]), target(), { strip: 1 })).toThrow(ArchiveError);
    }
    expect(tree(work)).toEqual([]);
  });

  it('does not write through a link that is in the target folder already', () => {
    const outside = join(work, 'outside');
    mkdirSync(outside);
    mkdirSync(target(), { recursive: true });
    symlinkSync(outside, join(target(), 'link'), 'junction');
    expect(() => extractZip(zip([{ name: 'link/evil.txt', data: 'evil' }]), target())).toThrow(ArchiveError);
    expect(() => extractTarGz(tgz([{ name: 'link/sub/evil.txt', data: 'evil' }]), target())).toThrow(ArchiveError);
    expect(() => extractTarGz(tgz([{ name: 'link', data: 'evil' }]), target())).toThrow(ArchiveError);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a file where the archive also wants a folder', () => {
    const items = [{ name: 'a', data: 'a file' }, { name: 'a/b.txt', data: 'below it' }];
    expect(() => extractZip(zip(items), target())).toThrow(ArchiveError);
    expect(() => extractTarGz(tgz(items), join(work, 'tar'))).toThrow(ArchiveError);
  });
});
