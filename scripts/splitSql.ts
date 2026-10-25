/**
 * Splits a migration file into single statements, because the Data API's
 * ExecuteStatement accepts only one statement per call. Handles '--' and
 * block comments, single-quoted strings, quoted identifiers, and $tag$
 * dollar-quoted bodies so semicolons inside them don't split.
 */
export function splitSql(source: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const rest = source.slice(i);

    if (rest.startsWith("--")) {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end + 1;
      current += "\n";
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) throw new Error("Unterminated block comment");
      i = end + 2;
      current += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      // Doubled quotes ('' or "") are escapes and keep the literal open.
      let j = i + 1;
      for (;;) {
        if (j >= source.length) throw new Error(`Unterminated ${ch} quote`);
        if (source[j] === ch) {
          if (source[j + 1] === ch) j += 2;
          else break;
        } else j++;
      }
      current += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(rest);
    if (dollar) {
      const tag = dollar[0];
      const end = source.indexOf(tag, i + tag.length);
      if (end === -1) throw new Error(`Unterminated ${tag} block`);
      current += source.slice(i, end + tag.length);
      i = end + tag.length;
      continue;
    }
    if (ch === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}
