/**
 * `pnpm check:docs`: offline checks on the Markdown documentation.
 *
 * - Every relative link resolves to a file or directory in the repository,
 *   and every `#anchor` matches a heading of its target (GitHub's slug rules).
 * - Every `pnpm <script>` a document names is a script in package.json, so a
 *   renamed command cannot leave a stale instruction behind. MIGRATION.md is
 *   exempt: it lists the pre-merge names on purpose.
 *
 * External links are not fetched (the check runs offline).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const scripts = new Set(Object.keys(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts ?? {}));
const PNPM_BUILTINS = new Set(['install', 'add', 'exec', 'run', 'workspace', 'dlx']);
const COMMAND_EXEMPT = new Set(['MIGRATION.md']);

function markdownFiles(): string[] {
  const out = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'MIGRATION.md'].map((f) => join(ROOT, f)).filter(existsSync);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.md')) out.push(p);
    }
  };
  walk(join(ROOT, 'docs'));
  return out;
}

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens. */
export function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

const anchorCache = new Map<string, Set<string>>();
function anchors(file: string): Set<string> {
  let set = anchorCache.get(file);
  if (set) return set;
  set = new Set();
  const counts = new Map<string, number>();
  let fenced = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    const m = !fenced && /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = slug(m[1]!);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    set.add(n === 0 ? base : `${base}-${n}`);
  }
  anchorCache.set(file, set);
  return set;
}

const problems: string[] = [];
let links = 0;
let commands = 0;
for (const file of markdownFiles()) {
  const rel = relative(ROOT, file);
  const text = readFileSync(file, 'utf8');
  let fenced = false;
  text.split('\n').forEach((line, i) => {
    const where = `${rel}:${i + 1}`;
    if (line.startsWith('```')) fenced = !fenced;
    if (!COMMAND_EXEMPT.has(rel)) {
      for (const m of line.matchAll(/\bpnpm(?:\s+-s)?\s+([a-z][a-z0-9:-]*)/g)) {
        const name = m[1]!;
        commands++;
        const known = scripts.has(name) || PNPM_BUILTINS.has(name) || (name.endsWith(':') && [...scripts].some((s) => s.startsWith(name)));
        if (!known) problems.push(`${where}: \`pnpm ${name}\` is not a script in package.json`);
      }
    }
    if (fenced) return;
    for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = m[1]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, https:, mailto:
      links++;
      const [path, anchor] = target.split('#') as [string, string | undefined];
      const dest = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
      if (!dest.startsWith(ROOT) || !existsSync(dest)) {
        problems.push(`${where}: link target ${target} does not exist`);
        continue;
      }
      if (anchor !== undefined) {
        if (!dest.endsWith('.md')) {
          problems.push(`${where}: anchor on a non-Markdown target ${target}`);
        } else if (!anchors(dest).has(anchor)) {
          problems.push(`${where}: no heading for #${anchor} in ${relative(ROOT, dest)}`);
        }
      }
    }
  });
}

if (problems.length) {
  for (const p of problems) console.error(p);
  console.error(`${problems.length} documentation problem(s)`);
  process.exit(1);
}
console.log(`docs: ${links} relative links and ${commands} pnpm commands checked, all resolve`);
