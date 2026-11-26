import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { DiagnosticLike } from '../../vscode-extension/src/editor-api.js';

/**
 * A stand-in for VS Code: the part of its API the extension uses, with handles for a test
 * to act as the user and to look at what happened. `FakeEditor.api` is handed to the
 * extension, which takes it for the real thing (the compiler checks that it fits).
 */

export class Emitter<T> {
  private listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  };
  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  get listening(): number {
    return this.listeners.size;
  }
}

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly fsPath: string,
    readonly query: string,
  ) {}
  static file(path: string): Uri {
    return new Uri('file', path, '');
  }
  /** A document that is not a file on disk, like the settings or an output panel. */
  static other(scheme: string, path: string, query = ''): Uri {
    return new Uri(scheme, path, query);
  }
  with(change: { scheme?: string; query?: string }): Uri {
    return new Uri(change.scheme ?? this.scheme, this.fsPath, change.query ?? this.query);
  }
  toString(): string {
    return `${this.scheme}:${this.fsPath}${this.query ? `?${this.query}` : ''}`;
  }
}

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

/** Positions count from 0, as in VS Code. Also stands in for `vscode.Selection`. */
export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
    this.start = new Position(startLine, startCharacter);
    this.end = new Position(endLine, endCharacter);
  }
  get isEmpty(): boolean {
    return this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

export class TabInputText {
  constructor(readonly uri: Uri) {}
}

export class TabInputTextDiff {
  constructor(
    readonly original: Uri,
    readonly modified: Uri,
  ) {}
}

export interface Tab {
  input: unknown;
  label: string;
  /** For a diff: what the editor shows on each side. */
  left?: string;
  right?: string;
  options?: unknown;
}

export interface TextEditor {
  document: { uri: Uri; getText(range?: Range): string };
  selection: Range;
}

export interface Terminal {
  name: string;
  env: Record<string, string>;
  /** What was typed into it: the text, and whether Enter was pressed after it. */
  sent: Array<{ text: string; enter: boolean }>;
  shown: number;
  sendText(text: string, addNewLine?: boolean): void;
  show(): void;
}

export function textEditor(uri: Uri, text: string, selection = new Range(0, 0, 0, 0)): TextEditor {
  const lines = text.split('\n');
  return {
    document: {
      uri,
      getText(range?: Range) {
        if (!range) return text;
        const picked = lines.slice(range.start.line, range.end.line + 1);
        picked[picked.length - 1] = (picked[picked.length - 1] ?? '').slice(0, range.end.character);
        picked[0] = (picked[0] ?? '').slice(range.start.character);
        return picked.join('\n');
      },
    },
    selection,
  };
}

type Disposable = { dispose(): void };
type Command = (...args: unknown[]) => unknown;
type TabGroup = { tabs: Tab[]; activeTab: Tab | undefined };
type Folder = { uri: Uri; name: string; index: number };
export type TabChange = { opened: Tab[]; closed: Tab[]; changed: Tab[] };

/** The problems of one file, as the editor reports them for all files. */
export type FileProblems = [Uri, DiagnosticLike[]];

/** The part of the VS Code API the extension uses, as the stand-in has it. */
export interface FakeApi {
  Uri: typeof Uri;
  Range: typeof Range;
  Position: typeof Position;
  TabInputText: typeof TabInputText;
  TabInputTextDiff: typeof TabInputTextDiff;
  DiagnosticSeverity: Record<string, number>;
  env: { appName: string };
  window: {
    activeTextEditor: TextEditor | undefined;
    visibleTextEditors: TextEditor[];
    activeTerminal: Terminal | undefined;
    terminals: Terminal[];
    tabGroups: { all: TabGroup[]; activeTabGroup: TabGroup; onDidChangeTabs: Emitter<TabChange>['event']; close(tabs: Tab | Tab[], preserveFocus?: boolean): Promise<boolean> };
    onDidChangeTextEditorSelection: Emitter<unknown>['event'];
    onDidChangeActiveTextEditor: Emitter<unknown>['event'];
    onDidCloseTerminal: Emitter<Terminal>['event'];
    showTextDocument(document: TextEditor['document'], options: { selection?: Range }): Promise<void>;
    createTerminal(options: { name: string; env?: Record<string, string> }): Terminal;
    showWarningMessage(message: string): Promise<void>;
    showInformationMessage(message: string): Promise<void>;
  };
  workspace: {
    workspaceFolders: Folder[] | undefined;
    onDidChangeWorkspaceFolders: Emitter<unknown>['event'];
    registerTextDocumentContentProvider(scheme: string, provider: { provideTextDocumentContent(uri: Uri): string }): Disposable;
    openTextDocument(uri: Uri): Promise<TextEditor['document']>;
    getConfiguration(section: string): { get(key: string): unknown };
  };
  languages: {
    getDiagnostics(uri: Uri): DiagnosticLike[];
    getDiagnostics(): FileProblems[];
  };
  commands: { registerCommand(name: string, handler: Command): Disposable; executeCommand(name: string, ...args: unknown[]): Promise<unknown> };
}

/** What the extension needs of VS Code, with handles for a test to act as the user and to look at what happened. */
export class FakeEditor {
  readonly selectionChanged = new Emitter<unknown>();
  readonly activeEditorChanged = new Emitter<unknown>();
  readonly tabsChanged = new Emitter<TabChange>();
  readonly foldersChanged = new Emitter<unknown>();
  readonly terminalClosed = new Emitter<Terminal>();
  readonly commands = new Map<string, Command>();
  readonly providers = new Map<string, { provideTextDocumentContent(uri: Uri): string }>();
  /** The context keys set with `setContext`. */
  readonly context: Record<string, unknown> = {};
  readonly group: TabGroup = { tabs: [], activeTab: undefined };
  readonly shown: Array<{ file: string; options: { selection?: Range } }> = [];
  readonly terminals: Terminal[] = [];
  readonly messages: string[] = [];
  readonly settings: Record<string, unknown> = {};
  problems: FileProblems[] = [];
  /** How often the extension asked for a diff editor, and how often one opened. */
  diffRequests = 0;
  diffsOpened = 0;
  /** The diff editor opens only once this is settled; and fails with this when it is set. */
  diffGate: Promise<void> | undefined;
  diffFailure: unknown;
  /** Makes `setContext` and the messages to the user fail, as they may while the window closes. */
  failing = false;
  readonly api: FakeApi;

  constructor(folders: string[]) {
    this.api = {
      Uri,
      Range,
      Position,
      TabInputText,
      TabInputTextDiff,
      DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
      env: { appName: 'Fake Code' },
      window: {
        activeTextEditor: undefined,
        visibleTextEditors: [],
        activeTerminal: undefined,
        terminals: this.terminals,
        tabGroups: {
          all: [this.group],
          activeTabGroup: this.group,
          onDidChangeTabs: this.tabsChanged.event,
          close: async (tabs: Tab | Tab[]) => this.closeTabs(Array.isArray(tabs) ? tabs : [tabs]),
        },
        onDidChangeTextEditorSelection: this.selectionChanged.event,
        onDidChangeActiveTextEditor: this.activeEditorChanged.event,
        onDidCloseTerminal: this.terminalClosed.event,
        showTextDocument: async (document, options) => {
          this.shown.push({ file: document.uri.fsPath, options });
        },
        createTerminal: (options) => this.createTerminal(options),
        showWarningMessage: async (message) => this.say(message),
        showInformationMessage: async (message) => this.say(message),
      },
      workspace: {
        workspaceFolders: folders.map((folder, index) => ({ uri: Uri.file(folder), name: basename(folder), index })),
        onDidChangeWorkspaceFolders: this.foldersChanged.event,
        registerTextDocumentContentProvider: (scheme, provider) => {
          this.providers.set(scheme, provider);
          return { dispose: () => void this.providers.delete(scheme) };
        },
        openTextDocument: async (uri) => textEditor(uri, readFileSync(uri.fsPath, 'utf8')).document,
        getConfiguration: (section) => ({ get: (key) => this.settings[`${section}.${key}`] }),
      },
      languages: { getDiagnostics: this.diagnostics.bind(this) },
      commands: {
        registerCommand: (name, handler) => {
          this.commands.set(name, handler);
          return { dispose: () => void this.commands.delete(name) };
        },
        executeCommand: async (name, ...args) => this.run(name, ...args),
      },
    };
  }

  /** The problems of one file, or of all files, as `vscode.languages.getDiagnostics`. */
  private diagnostics(uri: Uri): DiagnosticLike[];
  private diagnostics(): FileProblems[];
  private diagnostics(uri?: Uri): DiagnosticLike[] | FileProblems[] {
    return uri ? this.problems.filter(([known]) => known.fsPath === uri.fsPath).flatMap(([, items]) => items) : this.problems;
  }

  private say(message: string): void {
    if (this.failing) throw new Error('the window is closing');
    this.messages.push(message);
  }

  /** Runs a command, as the user does from the palette or a button, and as the extension does for the editor's own. */
  async run(name: string, ...args: unknown[]): Promise<unknown> {
    if (name === 'setContext') {
      if (this.failing) throw new Error('the window is closing');
      this.context[String(args[0])] = args[1];
      return undefined;
    }
    if (name === 'vscode.diff') {
      const [left, right, title, options] = args;
      if (!(left instanceof Uri) || !(right instanceof Uri)) throw new Error('vscode.diff needs the addresses of both sides.');
      return this.openDiff(left, right, String(title), options);
    }
    const handler = this.commands.get(name);
    if (!handler) throw new Error(`command '${name}' not found`);
    return handler(...args);
  }

  private async openDiff(left: Uri, right: Uri, title: string, options: unknown): Promise<void> {
    this.diffRequests += 1;
    await this.diffGate;
    if (this.diffFailure !== undefined) throw this.diffFailure;
    // The editor reads files from disk and asks the content provider for everything else.
    const content = (uri: Uri) => (uri.scheme === 'file' ? readFileSync(uri.fsPath, 'utf8') : (this.providers.get(uri.scheme)?.provideTextDocumentContent(uri) ?? ''));
    const tab: Tab = { input: new TabInputTextDiff(left, right), label: title, left: content(left), right: content(right), options };
    this.group.tabs.push(tab);
    this.group.activeTab = tab;
    this.diffsOpened += 1;
    this.tabsChanged.fire({ opened: [tab], closed: [], changed: [] });
  }

  /** Closes tabs, as the user does with the cross on the tab and the extension through the API. */
  closeTabs(tabs: Tab[]): boolean {
    const closed = tabs.filter((tab) => this.group.tabs.includes(tab));
    for (const tab of closed) this.group.tabs.splice(this.group.tabs.indexOf(tab), 1);
    if (this.group.activeTab && closed.includes(this.group.activeTab)) this.group.activeTab = this.group.tabs.at(-1);
    if (closed.length) this.tabsChanged.fire({ opened: [], closed, changed: [] });
    return closed.length > 0;
  }

  get diffTabs(): Tab[] {
    return this.group.tabs.filter((tab) => tab.input instanceof TabInputTextDiff);
  }

  /** The address of the right side of a diff tab. */
  modifiedOf(tab: Tab | undefined): Uri {
    if (!(tab?.input instanceof TabInputTextDiff)) throw new Error('That is no diff tab.');
    return tab.input.modified;
  }

  /** Opens a file in a tab without bringing it to the front. */
  openTab(file: string): Tab {
    const tab: Tab = { input: new TabInputText(Uri.file(file)), label: basename(file) };
    this.group.tabs.push(tab);
    this.tabsChanged.fire({ opened: [tab], closed: [], changed: [] });
    return tab;
  }

  /** Brings an editor to the front. */
  front(editor: TextEditor | undefined): void {
    this.api.window.activeTextEditor = editor;
    this.api.window.visibleTextEditors = editor ? [editor] : [];
    this.activeEditorChanged.fire(editor);
  }

  /** The user selects something in the editor in front, or only moves the cursor. */
  select(selection: Range): void {
    const editor = this.api.window.activeTextEditor;
    if (!editor) throw new Error('No editor is in front.');
    editor.selection = selection;
    this.selectionChanged.fire({ textEditor: editor });
  }

  private createTerminal(options: { name: string; env?: Record<string, string> }): Terminal {
    const terminal: Terminal = {
      name: options.name,
      env: options.env ?? {},
      sent: [],
      shown: 0,
      sendText(text, addNewLine = true) {
        this.sent.push({ text, enter: addNewLine });
      },
      show() {
        this.shown += 1;
      },
    };
    this.terminals.push(terminal);
    this.api.window.activeTerminal = terminal;
    return terminal;
  }

  closeTerminal(terminal: Terminal): void {
    this.terminals.splice(this.terminals.indexOf(terminal), 1);
    if (this.api.window.activeTerminal === terminal) this.api.window.activeTerminal = this.terminals.at(-1);
    this.terminalClosed.fire(terminal);
  }
}
