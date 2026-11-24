/** How brain draws the user's attention when it waits for them: the terminal bell and desktop notifications. */

/** How `Terminal.attention` reaches the user: "auto" rings the bell and shows a notification where the terminal has one. */
export type AttentionChannel = 'auto' | 'bell' | 'notification' | 'off';

const BELL = '\x07';

/**
 * The escape sequence that makes the terminal show a desktop notification: "OSC 9" for iTerm2,
 * Ghostty and WezTerm, "OSC 99" for kitty. Empty for a terminal that is not known to have one.
 */
export function notificationSequence(message: string, env: NodeJS.ProcessEnv): string {
  const text = message.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
  // Inside tmux or screen the sequence would not reach the terminal.
  if (!text || env.TMUX || env.STY) return '';
  const program = (env.TERM_PROGRAM ?? '').toLowerCase();
  const term = env.TERM ?? '';
  if (env.KITTY_WINDOW_ID || term === 'xterm-kitty') return `\x1b]99;;${text}\x1b\\`;
  if (['iterm.app', 'ghostty', 'wezterm'].includes(program) || term === 'xterm-ghostty' || env.WEZTERM_PANE) return `\x1b]9;${text}${BELL}`;
  return '';
}

/** What `Terminal.attention` writes for a channel: the notification, the bell, both or nothing. */
export function attentionSequence(message: string, channel: AttentionChannel, env: NodeJS.ProcessEnv): string {
  if (channel === 'off') return '';
  const notification = channel === 'bell' ? '' : notificationSequence(message, env);
  return `${notification}${channel === 'notification' ? '' : BELL}`;
}
