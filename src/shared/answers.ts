// Values read from a login shell. Its rc files may print anything before or after them, so each value is printed on a line
// that carries its name and read back by that name, never by its position.
// `value` is shell source for one double-quoted word, such as $PATH or $(command -v claude).
export const answer = (name: string, value: string) => `printf "\\n__WD_${name}__=%s\\n" "${value}"`;
export const answers = (out: string): Record<string, string | undefined> =>
  Object.fromEntries([...out.matchAll(/^__WD_(\w+?)__=(.*)$/gm)].map((m) => [m[1], m[2]!.trim() || undefined]));
