/** The name of brain in large letters, shown above the banner when an interactive session starts. */
export const LOGO = String.raw`
 __                           __
|  \                         |  \
| $$____    ______   ______   \$$ _______
| $$    \  /      \ |      \ |  \|       \
| $$$$$$$\|  $$$$$$\ \$$$$$$\| $$| $$$$$$$\
| $$  | $$| $$   \$$/      $$| $$| $$  | $$
| $$__/ $$| $$     |  $$$$$$$| $$| $$  | $$
| $$    $$| $$      \$$    $$| $$| $$  | $$
 \$$$$$$$  \$$       \$$$$$$$ \$$ \$$   \$$`
  .slice(1)
  .split('\n');

/** The columns the logo takes; in a narrower terminal it is left out rather than broken across lines. */
export const LOGO_WIDTH = Math.max(...LOGO.map((line) => line.length));
