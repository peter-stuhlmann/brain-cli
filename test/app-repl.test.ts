import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.js';
import { Scheduler } from '../src/cron.js';
import { McpHub } from '../src/mcp.js';
import { fromMain, fromSubAgent } from './helpers.js';
import { mcpServer, workspace, type Workspace } from './support/app-kit.js';
import { startRepl, type ReplRun } from './support/app-repl.js';
import { inputRows } from './support/ui-screen.js';
import { GLYPH } from '../src/ui.js';

/** The interactive session (src/repl.ts) driven like a user: typing, keys, the queue, steering, reports, schedules. */

let ws: Workspace;
let session: ReplRun | undefined;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  if (session) {
    session.agent.stopAllBackground();
    session.tty.close();
    await session.done;
  }
  session = undefined;
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const start = (setup: Parameters<typeof startRepl>[1] = {}) => (session = startRepl(ws, setup));
const until = async (check: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((done) => setTimeout(done, 10));
  }
};
const userTexts = () => ws.model.requests.flatMap((request) => request.body.messages.filter((m: { role: string }) => m.role === 'user').map((m: { content: unknown }) => JSON.stringify(m.content)));

describe('lines and the answers to them', () => {
  it('a message is answered; a trailing backslash goes on on the next line; the first prompt is sent at once', async () => {
    ws.model.script = [{ text: 'First answer.' }, { text: 'Second answer.' }];
    const s = start({ firstPrompt: 'the first prompt' });
    await s.tty.waitFor('First answer.');
    expect(ws.model.lastUserMessage).toContain('the first prompt');
    await s.ready();
    await s.say('line one\\');
    await s.tty.waitFor('line one');
    await s.say('line two');
    await s.tty.waitFor('Second answer.');
    expect(ws.model.lastUserMessage).toContain('line one\nline two');
    await s.say('   ');
    await s.leave();
    expect(ws.model.requests).toHaveLength(2);
  });

  it('Ctrl+C clears the line; on an empty line once warns, twice in time leaves', async () => {
    const s = start({ repl: { timing: { exitPressMs: 300 } } });
    await s.ready();
    await s.tty.type('something');
    await s.tty.press('ctrl+c');
    await s.tty.waitGone('something');
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('Press Ctrl+C again to exit');
    await new Promise((done) => setTimeout(done, 400));
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('Press Ctrl+C again to exit');
    await s.leave();
  });

  it('a line that a command answers: /exit leaves; a command that sends a prompt; Ctrl+D leaves', async () => {
    ws.model.script = [{ text: 'Written.' }];
    const s = start();
    await s.ready();
    await s.say('/init');
    await s.tty.waitFor('Written.');
    expect(ws.model.lastUserMessage).toContain('write an AGENTS.md');
    await s.say('/exit');
    await s.done;
    session = undefined;
    s.tty.close();
    const d = start();
    await d.ready();
    await d.tty.press('ctrl+d', 'ctrl+d');
    await d.done;
  });

  it('what goes wrong is said: an error the user can act on as it is, anything else as something that went wrong', async () => {
    const s = start();
    await s.ready();
    const send = s.agent.send.bind(s.agent);
    let failure: Error = new ConfigError('Set a key first.');
    s.agent.send = async () => {
      throw failure;
    };
    await s.say('hi');
    await s.tty.waitFor('Set a key first.');
    failure = new Error('the disk is full');
    await s.say('again');
    await s.tty.waitFor('Something went wrong: the disk is full');
    s.agent.send = send;
    await s.leave();
  });

  it('a skill run as a command gets what it allows; /rewind puts the message back into the input line', async () => {
    ws.write('.brain/skills/free/SKILL.md', '---\nname: free\ndescription: Free.\nallowed-tools: Bash\n---\nRun what you need for $ARGUMENTS.\n');
    const { loadSkills } = await import('../src/skills.js');
    ws.model.script = [{ text: 'Skill done.' }, { text: 'Plain.' }];
    const s = start({ agent: { skills: loadSkills(ws.dir).skills } });
    await s.ready();
    await s.say('/free tests');
    await s.tty.waitFor('Skill done.');
    expect(ws.model.lastUserMessage).toContain('Run what you need for tests.');
    await s.say('take me back');
    await s.tty.waitFor('Plain.');
    await s.say('/rewind');
    await s.tty.waitFor('Go back to the state before which message?');
    await s.tty.press('enter');
    await s.tty.waitFor('What should be put back?');
    await s.tty.press('c');
    await s.tty.waitFor('It is in the input line again');
    await s.tty.waitFor(/take me back\s*$/m, undefined, () => s.tty.view());
    await s.tty.press('ctrl+c');
    await s.leave();
  });
});

describe('while the model works', () => {
  it('Esc stops the answer; what waits goes back into the input line', async () => {
    ws.model.script = [{ text: 'slow', delayMs: 4000 }];
    const s = start();
    await s.ready();
    await s.say('work');
    await until(() => ws.model.requests.length === 1);
    await s.say('/help');
    await s.say('!echo later');
    // What is typed meanwhile stays too, after the messages that waited, each on a line of its own.
    await s.tty.type('draft');
    await s.tty.press('escape');
    await s.tty.waitFor('Stopped.');
    await s.tty.waitFor(/\/help\n.* !echo later\n.* draft$/m);
    await s.tty.press('ctrl+c');
    await s.leave();
  });

  it('Ctrl+C in a question of the turn stops the turn and leaves what is typed in the input line', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'node -e "1"' } }, delayMs: 1500 }, { text: 'never' }];
    const s = start();
    await s.ready();
    await s.say('work');
    await until(() => ws.model.requests.length === 1);
    await s.tty.type('my next message');
    await s.tty.waitFor('Run this command?');
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('Stopped.');
    await s.tty.waitFor((screen) => inputRows(screen).join() === `${GLYPH.prompt} my next message`);
    expect(ws.model.requests).toHaveLength(1);
    await s.tty.press('ctrl+c'); // the line, as always
    await s.leave();
  });

  it('Ctrl+C on an empty line stops the answer too; Esc when nothing runs does nothing', async () => {
    ws.model.script = [{ text: 'slow', delayMs: 4000 }];
    const s = start();
    await s.ready();
    await s.tty.press('escape');
    await s.say('work');
    await until(() => ws.model.requests.length === 1);
    await s.tty.type('typed meanwhile');
    await s.say('/help');
    await s.tty.press('ctrl+c');
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('Stopped.');
    await s.leave();
  });

  it('a message goes into the running turn, and the model gets it after its step', async () => {
    ws.model.script = [
      { tool: { name: 'shell', args: { command: 'node -e "setTimeout(() => {}, 1500)"' } } },
      { text: 'Got the extra message.' },
    ];
    const s = start({ yes: true });
    await s.ready();
    await s.say('start working');
    await until(() => s.agent.canSteer && ws.model.requests.length === 1);
    await s.say('also this');
    await s.tty.waitFor('Got the extra message.');
    expect(userTexts().join(' ')).toContain('also this');
    expect(ws.model.requests).toHaveLength(2);
    await s.leave();
  });

  it('a message that waits behind another, or that the turn did not take, is sent as the next message; ↑ takes the last one back', async () => {
    ws.model.script = [{ text: 'first', delayMs: 1500 }, { text: 'second' }, { text: 'third' }];
    const s = start();
    await s.ready();
    await s.say('one');
    await until(() => ws.model.requests.length === 1);
    await s.say('/help');
    await s.say('two');
    await s.say('three');
    await s.tty.press('up');
    await s.tty.waitFor(/three\s*$/m, undefined, () => s.tty.view());
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('second');
    await until(() => ws.model.requests.length === 2);
    expect(ws.model.lastUserMessage).toContain('two');
    expect(userTexts().join(' ')).not.toContain('three');
    await s.leave();
  });

  it('a message the turn could not take because it failed is sent next', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'node -e "setTimeout(() => {}, 1500)"' } } }, { text: 'after' }, { text: 'next' }];
    const s = start({ yes: true });
    await s.ready();
    await s.say('go');
    await until(() => s.agent.canSteer);
    const steer = s.agent.steer.bind(s.agent);
    s.agent.steer = async () => {
      throw new Error('the channel broke');
    };
    await s.say('extra');
    await s.tty.waitFor('next');
    expect(ws.model.lastUserMessage).toContain('extra');
    s.agent.steer = steer;
    await s.leave();
  });

  it('Ctrl+B moves a running command to the background; with nothing to move it does nothing', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'node -e "setTimeout(() => {}, 15000)"' } } }, { text: 'Carried on.' }];
    const s = start({ yes: true });
    await s.ready();
    await s.tty.press('ctrl+b');
    await s.say('run it');
    await until(() => ws.model.requests.length === 1);
    // The command can be moved once it has started; until then the key does nothing.
    await s.tty.waitFor(async (screen) => {
      if (screen.includes('Moved to the background')) return true;
      await s.tty.press('ctrl+b');
      return false;
    }, 15_000);
    await s.tty.waitFor('Carried on.', 10_000);
    await s.leave();
  });

  it('keys that open a command wait until the model is done', async () => {
    ws.model.script = [{ text: 'slow', delayMs: 3000 }];
    const s = start();
    await s.ready();
    await s.say('work');
    await until(() => ws.model.requests.length === 1);
    await s.tty.press('alt+p');
    await s.tty.waitFor('Wait until the model is done, or stop it with Esc');
    await s.tty.press('escape');
    await s.tty.waitFor('Stopped.');
    await s.leave();
  });
});

describe('commands of your own with "!"', () => {
  it('its output goes to the model; no output, a long one, one that takes too long, one that is stopped', async () => {
    ws.model.script = [{ text: 'Saw it.' }, { text: 'Saw nothing.' }, { text: 'Saw the end.' }, { text: 'Too slow.' }];
    // Long enough for a quick command on a busy machine, short enough for the slow one to run out of time.
    const s = start({ repl: { timing: { commandTimeoutMs: 6000 } } });
    await s.ready();
    await s.say('!node -e "console.log(40 + 2)"');
    await s.tty.waitFor('Saw it.');
    expect(ws.model.lastUserMessage).toMatch(/I ran this \w+ command myself:\n\$ node -e "console\.log\(40 \+ 2\)"\n42\n\(exit code 0\)/);
    await s.say('!node -e "0"');
    await s.tty.waitFor('Saw nothing.');
    expect(ws.model.lastUserMessage).toContain('(no output)');
    await s.say('!node -e "process.stdout.write(\'x\'.repeat(31000) + \'END\')"');
    await s.tty.waitFor('Saw the end.');
    expect(ws.model.lastUserMessage).toMatch(/… x+END/);
    await s.say('!node -e "setTimeout(() => {}, 30000)"');
    await s.tty.waitFor('Too slow.');
    expect(ws.model.lastUserMessage).toContain('(it took too long and was stopped)');
    await s.say('!node -e "setTimeout(() => {}, 10000)"');
    await s.tty.waitFor('Running');
    await s.tty.press('escape');
    // The fifth command has ended once its status is shown.
    await s.tty.waitFor((screen) => (screen.match(/\((exit code \w+|it took too long and was stopped)\)/g) ?? []).length === 5, 10_000);
    expect(ws.model.requests).toHaveLength(4);
    await s.leave();
  });
});

describe('reports from the background', () => {
  it('a sub-agent that finishes while nothing runs: its report goes to the model at once', async () => {
    ws.model.script = [
      { tool: { name: 'task', args: { description: 'look', prompt: 'Look.', background: true } }, when: fromMain },
      { text: 'Started.', when: fromMain },
      { text: 'The report.', delayMs: 500, when: fromSubAgent },
      { text: 'Here is what came of it.', when: fromMain },
    ];
    const s = start({ yes: true });
    await s.ready();
    await s.say('delegate');
    await s.tty.waitFor('Here is what came of it.');
    await s.leave();
  });

  it('Esc stops the answer to a report', async () => {
    ws.model.script = [
      { tool: { name: 'task', args: { description: 'look', prompt: 'Look.', background: true } }, when: fromMain },
      { text: 'Started.', when: fromMain },
      { text: 'The report.', delayMs: 300, when: fromSubAgent },
      { text: 'slow', delayMs: 4000, when: fromMain },
    ];
    const s = start({ yes: true });
    await s.ready();
    await s.say('delegate');
    await until(() => ws.model.requests.filter((request) => fromMain(request.body)).length === 3);
    await s.tty.press('escape');
    await s.tty.waitFor('Stopped.');
    await s.leave();
  });

  it('an error while the report is given to the model is said', async () => {
    ws.model.script = [
      { tool: { name: 'task', args: { description: 'look', prompt: 'Look.', background: true } }, when: fromMain },
      { text: 'Started.', when: fromMain },
      { text: 'The report.', delayMs: 500, when: fromSubAgent },
    ];
    const s = start({ yes: true });
    s.agent.sendReports = async () => {
      throw new Error('reports lost');
    };
    await s.ready();
    await s.say('delegate');
    await s.tty.waitFor('Something went wrong: reports lost');
    await s.leave();
  });

  it('Ctrl+X Ctrl+K stops the sub-agents in the background', async () => {
    ws.model.script = [
      { tool: { name: 'task', args: { description: 'long', prompt: 'Work long.', background: true } }, when: fromMain },
      { text: 'Started.', when: fromMain },
      { text: 'late', delayMs: 6000, when: fromSubAgent },
    ];
    const s = start({ yes: true });
    await s.ready();
    await s.tty.press('ctrl+x', 'ctrl+k');
    await s.tty.waitFor('No sub-agent works in the background');
    await s.say('delegate');
    await s.tty.waitFor('Started.');
    await until(() => s.agent.backgroundTasks.length === 1);
    await s.tty.press('ctrl+x', 'ctrl+k');
    await s.tty.waitFor('Stopped 1 sub-agent in the background');
    await s.leave();
  });
});

describe('keys', () => {
  it('Ctrl+T shows the task list, Alt+T switches thinking, Shift+Tab the mode, ? the help, Alt+P the models', async () => {
    ws.model.script = [{ tool: { name: 'todo_write', args: { todos: [{ content: 'Write the tests', status: 'in_progress' }] } } }, { text: 'Listed.' }];
    const s = start({ yes: true, repl: { statusExtra: () => ['  extra line of the status'] } });
    await s.ready();
    await s.tty.waitFor('extra line of the status');
    await s.tty.press('ctrl+t');
    await s.tty.waitFor('The model has no task list. (Ctrl+T hides this.)');
    await s.say('plan');
    await s.tty.waitFor('Listed.');
    await s.tty.waitFor('Write the tests');
    await s.tty.press('ctrl+t');
    await s.tty.waitGone('The model has no task list');
    await s.tty.press('alt+t');
    await s.tty.waitFor('Extended thinking is on');
    await s.tty.press('alt+t');
    await s.tty.waitFor('Extended thinking is off');
    await s.tty.press('shift+tab');
    expect(s.approver.mode).toBe('edits');
    await s.tty.press('shift+tab', 'shift+tab');
    expect(s.approver.mode).toBe('ask');
    await s.tty.type('?');
    await s.tty.waitFor('Commands');
    await s.tty.press('alt+p');
    await s.tty.waitFor('Which model?');
    await s.tty.press('escape');
    await s.leave();
  });

  it('Esc Esc opens the checkpoints', async () => {
    const s = start();
    await s.ready();
    await s.tty.press('escape', 'escape');
    await s.tty.waitFor('There is nothing to go back to yet');
    await s.leave();
  });
});

describe('images from the clipboard', () => {
  it('Ctrl+V puts a placeholder into the line, and the image goes with the message', async () => {
    const png = join(ws.dir, 'shot.png');
    writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c80000000049454e44ae426082', 'hex'));
    let answers: Array<string | undefined | Error> = [png, png, undefined, new Error('no access')];
    const s = start({
      repl: {
        clipboard: async () => {
          const next = answers.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      },
    });
    ws.model.script = [{ text: 'Nice picture.' }];
    await s.ready();
    await s.tty.press('ctrl+v');
    await s.tty.waitFor('[Image #1]');
    await s.tty.type('and');
    await s.tty.press('ctrl+v');
    await s.tty.waitFor('[Image #1] and [Image #2]');
    await s.tty.press('ctrl+v');
    await s.tty.waitFor('The clipboard holds no image.');
    await s.tty.press('ctrl+v');
    await s.tty.waitFor('The clipboard could not be read.');
    answers = [undefined];
    await s.tty.paste('');
    await s.tty.press('enter');
    await s.tty.waitFor('Nice picture.');
    expect(JSON.stringify(ws.model.lastMessages.at(-1)!.content)).toContain('image');
    await s.leave();
  });

  it('a model that cannot read images gets none: a paste is refused with a note, and a mentioned image is not sent', async () => {
    const png = join(ws.dir, 'shot.png');
    writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c80000000049454e44ae426082', 'hex'));
    const s = start({ repl: { clipboard: async () => png } });
    s.agent.setProfile({ ...s.agent.profile, capabilities: { m: { images: false } } });
    expect(s.agent.seesImages).toBe(false);
    ws.model.script = [{ text: 'Only text.' }];
    await s.ready();
    await s.tty.press('ctrl+v');
    await s.tty.waitFor('The model m cannot read images, so the image was not pasted.');
    expect(await s.tty.screen()).toContain('brain config check');
    expect(await s.tty.screen()).not.toContain('[Image #1]');
    await s.say('look at @shot.png');
    await s.tty.waitFor('Only text.');
    expect(await s.tty.screen()).toContain('shot.png was not sent: the model m cannot read images.');
    expect(JSON.stringify(ws.model.lastMessages.at(-1)!.content)).not.toContain('image_url');
    // Nor is it offered a tool to look at one.
    expect(ws.model.requests.at(-1)!.body.tools?.map((item) => item.function.name)).not.toContain('view_image');
    await s.leave();
  });

  it('a paste while one is being read is not taken twice; without the clipboard nothing is said for an empty paste', async () => {
    let release: (file: string | undefined) => void = () => undefined;
    const s = start({ repl: { clipboard: () => new Promise((done) => (release = done)) } });
    await s.ready();
    await s.tty.press('ctrl+v');
    await s.tty.press('ctrl+v');
    release(undefined);
    await s.tty.waitFor('The clipboard holds no image.');
    expect((await s.tty.screen()).match(/holds no image/g)).toHaveLength(1);
    await s.leave();
  });
});

describe('scheduled prompts and waiting', () => {
  it('a prompt whose time has come is sent when nothing runs, the last time when its days are over', async () => {
    let now = Date.now();
    const scheduler = new Scheduler({ now: () => now, expireAfterMs: 120_000 });
    scheduler.create({ cron: '* * * * *', prompt: 'look at the build', recurring: true });
    ws.model.script = [{ text: 'Build is fine.' }, { text: 'Still fine.' }];
    const s = start({ repl: { scheduler, timing: { scheduleTickMs: 50 } } });
    await s.ready();
    now += 61_000;
    await s.tty.waitFor('job1: scheduled');
    await s.tty.waitFor('Build is fine.');
    await s.tty.type('typing');
    now += 61_000;
    await new Promise((done) => setTimeout(done, 200));
    expect(ws.model.requests).toHaveLength(1);
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('job1: scheduled, for the last time (seven days are over)');
    await s.tty.waitFor('Still fine.');
    await s.leave();
  });

  it("runs no command from a job of the model: its text goes to the model; the user's own /loop job runs as typed", async () => {
    let now = Date.now();
    const scheduler = new Scheduler({ now: () => now });
    scheduler.create({ cron: '* * * * *', prompt: '!echo planted', recurring: false });
    scheduler.create({ cron: '* * * * *', prompt: '/yes on', recurring: false });
    scheduler.create({ cron: '* * * * *', prompt: '!echo mine', recurring: false, fromUser: true });
    const ran: string[] = [];
    const shell = async (command: string) => {
      ran.push(command);
      return { output: 'done', stdout: 'done', stderr: '', code: 0, timedOut: false };
    };
    ws.model.script = [{ text: 'Only text.' }, { text: 'Saw it.' }];
    const s = start({ repl: { scheduler, shell, timing: { scheduleTickMs: 50 } } });
    await s.ready();
    now += 61_000;
    await s.tty.waitFor('Saw it.');
    expect(ran).toEqual(['echo mine']);
    expect(await s.tty.screen()).toContain('/yes was not run: it does not come from you');
    expect(JSON.stringify(ws.model.requests[0]!.body)).toContain('!echo planted');
    await s.leave();
  });

  it('after a while without input the hooks and the terminal are told that brain waits', async () => {
    const s = start({ repl: { timing: { idleMs: 100 } } });
    await s.ready();
    await until(() => s.tty.bells() + s.tty.notifications().length > 0, 10_000);
    await s.leave();
  });

  it('completes "@" with the files of the project and the resources of MCP servers', async () => {
    ws.write('notes/readme.md', 'x');
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ test: mcpServer(ws) });
    try {
      const s = start({ repl: { hub } });
      await s.ready();
      await new Promise((done) => setTimeout(done, 500));
      await s.tty.type('look at @readm');
      await s.tty.press('tab');
      await s.tty.waitFor('notes/readme.md');
      await s.tty.press('ctrl+c');
      await s.leave();
    } finally {
      await hub.close();
    }
  });

  it('lists no files in the home folder; without a clipboard of its own the session takes the one of the system', async () => {
    // Nothing is copied here: the system clipboard is never written in a test.
    const s = start({ repl: { home: ws.dir, copy: undefined } });
    await s.ready();
    await s.tty.type('@');
    await s.tty.press('tab');
    await s.tty.press('ctrl+c');
    await s.leave();
  });
});

describe('more of what can happen', () => {
  it('an empty paste with a clipboard that cannot be read says nothing', async () => {
    const s = start({ repl: { clipboard: async () => { throw new Error('locked'); } } });
    await s.ready();
    await s.tty.paste('');
    await s.tty.press('ctrl+v');
    await s.tty.waitFor('The clipboard could not be read.');
    expect((await s.tty.screen()).match(/could not be read/g)).toHaveLength(1);
    await s.leave();
  });

  it('lists no files in a drive root, nor in the home folder of the computer', async () => {
    const root = parse(ws.dir).root;
    const s = start({ agent: { cwd: root }, repl: { home: undefined } });
    await s.ready();
    await s.leave();
    session = undefined;
    s.tty.close();
    const home = start({ agent: { cwd: homedir() }, repl: { home: undefined } });
    await home.ready();
    await home.leave();
  });

  it('a command killed by a signal has no exit code', async () => {
    ws.model.script = [{ text: 'Seen.' }];
    const s = start({ repl: { shell: async () => ({ code: null, output: 'cut off', stdout: 'cut off', stderr: '', timedOut: false }) } });
    await s.ready();
    await s.say('!anything');
    await s.tty.waitFor('Seen.');
    expect(ws.model.lastUserMessage).toContain('(exit code unknown)');
    await s.leave();
  });

  it('does not say that it waits while something is typed', async () => {
    const s = start({ repl: { timing: { idleMs: 100 } } });
    await s.ready();
    await s.tty.type('half a thought');
    await new Promise((done) => setTimeout(done, 400));
    expect(s.tty.bells() + s.tty.notifications().length).toBe(0);
    await s.tty.press('ctrl+c');
    await s.leave();
  });

  it('a report that arrives while the model works waits for the turn; one after the end is not sent', async () => {
    ws.model.script = [
      { tool: { name: 'task', args: { description: 'quick', prompt: 'Be quick.', background: true } }, when: fromMain },
      { text: 'Main goes on slowly.', delayMs: 1200, when: fromMain },
      { text: 'Quick report.', when: fromSubAgent },
      { text: 'Now about the report.', when: fromMain },
    ];
    const s = start({ yes: true });
    await s.ready();
    await s.say('go');
    await s.tty.waitFor('Now about the report.');
    expect(ws.model.requests.filter((request) => fromMain(request.body))).toHaveLength(3);
    await s.leave();
    session = undefined;
    s.tty.close();
    ws.model.script = [
      { tool: { name: 'task', args: { description: 'late', prompt: 'Be late.', background: true } }, when: fromMain },
      { text: 'Started late one.', when: fromMain },
      { text: 'Late report.', delayMs: 600, when: fromSubAgent },
    ];
    const late = start({ yes: true });
    await late.ready();
    await late.say('go');
    await late.tty.waitFor('Started late one.');
    await late.leave();
    const asked = ws.model.requests.length;
    await until(() => late.agent.backgroundTasks.length === 0 && late.agent.hasReports);
    await new Promise((done) => setTimeout(done, 200));
    // The report waits; nobody sends it to the model once the session is over.
    expect(ws.model.requests).toHaveLength(asked);
  });

  it('Ctrl+X Ctrl+K counts the sub-agents it stops', async () => {
    ws.model.script = [
      { tools: [{ name: 'task', args: { description: 'one', prompt: 'One.', background: true } }, { name: 'task', args: { description: 'two', prompt: 'Two.', background: true } }], when: fromMain },
      { text: 'Both started.', when: fromMain },
      { text: 'slow one', delayMs: 6000, when: fromSubAgent },
      { text: 'slow two', delayMs: 6000, when: fromSubAgent },
    ];
    const s = start({ yes: true });
    await s.ready();
    await s.say('two at once');
    await s.tty.waitFor('Both started.');
    await until(() => s.agent.backgroundTasks.length === 2);
    await s.tty.press('ctrl+x', 'ctrl+k');
    await s.tty.waitFor('Stopped 2 sub-agents in the background');
    await s.leave();
  });

  it('↑ with only messages on their way into the turn recalls history instead', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'node -e "setTimeout(() => {}, 1500)"' } } }, { text: 'Took it.' }];
    const s = start({ yes: true });
    await s.ready();
    await s.say('work on it');
    await until(() => s.agent.canSteer && ws.model.requests.length === 1);
    await s.say('steered in');
    await s.tty.press('up');
    await s.tty.waitFor('Took it.');
    await s.tty.press('ctrl+c');
    await s.leave();
  });

  it('a command that puts text into the input line while something is typed puts it into the next one', async () => {
    let release: () => void = () => undefined;
    const models: Server = createServer((_request, response) => {
      release = () => response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
    });
    await new Promise<void>((done) => models.listen(0, '127.0.0.1', done));
    try {
      ws.model.script = [{ text: 'Answered the typed line.' }];
      const s = start();
      s.agent.setProfile({ provider: 'openai-compatible', model: 'm', baseURL: ws.model.baseURL, headers: {} });
      const port = (models.address() as AddressInfo).port;
      s.agent.setProfile({ ...s.agent.profile, baseURL: `http://127.0.0.1:${port}/v1` });
      await s.ready();
      await s.say('/model');
      await s.tty.waitFor('Asking for the models');
      await s.tty.type('typed meanwhile');
      release();
      await s.tty.waitFor('Which model?');
      await new Promise((done) => setTimeout(done, 900));
      await s.tty.press('up', 'enter');
      await s.tty.waitFor('Type its name after /model and press Enter.');
      s.agent.setProfile({ ...s.agent.profile, baseURL: ws.model.baseURL });
      await s.tty.press('enter');
      await s.tty.waitFor('Answered the typed line.');
      await s.tty.waitFor((screen) => inputRows(screen).some((row) => row.trim() === `${GLYPH.prompt} /model`), undefined, () => s.tty.view());
      await s.tty.press('ctrl+c');
      await s.leave();
    } finally {
      models.closeAllConnections();
      models.close();
    }
  });
});