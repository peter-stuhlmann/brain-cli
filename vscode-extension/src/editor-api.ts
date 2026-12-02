/**
 * The part of the VS Code API the extension uses, and nothing more.
 *
 * The bridge is written against this, not against the module `vscode` itself: the real
 * module is handed in by `extension.ts`, where the compiler checks that it fits, and the
 * tests of brain hand in a stand-in that fits too. Methods are written as methods, so
 * that the real ones, which take VS Code's own classes, are accepted for them.
 */

import type { FromView } from './protocol.js';

export interface Disposable {
  dispose(): unknown;
}

/** An event to listen to, as `vscode.Event`. */
export type EditorEvent<T> = (listener: (event: T) => unknown) => Disposable;

export interface UriLike {
  readonly scheme: string;
  readonly fsPath: string;
  readonly query: string;
  with(change: { scheme?: string; query?: string }): UriLike;
}

export interface PositionLike {
  readonly line: number;
  readonly character: number;
}

/** Also stands for `vscode.Selection`, which is a range. */
export interface RangeLike {
  readonly start: PositionLike;
  readonly end: PositionLike;
  readonly isEmpty: boolean;
}

export interface DocumentLike {
  readonly uri: UriLike;
  getText(range?: RangeLike): string;
}

export interface TextEditorLike {
  readonly document: DocumentLike;
  readonly selection: RangeLike;
}

export interface TabLike {
  readonly input: unknown;
}

export interface TabGroupLike<Tab extends TabLike = TabLike> {
  readonly tabs: readonly Tab[];
  readonly activeTab: Tab | undefined;
}

export interface TabChangeLike {
  readonly closed: readonly TabLike[];
}

export interface TerminalLike {
  sendText(text: string, addNewLine?: boolean): void;
  show(): void;
}

export interface DiagnosticLike {
  readonly range: { readonly start: PositionLike };
  readonly message: string;
  readonly severity: number;
  readonly source?: string;
  /** VS Code's types leave out null, but an extension written in JavaScript can set it. */
  readonly code?: string | number | { readonly value: string | number } | null;
}

export interface WorkspaceFolderLike {
  readonly uri: UriLike;
}

/** The page of a webview: the chat window. */
export interface WebviewLike {
  html: string;
  options: { readonly enableScripts?: boolean; readonly localResourceRoots?: readonly UriLike[] };
  /** What the content security policy names for the page's own files. */
  readonly cspSource: string;
  asWebviewUri(uri: UriLike): UriLike;
  postMessage(message: unknown): PromiseLike<boolean>;
  /** What the page sends; VS Code types it as anything, the page of the chat sends these. */
  readonly onDidReceiveMessage: EditorEvent<FromView>;
}

/** A webview in the side bar. */
export interface WebviewViewLike {
  readonly webview: WebviewLike;
  readonly onDidDispose: EditorEvent<void>;
}

/** A webview in a tab of the editor. */
export interface WebviewPanelLike {
  readonly webview: WebviewLike;
  readonly onDidDispose: EditorEvent<void>;
  /** The editor's own type allows a pair of icons too; the extension only sets one. */
  iconPath?: unknown;
  reveal(): void;
}

/**
 * The type parameters are the editor's own kinds of tab, document and range. Some of
 * its methods take back only what it made itself: the tabs it lists, to close them, and
 * the documents it opened, to show them with a range of its own.
 */
export interface EditorApi<Tab extends TabLike = TabLike, Doc extends DocumentLike = DocumentLike, Range extends RangeLike = RangeLike> {
  readonly Uri: { file(path: string): UriLike; parse(value: string): UriLike; joinPath(base: UriLike, ...segments: string[]): UriLike };
  readonly ViewColumn: { readonly Active: number };
  readonly Range: new (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => Range;
  readonly TabInputText: abstract new (...args: never[]) => { readonly uri: UriLike };
  readonly TabInputTextDiff: abstract new (...args: never[]) => { readonly modified: UriLike };
  readonly env: { readonly appName: string };
  readonly window: {
    readonly activeTextEditor: TextEditorLike | undefined;
    readonly visibleTextEditors: readonly TextEditorLike[];
    readonly activeTerminal: TerminalLike | undefined;
    readonly tabGroups: {
      readonly all: readonly TabGroupLike<Tab>[];
      readonly activeTabGroup: TabGroupLike<Tab>;
      readonly onDidChangeTabs: EditorEvent<TabChangeLike>;
      close(tabs: Tab[], preserveFocus?: boolean): PromiseLike<boolean>;
    };
    readonly onDidChangeTextEditorSelection: EditorEvent<unknown>;
    readonly onDidChangeActiveTextEditor: EditorEvent<unknown>;
    readonly onDidCloseTerminal: EditorEvent<TerminalLike>;
    showTextDocument(document: Doc, options: { selection?: Range }): PromiseLike<unknown>;
    createTerminal(options: { name: string; env: Record<string, string> }): TerminalLike;
    showWarningMessage(message: string): PromiseLike<unknown>;
    showInformationMessage(message: string): PromiseLike<unknown>;
    showOpenDialog(options: { canSelectMany: boolean; openLabel: string }): PromiseLike<UriLike[] | undefined>;
    registerWebviewViewProvider(viewId: string, provider: { resolveWebviewView(view: WebviewViewLike): void }, options: { webviewOptions: { retainContextWhenHidden: boolean } }): Disposable;
    createWebviewPanel(viewType: string, title: string, column: number, options: { readonly enableScripts?: boolean; readonly retainContextWhenHidden?: boolean }): WebviewPanelLike;
  };
  readonly workspace: {
    readonly workspaceFolders: readonly WorkspaceFolderLike[] | undefined;
    readonly onDidChangeWorkspaceFolders: EditorEvent<unknown>;
    registerTextDocumentContentProvider(scheme: string, provider: { provideTextDocumentContent(uri: UriLike): string }): Disposable;
    openTextDocument(uri: UriLike): PromiseLike<Doc>;
    getConfiguration(section: string): { get(key: string): unknown };
    findFiles(include: string, exclude: string, maxResults: number): PromiseLike<readonly UriLike[]>;
  };
  readonly languages: {
    getDiagnostics(uri: UriLike): readonly DiagnosticLike[];
    getDiagnostics(): ReadonlyArray<readonly [UriLike, readonly DiagnosticLike[]]>;
  };
  readonly commands: {
    registerCommand(name: string, handler: (...args: unknown[]) => unknown): Disposable;
    executeCommand(name: string, ...args: unknown[]): PromiseLike<unknown>;
  };
}

/** What VS Code hands to `activate`, as far as the extension needs it. */
export interface ExtensionContextLike {
  readonly subscriptions: Disposable[];
  /** Where the extension is installed: the chat window loads its script and styles from there. */
  readonly extensionUri: UriLike;
}
