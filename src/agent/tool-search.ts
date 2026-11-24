import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { truncate } from '../text.js';

/**
 * With very many MCP tools, offering all of them in every request costs a lot and confuses
 * the model. Above a limit they are left out until the model finds them with tool_search.
 */

/** With more MCP tools than this, they are offered only once the model found them with tool_search. */
export const DEFER_TOOLS_ABOVE = 40;

/** True when `tools` holds more MCP tools than `limit` (0: never too many). */
export function tooManyMcpTools(tools: ToolSet | undefined, limit = DEFER_TOOLS_ABOVE): boolean {
  return limit > 0 && Object.keys(tools ?? {}).filter((name) => name.startsWith('mcp__')).length > limit;
}

/** What a tool says it does; a description that is made when the tool is offered is not known here. */
const descriptionOf = (definition: ToolSet[string]) => (typeof definition.description === 'string' ? definition.description : '');

/**
 * The tools that fit a search: "select:a,b" names them exactly; otherwise words are looked for
 * in the names (worth more) and in the descriptions. Best first.
 */
export function searchTools(tools: Array<[name: string, definition: ToolSet[string]]>, query: string, limit: number): Array<[string, ToolSet[string]]> {
  if (query.startsWith('select:')) {
    const wanted = query.slice('select:'.length).split(',').map((name) => name.trim());
    return tools.filter(([name]) => wanted.includes(name)).slice(0, limit);
  }
  const words = query.toLowerCase().split(/\W+/).filter(Boolean);
  const score = ([name, definition]: [string, ToolSet[string]]) => {
    const text = `${name.replace(/_/g, ' ')} ${descriptionOf(definition)}`.toLowerCase();
    return words.reduce((sum, word) => sum + (name.toLowerCase().includes(word) ? 3 : 0) + (text.includes(word) ? 1 : 0), 0);
  };
  return tools
    .map((entry) => ({ entry, points: score(entry) }))
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points)
    .map(({ entry }) => entry)
    .slice(0, limit);
}

/** The tool with which the model finds MCP tools that are not offered from the start; what it finds goes into `found`. */
export function toolSearchTool(allTools: () => ToolSet | undefined, found: Set<string>): ToolSet[string] {
  return tool({
    description:
      'Find tools of MCP servers by what they do. There are too many to offer all at once: those this search finds become available ' +
      'from your next step on. Search with a few words ("create issue", "query database"), or "select:name1,name2" for exact names.',
    inputSchema: z.object({ query: z.string(), max_results: z.number().int().min(1).max(20).optional() }),
    execute: async ({ query, max_results }) => {
      const mcp = Object.entries(allTools() ?? {}).filter(([name]) => name.startsWith('mcp__'));
      const hits = searchTools(mcp, query, max_results ?? 8);
      if (!hits.length) return 'No tool matches. Try other words.';
      for (const [name] of hits) found.add(name);
      return `Available from your next step on:\n${hits.map(([name, definition]) => `- ${name}: ${truncate(descriptionOf(definition), 200)}`).join('\n')}`;
    },
  });
}
