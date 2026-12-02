import { constants } from 'node:os';

/**
 * The signals that end brain from outside: the terminal closing (SIGHUP), and `kill` or the
 * editor closing its chat window (SIGTERM). Ended by them as Node does it, brain would run none
 * of what it does at its end: the commands it runs in the background, each in a process group
 * of its own, would go on, and the terminal would stay as brain had set it.
 */
export const ENDING_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

export type EndingSignal = (typeof ENDING_SIGNALS)[number];

/** Where the signals are heard and the program ends; `process` itself. */
export interface SignalTarget {
  once(signal: EndingSignal, listener: () => void): unknown;
  exit(code: number): void;
}

/**
 * Makes the ending signals end brain as its own end does, so that what listens for the end of the
 * process runs. The exit code is the one a shell gives a program a signal ended: 128 and the
 * number of the signal.
 */
export function exitOnSignals(target: SignalTarget = process): void {
  for (const signal of ENDING_SIGNALS) target.once(signal, () => target.exit(128 + constants.signals[signal]));
}
