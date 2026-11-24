import { GLYPH, pc, theme } from './theme.js';

/** How often the spinner turns, in milliseconds. */
export const SPINNER_INTERVAL_MS = 90;

/** The spinner that shows activity: a turning symbol, what is going on, and for how long. */
export class Spinner {
  private frame = 0;

  constructor(
    readonly label: string,
    private readonly started = Date.now(),
  ) {}

  /** The spinner's row, one turn further: where the screen is wide enough with the seconds so far and how to stop. */
  text(columns: number, stopHint: string, now = Date.now()): string {
    const frames = GLYPH.spinner;
    const symbol = frames[this.frame++ % frames.length]!; // an index below the length
    const seconds = Math.floor((now - this.started) / 1000);
    const hint = columns > 50 ? ` ${pc.dim(`(${seconds}s · ${stopHint})`)}` : '';
    return `${theme.accent(symbol)} ${this.label}…${hint}`;
  }
}
