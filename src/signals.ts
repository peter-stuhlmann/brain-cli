import { constants } from 'node:os';

/**
 * The signals that end brain from outside: the terminal closing (SIGHUP), `kill` or the editor
 * closing its chat window (SIGTERM), and an interrupt sent to the process (SIGINT: `kill -INT`, the
 * stop button of an IDE; Ctrl+C itself is a key while brain reads the keyboard). Ended by them as
 * Node does it, brain would run none of what it does at its end: the commands it runs in the
 * background, each in a process group of its own, would go on, and the terminal would stay as
 * brain had set it, with marked pastes and reported keys on.
 */
export const ENDING_SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;

export type EndingSignal = (typeof ENDING_SIGNALS)[number];

/** Where the signals are heard and the program ends; `process` itself. */
export interface SignalTarget {
  on(signal: EndingSignal, listener: () => void): unknown;
  listenerCount(signal: EndingSignal): number;
  exit(code: number): void;
}

/**
 * Makes the ending signals end brain as its own end does, so that what listens for the end of the
 * process runs. The exit code is the one a shell gives a program a signal ended: 128 and the
 * number of the signal. As with Node's own handling, a signal that something else listens for is
 * left to it: the one-shot mode stops its answer on SIGINT, and while the user's editor has the
 * terminal, its Ctrl+C must not end brain.
 */
export function exitOnSignals(target: SignalTarget = process): void {
  for (const signal of ENDING_SIGNALS) {
    target.on(signal, () => {
      if (target.listenerCount(signal) === 1) target.exit(128 + constants.signals[signal]);
    });
  }
}
