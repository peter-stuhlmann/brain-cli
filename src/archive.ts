import { constants as bufferLimits } from 'node:buffer';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { errorMessage } from './text.js';

/**
 * Unpacks the archives a plugin can arrive as: a ZIP file or an npm tarball, with nothing
 * but what Node itself brings.
 *
 * An archive is input from a stranger. Nothing in it may be written outside the target
 * folder, links and devices are left out, and what it unpacks to has a size limit.
 */

export class ArchiveError extends Error {}

/** How an archive is unpacked. */
interface ExtractOptions {
  /** The most the files may add up to, in bytes. Default 200 MB. */
  maxBytes?: number;
  /** The system the files are written on, which decides which names are safe. Default: this one. */
  platform?: NodeJS.Platform;
}

/** What a file of an archive is besides its path. */
interface FileContent {
  /** Whether the file may be run as a program. Nothing else of its mode is kept. */
  executable: boolean;
  /** The size the archive states, known before the content is read. */
  size: number;
  /** The content: exactly `size` bytes, or an ArchiveError. Read only when it is written, so that a refused archive costs nothing. */
  read: () => Buffer;
}

/** A file of an archive, checked and ready to be written. */
interface FileEntry extends FileContent {
  kind: 'file';
  /** The folders below the target folder that the file is in. */
  folder: string[];
  name: string;
}

/** A folder of an archive, checked and ready to be made. */
interface FolderEntry {
  kind: 'folder';
  /** The path below the target folder, in parts. */
  parts: string[];
}

type Entry = FileEntry | FolderEntry;

const MB = 1024 * 1024;
const DEFAULT_MAX_BYTES = 200 * MB;

const tooLarge = (maxBytes: number) => new ArchiveError(`the archive unpacks to more than ${maxBytes >= MB ? `${Math.floor(maxBytes / MB)} MB` : `${maxBytes} bytes`}`);

/** The size limit to use: the one asked for, unless it is not a usable number. */
const limitOf = (maxBytes: number | undefined) => (typeof maxBytes === 'number' && maxBytes >= 0 ? maxBytes : DEFAULT_MAX_BYTES);

function readSource(source: string | Buffer): Buffer {
  if (typeof source !== 'string') return source;
  try {
    return readFileSync(source);
  } catch (err) {
    throw new ArchiveError(`cannot read the archive: ${errorMessage(err)}`, { cause: err });
  }
}

/**
 * The parts of an entry's path below the target folder. Refuses a path that could lead
 * outside of it: an absolute one, one with a drive letter, one that climbs with "..".
 * A backslash counts as a separator, as it does on Windows, where a colon also names
 * a hidden stream of another file.
 */
function entryParts(name: string, platform: NodeJS.Platform): string[] {
  const path = name.replaceAll('\\', '/');
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  // Windows takes dots and spaces off the end of a name, so ". ." is ".." there.
  const unsafe = (part: string) => /^[. ]+$/.test(part) || /^[a-z]:/i.test(part) || (platform === 'win32' && part.includes(':'));
  if (path.startsWith('/') || path.includes('\0') || parts.some(unsafe)) throw new ArchiveError(`unsafe path in the archive: ${JSON.stringify(name)}`);
  return parts;
}

/**
 * What the parts of a path become: a file when it has content, else a folder. Nothing for a
 * path that names the target folder itself (".", or one that `strip` took everything of).
 */
function entryAt(parts: string[], content: FileContent | undefined): Entry | undefined {
  const name = parts.at(-1);
  if (name === undefined) return undefined;
  return content ? { kind: 'file', folder: parts.slice(0, -1), name, ...content } : { kind: 'folder', parts };
}

/**
 * Makes the folders along `parts` and returns the last one. A link that is in the target
 * folder already could lead the writing elsewhere, so each level has to be a real folder.
 */
function makeFolders(root: string, parts: string[], checked: Set<string>): string {
  let folder = root;
  for (const part of parts) {
    folder = join(folder, part);
    if (checked.has(folder)) continue;
    const stats = lstatSync(folder, { throwIfNoEntry: false });
    if (!stats) mkdirSync(folder);
    else if (!stats.isDirectory()) throw new ArchiveError(`cannot unpack into ${folder}: it is not a folder`);
    checked.add(folder);
  }
  return folder;
}

/**
 * Writes a file in place of the one that was there. Never through a link, which could point
 * outside; the old file is removed first, so that a hard link to it keeps what it had.
 */
function writeFile(file: string, data: Buffer, executable: boolean): void {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (stats && !stats.isFile()) throw new ArchiveError(`cannot unpack ${file}: something that is not a file is in its place`);
  if (stats) rmSync(file);
  writeFileSync(file, data, { mode: executable ? 0o755 : 0o644 });
}

/**
 * Writes the entries below `targetDir` and returns the files written. The paths were checked
 * when the entries were read, and the sizes are checked here for the whole archive before the
 * first write, so that an archive refused for either leaves nothing behind. Each file reads
 * exactly the size it states, so the sizes stated are the sizes written.
 */
function unpack(entries: Entry[], targetDir: string, maxBytes: number): string[] {
  const stated = entries.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.size : 0), 0);
  if (stated > maxBytes) throw tooLarge(maxBytes);
  const root = resolve(targetDir);
  const checked = new Set<string>();
  const written = new Set<string>();
  try {
    mkdirSync(root, { recursive: true });
    for (const entry of entries) {
      if (entry.kind === 'folder') {
        makeFolders(root, entry.parts, checked);
        continue;
      }
      writeFile(join(makeFolders(root, entry.folder, checked), entry.name), entry.read(), entry.executable);
      written.add([...entry.folder, entry.name].join('/'));
    }
  } catch (err) {
    throw err instanceof ArchiveError ? err : new ArchiveError(`cannot unpack into ${root}: ${errorMessage(err)}`, { cause: err });
  }
  return [...written].sort();
}

const ZIP_END = 0x06054b50;
const ZIP_END_LENGTH = 22;
const ZIP64_LOCATOR = 0x07064b50;
/** An entry in the list at the end of the archive. */
const ZIP_LISTED = 0x02014b50;
const ZIP_LISTED_LENGTH = 46;
/** The header in front of a file's content. */
const ZIP_FILE = 0x04034b50;
const ZIP_FILE_LENGTH = 30;
/** What a 32-bit field holds when the real value is in a ZIP64 field. */
const ZIP64_VALUE = 0xffffffff;
/** Flags of an entry that is encrypted: plainly, or with a strong cipher. */
const ZIP_ENCRYPTED = 0x41;
const ZIP_STORED = 0;
const ZIP_DEFLATED = 8;
const UNIX = 3;
const UNIX_TYPE = 0o170000;
const UNIX_FILE = 0o100000;
const UNIX_DIRECTORY = 0o040000;

/**
 * The table of the checksum: 256 numbers of four bytes. It is a Buffer so that a lookup is a
 * read at a checked offset, which always gives a number.
 */
const CRC_TABLE = Buffer.alloc(256 * 4);
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  CRC_TABLE.writeUInt32LE(value >>> 0, index * 4);
}

/** The checksum a ZIP archive keeps of each file. Computed here because Node only has it since 20.15. */
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE.readUInt32LE(((crc ^ byte) & 0xff) * 4) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Where the record at the end of a ZIP archive starts. It is the way in: it says where the list of entries is. */
function zipEnd(zip: Buffer): number {
  const first = Math.max(0, zip.length - ZIP_END_LENGTH - 0xffff);
  for (let at = zip.length - ZIP_END_LENGTH; at >= first; at--) {
    if (zip.readUInt32LE(at) === ZIP_END && at + ZIP_END_LENGTH + zip.readUInt16LE(at + 20) <= zip.length) return at;
  }
  throw new ArchiveError('not a zip archive');
}

interface ZipFile {
  name: string;
  method: number;
  crc: number;
  /** The size of the content as it is stored. */
  packed: number;
  size: number;
  /** Where the file's own header starts. */
  offset: number;
}

/** The content of one file, checked against the size and the checksum the archive states. */
function zipContent(zip: Buffer, file: ZipFile): Buffer {
  const { name, offset, packed, size } = file;
  if (offset + ZIP_FILE_LENGTH > zip.length || zip.readUInt32LE(offset) !== ZIP_FILE) throw new ArchiveError(`damaged zip archive: ${name} is not where it should be`);
  const start = offset + ZIP_FILE_LENGTH + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
  if (start + packed > zip.length) throw new ArchiveError(`damaged zip archive: ${name} is cut short`);
  const stored = zip.subarray(start, start + packed);
  const data = file.method === ZIP_STORED ? stored : inflate(stored, size, name);
  if (data.length !== size || crc32(data) !== file.crc) throw new ArchiveError(`damaged zip archive: ${name} does not match its size or checksum`);
  return data;
}

/** Inflates up to the size the archive states and no further, so that a file cannot grow past the limit. */
function inflate(stored: Buffer, size: number, name: string): Buffer {
  try {
    return inflateRawSync(stored, { maxOutputLength: Math.max(1, size) });
  } catch (err) {
    // zlib throws only errors of Node, which carry a code.
    const larger = (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
    throw new ArchiveError(`damaged zip archive: ${name} ${larger ? 'is larger than the archive states' : 'cannot be unpacked'}`);
  }
}

/** The files and folders of a ZIP archive, from the list at its end. Refuses what cannot be read here. */
function zipEntries(zip: Buffer, platform: NodeJS.Platform): Entry[] {
  const end = zipEnd(zip);
  const count = zip.readUInt16LE(end + 10);
  const listSize = zip.readUInt32LE(end + 12);
  const listStart = zip.readUInt32LE(end + 16);
  const zip64 = count === 0xffff || listSize === ZIP64_VALUE || listStart === ZIP64_VALUE || (end >= 20 && zip.readUInt32LE(end - 20) === ZIP64_LOCATOR);
  if (zip64) throw new ArchiveError('ZIP64 archives are not supported');
  if (zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 6) !== 0) throw new ArchiveError('zip archives in several parts are not supported');
  const unreadable = () => new ArchiveError('damaged zip archive: its list of entries cannot be read');
  if (listStart + listSize > end) throw unreadable();

  const entries: Entry[] = [];
  let at = listStart;
  for (let i = 0; i < count; i++) {
    if (at + ZIP_LISTED_LENGTH > end || zip.readUInt32LE(at) !== ZIP_LISTED) throw unreadable();
    const madeOn = zip.readUInt8(at + 5);
    const flags = zip.readUInt16LE(at + 8);
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const nameEnd = at + ZIP_LISTED_LENGTH + zip.readUInt16LE(at + 28);
    const next = nameEnd + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (next > end) throw unreadable();
    const file: ZipFile = {
      name: zip.toString('utf8', at + ZIP_LISTED_LENGTH, nameEnd),
      method: zip.readUInt16LE(at + 10),
      crc: zip.readUInt32LE(at + 16),
      packed: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      offset: zip.readUInt32LE(at + 42),
    };
    at = next;

    if (file.packed === ZIP64_VALUE || file.size === ZIP64_VALUE || file.offset === ZIP64_VALUE) throw new ArchiveError('ZIP64 archives are not supported');
    if (flags & ZIP_ENCRYPTED) throw new ArchiveError(`encrypted zip archives are not supported: ${file.name}`);
    const type = madeOn === UNIX ? mode & UNIX_TYPE : 0;
    if (type !== 0 && type !== UNIX_FILE && type !== UNIX_DIRECTORY) continue;
    const directory = /[\\/]$/.test(file.name);
    const content = directory ? undefined : { executable: madeOn === UNIX && (mode & 0o111) !== 0, size: file.size, read: () => zipContent(zip, file) };
    const entry = entryAt(entryParts(file.name, platform), content);
    if (!entry) continue;
    if (entry.kind === 'file' && file.method !== ZIP_STORED && file.method !== ZIP_DEFLATED) {
      throw new ArchiveError(`compression method ${file.method} is not supported: ${file.name}`);
    }
    entries.push(entry);
  }
  return entries;
}

const BLOCK = 512;
/** The types of tar entries that have no content, whatever size their header states: links, devices and folders. */
const WITHOUT_CONTENT = ['1', '2', '3', '4', '5', '6'];
/** The types of tar entries that are files. "\0" is how old archives mark one, "7" is a file that was kept contiguous. */
const TAR_FILES = ['0', '\0', '7'];
const TAR_FOLDER = '5';

/** A text field of a tar header. It ends at the first zero byte. */
function tarText(block: Buffer, start: number, length: number): string {
  const zero = block.indexOf(0, start);
  return block.toString('utf8', start, zero >= 0 && zero < start + length ? zero : start + length);
}

/** A number field of a tar header: octal digits, or binary where the first bit is set, as GNU tar writes big values. NaN if it is neither. */
function tarNumber(header: Buffer, start: number, length: number): number {
  const first = header.readUInt8(start);
  if (first & 0x80) {
    let value = first & 0x7f;
    for (const byte of header.subarray(start + 1, start + length)) value = value * 256 + byte;
    return Number.isSafeInteger(value) ? value : NaN;
  }
  const digits = tarText(header, start, length).trim();
  return /^[0-7]*$/.test(digits) ? parseInt(digits || '0', 8) : NaN;
}

/** Whether a block is a tar header: a whole block whose bytes add up to the sum it carries, the field of the sum counted as spaces. */
function isTarHeader(header: Buffer): boolean {
  if (header.length !== BLOCK) return false;
  let sum = 8 * 0x20;
  for (const [index, byte] of header.entries()) if (index < 148 || index >= 156) sum += byte;
  return sum === tarNumber(header, 148, 8);
}

/** The path in a tar header. A ustar header has a second field for the front of a path that does not fit the first. */
function tarName(header: Buffer): string {
  const name = tarText(header, 0, 100);
  const ustar = tarText(header, 257, 6) === 'ustar' && header.toString('latin1', 263, 265) === '00';
  const prefix = ustar ? tarText(header, 345, 155) : '';
  return prefix ? `${prefix}/${name}` : name;
}

/** The records of a pax header. Each is "<length> <key>=<value>" and a line break, the length counting all of it in bytes. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const length = space < 0 ? NaN : Number(data.toString('latin1', at, space));
    if (!Number.isInteger(length) || length < space - at + 2 || at + length > data.length) throw new ArchiveError('damaged tar archive: a pax header cannot be read');
    const record = data.toString('utf8', space + 1, at + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/** The refusal for a header that cannot be read: the first one says that this is no tar archive at all. */
const unreadableHeader = (at: number) => new ArchiveError(at === 0 ? 'not a tar archive' : 'damaged tar archive: a header cannot be read');

/** The files and folders of a tar archive, with `strip` leading parts of each path removed. Links and devices are left out. */
function tarEntries(tar: Buffer, strip: number, platform: NodeJS.Platform): Entry[] {
  const entries: Entry[] = [];
  /** A path for the next entry that did not fit its header: from a GNU long name or a pax header before it. */
  let longName: string | undefined;
  for (let at = 0; at < tar.length; ) {
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    if (!isTarHeader(header)) throw unreadableHeader(at);
    const type = header.toString('latin1', 156, 157);
    const size = WITHOUT_CONTENT.includes(type) ? 0 : tarNumber(header, 124, 12);
    if (Number.isNaN(size)) throw unreadableHeader(at);
    const start = at + BLOCK;
    if (start + size > tar.length) throw new ArchiveError('damaged tar archive: it is cut short');
    const data = tar.subarray(start, start + size);
    at = start + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'L') longName = tarText(data, 0, data.length);
    if (type === 'x') longName = paxRecords(data).get('path') ?? longName;
    if (type === 'L' || type === 'K' || type === 'x' || type === 'g') continue;
    const name = longName ?? tarName(header);
    longName = undefined;

    if (!TAR_FILES.includes(type) && type !== TAR_FOLDER) continue;
    const directory = type === TAR_FOLDER || /[\\/]$/.test(name);
    const content = directory ? undefined : { executable: (tarNumber(header, 100, 8) & 0o111) !== 0, size, read: () => data };
    const entry = entryAt(entryParts(name, platform).slice(strip), content);
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * Takes the gzip layer off. The sizes in a tarball can only be read once that is done, so the
 * unpacked stream has a limit of its own: twice the limit for the files and a little more,
 * which leaves room for the headers of many small files.
 */
function gunzip(data: Buffer, maxBytes: number): Buffer {
  if (data.length < 18 || data[0] !== 0x1f || data[1] !== 0x8b) throw new ArchiveError('not a gzip archive');
  try {
    return gunzipSync(data, { maxOutputLength: Math.min(maxBytes * 2 + MB, bufferLimits.MAX_LENGTH) });
  } catch (err) {
    // zlib throws only errors of Node, which carry a code.
    if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge(maxBytes);
    throw new ArchiveError(`damaged gzip archive: ${errorMessage(err)}`);
  }
}

/** Unpacks a ZIP archive into `targetDir` (created if missing). `source` is a file path or the bytes. */
export function extractZip(source: string | Buffer, targetDir: string, options: ExtractOptions = {}): string[] {
  return unpack(zipEntries(readSource(source), options.platform ?? process.platform), targetDir, limitOf(options.maxBytes));
}

/** Unpacks a gzipped tar archive (.tgz / .tar.gz) into `targetDir`. `strip` removes that many leading path parts (npm tarballs put everything under "package/"). */
export function extractTarGz(source: string | Buffer, targetDir: string, options: ExtractOptions & { strip?: number } = {}): string[] {
  const maxBytes = limitOf(options.maxBytes);
  const tar = gunzip(readSource(source), maxBytes);
  return unpack(tarEntries(tar, Math.max(0, options.strip ?? 0), options.platform ?? process.platform), targetDir, maxBytes);
}
