import ignore, { type Ignore } from 'ignore';

/** One ignore file's rules, and the directory they are relative to. */
export interface RuleSet {
  /** Workspace-relative directory the rules apply beneath, `''` for the root. */
  base: string;
  rules: Ignore;
}

export function ruleSet(base: string, text: string): RuleSet {
  return { base, rules: ignore().add(text) };
}

/**
 * Whether git would ignore a path, given the ignore files that apply to it.
 *
 * `stack` is ordered from lowest precedence to highest: `.git/info/exclude`, then the
 * root `.gitignore`, then each deeper one. A later file overrides an earlier one, so a
 * nested `!keep.log` re-includes what the root excluded. What this deliberately does not
 * model is re-including a file inside an excluded directory — git does not allow that
 * either, and the walk never enters an excluded directory to find out.
 */
export function isIgnored(stack: readonly RuleSet[], path: string, isDir: boolean): boolean {
  let ignored = false;
  for (const { base, rules } of stack) {
    const relative = base === '' ? path : path.slice(base.length + 1);
    const result = rules.test(isDir ? `${relative}/` : relative);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

/**
 * The user's `petriDish.exclude` patterns, in `.gitignore` syntax.
 *
 * Applied on top of whatever the scan strategy already excludes, and absolute: nothing
 * re-includes a path these exclude. Empty and comment lines are ignored as in any
 * ignore file.
 */
export function excludeMatcher(
  patterns: readonly string[],
): ((path: string, isDir: boolean) => boolean) | null {
  const lines = patterns.map((p) => p.trim()).filter((p) => p.length > 0 && !p.startsWith('#'));
  if (lines.length === 0) return null;
  const rules = ignore().add(lines);
  return (path, isDir) => rules.ignores(isDir ? `${path}/` : path);
}
