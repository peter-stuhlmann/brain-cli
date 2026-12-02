import { asText } from '../values.js';
import { button } from './dom.js';
import { ICONS } from './icons.js';

/** Off, asked to start, recording, or writing down what was said. */
type State = 'off' | 'starting' | 'on' | 'writing';

const TITLES: Record<State, string> = {
  off: 'Speak instead of typing',
  starting: 'Recording… click to stop, Esc throws it away',
  on: 'Recording… click to stop, Esc throws it away',
  writing: 'Writing down what you said…',
};

/**
 * The microphone of the box: the first click records, the next one ends it and brain writes
 * down what was said; Esc throws the recording away. brain records, the window only asks; the
 * button shows where brain can write down speech, and while a recording runs.
 */
export class Microphone {
  readonly button: HTMLButtonElement;
  private state: State = 'off';
  /** Whether brain can write down speech, as it last said. */
  private offered = false;

  constructor(
    doc: Document,
    private readonly ask: (action: 'start' | 'stop' | 'cancel') => void,
  ) {
    this.button = button(doc, 'icon mic', ICONS.mic, TITLES.off, () => this.click());
    this.button.hidden = true;
  }

  /** True while it records, or was asked to. */
  get recording(): boolean {
    return this.state === 'on' || this.state === 'starting';
  }

  /** Whether brain can write down speech now; the button goes where it cannot, once no recording runs. */
  offer(voice: boolean): void {
    this.offered = voice;
    this.button.hidden = !voice && this.state === 'off';
  }

  /** Esc: the recording is thrown away, at once as far as the window goes. */
  cancel(): void {
    this.ended();
    this.ask('cancel');
  }

  /** No recording runs any more, such as when brain ended. */
  ended(): void {
    this.show('off');
    this.button.hidden = !this.offered;
  }

  /**
   * brain's answer to a request of the microphone: what was said, "" when nothing was, and
   * undefined when the window no longer waits for this answer. An answer can be late: Esc may
   * have come since it was asked, and what it says then, words or an error, is thrown away too.
   */
  answered(ok: boolean, value: Record<string, unknown>): string | undefined {
    // Thrown away: the window showed that when it asked.
    if (ok && value.recording === false) return '';
    if (ok && value.recording === true) {
      if (this.state === 'starting') this.show('on');
      return '';
    }
    // What was said, or why the recording could not start or be written down.
    if (this.state !== 'starting' && this.state !== 'writing') return undefined;
    this.ended();
    return asText(value.text).trim();
  }

  private click(): void {
    if (this.state === 'off') this.request('start', 'starting');
    else if (this.state === 'on') this.request('stop', 'writing');
  }

  private request(action: 'start' | 'stop', next: State): void {
    this.show(next);
    this.ask(action);
  }

  private show(state: State): void {
    this.state = state;
    this.button.dataset.state = state;
    this.button.title = TITLES[state];
  }
}
