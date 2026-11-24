import type { Choice, Terminal } from '../../src/ui.js';

/**
 * A terminal for running the core in-process: it records what is shown and answers questions
 * from a script. An answer is a value to pick, a function that picks from the choices, or null
 * for "no answer" (Esc). Without a scripted answer `select` picks nothing.
 */
export type Answer = unknown | ((choices: Array<Choice<unknown>>, title: string) => unknown);

export class ScriptedTerminal {
  interactive: boolean;
  chat = false;
  readonly logs: string[] = [];
  readonly spinners: string[] = [];
  readonly questions: string[] = [];
  readonly attentions: string[] = [];
  readonly details: string[] = [];
  /** Answers for `select` and `multiSelect`, in order. */
  answers: Answer[] = [];
  /** Answers for `question` (free text), in order. */
  typed: Array<string | null> = [];

  constructor(interactive = false) {
    this.interactive = interactive;
  }

  /** Everything logged, as one text. */
  get text(): string {
    return this.logs.join('\n');
  }

  startSpinner(label = 'Thinking'): void {
    this.spinners.push(label);
  }
  stopSpinner(): void {}
  endLine(): void {}
  section(): void {}
  refresh(): void {}
  thought(): void {}
  flash(): void {}
  out(text: string): void {
    this.logs.push(text);
  }
  userMessage(text: string): void {
    this.logs.push(`USER: ${text}`);
  }
  log(text = ''): void {
    this.logs.push(text);
  }
  error(text: string): void {
    this.logs.push(`ERROR: ${text}`);
  }
  detail(text: string): void {
    this.details.push(text);
  }
  attention(message: string): void {
    this.attentions.push(message);
  }

  private next(choices: Array<Choice<unknown>>, title: string): unknown {
    this.questions.push(title);
    if (!this.answers.length) return null;
    const answer = this.answers.shift();
    return typeof answer === 'function' ? answer(choices, title) : answer;
  }

  async select<T>(title: string, choices: Array<Choice<T>>): Promise<T | null> {
    // The answers are scripted per test; the test knows which type the question has.
    return this.next(choices, title) as T | null;
  }

  async multiSelect<T>(title: string, choices: Array<Choice<T>>): Promise<T[] | null> {
    return this.next(choices, title) as T[] | null;
  }

  async question(prompt: string): Promise<string | null> {
    this.questions.push(prompt);
    return this.typed.length ? (this.typed.shift() ?? null) : null;
  }

  /** The terminal as the code under test takes it. Only the methods above are ever called in-process. */
  get term(): Terminal {
    return this as unknown as Terminal;
  }
}
