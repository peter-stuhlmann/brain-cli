/**
 * Skills, sub-agents and plugins written for Claude Code name its tools ("Read", "Bash")
 * and write permission rules its way ("Bash(git add:*)"). brain has its own names, so
 * what such files say is translated here. Names brain already knows are left alone.
 */

const TOOL_NAMES: Record<string, string[]> = {
  read: ['read_file'],
  write: ['write_file'],
  edit: ['edit_file'],
  multiedit: ['edit_file'],
  notebookedit: ['notebook_edit'],
  notebookread: ['read_file'],
  bash: ['shell', 'shell_output', 'shell_stop'],
  powershell: ['shell', 'shell_output', 'shell_stop'],
  bashoutput: ['shell_output'],
  killshell: ['shell_stop'],
  killbash: ['shell_stop'],
  glob: ['glob'],
  grep: ['grep'],
  ls: ['list_dir'],
  webfetch: ['web_fetch'],
  websearch: ['web_search'],
  task: ['task'],
  agent: ['task'],
  taskstop: ['task_stop'],
  taskcreate: ['task_create'],
  taskupdate: ['task_update'],
  taskget: ['task_get'],
  tasklist: ['task_list'],
  taskoutput: ['task_output', 'shell_output'],
  toolsearch: ['tool_search'],
  todowrite: ['todo_write'],
  skill: ['skill'],
  askuserquestion: ['ask_user'],
  enterplanmode: ['enter_plan_mode'],
  exitplanmode: ['exit_plan_mode'],
  enterworktree: ['enter_worktree'],
  exitworktree: ['exit_worktree'],
  monitor: ['monitor'],
  croncreate: ['cron_create'],
  cronlist: ['cron_list'],
  crondelete: ['cron_delete'],
  schedulewakeup: ['schedule_wakeup'],
  pushnotification: ['notify'],
  sendmessage: ['send_message'],
  lsp: ['lsp'],
  listmcpresourcestool: ['list_mcp_resources'],
  readmcpresourcetool: ['read_mcp_resource'],
};

/** The names of brain's tools for a list of tool names that may be written the way Claude Code writes them. */
export function toolNames(names: string[]): string[];
export function toolNames(names: string[] | undefined): string[] | undefined;
export function toolNames(names: string[] | undefined): string[] | undefined {
  if (!names) return undefined;
  const found = new Set<string>();
  for (const raw of names) {
    // "Bash(git add:*)" names a tool with a limit; as a tool it is just "Bash".
    const name = raw.trim().replace(/\(.*\)$/, '');
    if (!name) continue;
    for (const mapped of TOOL_NAMES[name.toLowerCase()] ?? [name]) found.add(mapped);
  }
  return [...found];
}

/**
 * The permission rule of brain for what a skill lists under "allowed-tools". Rules of brain
 * ("edit", "shell:git status") pass through; undefined for what needs no rule or cannot be said.
 *
 * What brain cannot say as narrowly as Claude Code (a rule for some paths, "Edit(src/**)") counts
 * the careful way: a rule that allows is left out, as it would allow more than was meant; one that
 * forbids or asks (`limit`) holds for the whole kind, as it would otherwise forbid nothing.
 */
export function permissionRule(entry: string, limit = false): string | undefined {
  const text = entry.trim();
  if (!text) return undefined;
  const call = /^([A-Za-z_]+)\((.*)\)$/.exec(text);
  const name = (call ? call[1]! : text).toLowerCase();
  // What stands in the brackets, without the "match anything after this" ending: "git add:*", "npm run *".
  const detail = (call?.[2] ?? '').replace(/[:\s]*\*\s*$/, '').trim();

  // A rule of brain is written in small letters; "Read" with a capital is Claude Code's tool, which needs no rule here.
  if (/^(edit|web|shell|mcp|read)(:.+)?$/.test(text)) return text.toLowerCase();
  if (name === 'bash' || name === 'powershell') return detail ? `shell:${detail.toLowerCase()}` : 'shell';
  if (name === 'edit' || name === 'write' || name === 'multiedit' || name === 'notebookedit') return detail && !limit ? undefined : 'edit';
  if (name === 'webfetch') {
    if (/^domain:/i.test(detail)) return `web:${detail.slice('domain:'.length).trim().toLowerCase()}`;
    return detail && !limit ? undefined : 'web';
  }
  if (name === 'websearch') return 'web';
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)(?:__(.+))?$/.exec(text);
  if (mcp) return mcp[2] ? `mcp:${mcp[1]!.toLowerCase()}/${mcp[2].toLowerCase()}` : `mcp:${mcp[1]!.toLowerCase()}`;
  // Reading and searching inside the project need no rule. Forbidding some of it forbids reading outside the project.
  if (limit && detail && ['read', 'grep', 'glob', 'ls'].includes(name)) return 'read';
  return undefined;
}

/** A pattern for the names of brain's tools from one written for Claude Code's, e.g. "Edit|Write" in a hook. */
export function toolPattern(matcher: string | undefined): string | undefined {
  if (!matcher || matcher === '*') return matcher;
  // Only plain lists of names are translated; a real pattern is taken as it is.
  if (!/^[A-Za-z_|]+$/.test(matcher)) return matcher;
  const names = matcher.split('|').flatMap((name) => TOOL_NAMES[name.toLowerCase()] ?? [name]);
  return [...new Set(names)].join('|');
}
