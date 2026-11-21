/**
 * "@claude X start" / "@claude X kill" / "@claude X <task>" / "@claude list" / "@claude help"
 */
export type Command =
  | { kind: 'start'; agent: string }
  | { kind: 'kill'; agent: string }
  | { kind: 'stop'; agent: string }
  | { kind: 'status'; agent: string }
  | { kind: 'task'; agent: string; text: string }
  | { kind: 'list' }
  | { kind: 'help' }
  | { kind: 'logout' };

const RESERVED = new Set(['list', 'help', 'logout', 'agents']);
const NAME_RE = /^[\p{L}\p{N}_-]{1,32}$/u;

export function parseCommand(raw: string, triggers: string[]): Command | null {
  const text = raw.trim();
  const m = text.match(/^@(\S+)\s*([\s\S]*)$/u);
  if (!m || !triggers.includes(m[1].toLowerCase().replace(/[,:]$/, ''))) return null;
  const rest = m[2].trim();
  if (!rest) return { kind: 'help' };

  const [first, ...tail] = rest.split(/\s+/);
  const word = first.replace(/[,:]$/, '');
  const lw = word.toLowerCase();
  if (RESERVED.has(lw) && tail.length === 0) {
    return lw === 'logout' ? { kind: 'logout' } : lw === 'help' ? { kind: 'help' } : { kind: 'list' };
  }
  if (!NAME_RE.test(word)) return { kind: 'help' };

  const body = rest.slice(first.length).trim();
  const verb = body.toLowerCase();
  if (verb === 'start') return { kind: 'start', agent: word };
  if (verb === 'kill') return { kind: 'kill', agent: word };
  if (verb === 'stop') return { kind: 'stop', agent: word };
  if (verb === 'status' || verb === '') return { kind: 'status', agent: word };
  return { kind: 'task', agent: word, text: body };
}

export const agentKey = (name: string) => name.toLowerCase();
