// Find-bar helpers that are pure logic, so the behaviour VS Code users
// take for granted can be tested without a DOM.

/**
 * Is `query` a usable regular expression?
 *
 * The find bar used to "validate" with `new RegExp(query)` — no flags.
 * CodeMirror compiles the same pattern with the flags it actually
 * searches with, so a pattern could pass validation and then never
 * match, and the widget showed "No results" for what was really a
 * broken pattern. Validate with the flags you search with.
 */
export function isValidFindRegex(query: string): boolean {
  if (!query) return true;
  try {
    new RegExp(query, "u");
    return true;
  } catch {
    return false;
  }
}

/**
 * Turn text pasted into the find box into a query that matches it.
 *
 * Dropping several words or a line of code into the find box and
 * getting "No results" is a classic trap: the text you copied usually
 * contains regex metacharacters (., (, [, $) and newlines. VS Code
 * keeps the text literal unless regex mode is on. In regex mode the
 * text is quoted so it still matches itself, and a multi-line paste
 * becomes a whitespace-tolerant pattern instead of a raw newline.
 */
export function pasteToFindQuery(
  text: string,
  opts: { regex: boolean; wholeWord?: boolean },
): { query: string; opts: { regex: boolean; wholeWord?: boolean } } {
  let t = text.length > 2000 ? text.slice(0, 2000) : text;
  t = t.replace(/\r\n?/g, "\n");
  const multiline = t.includes("\n");
  if (multiline) {
    // A pasted block matches by its words, not by its indentation.
    t = t
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join(" ");
  }
  if (!opts.regex) {
    return { query: t, opts };
  }
  let escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (multiline) escaped = escaped.replace(/\s+/g, "\\s+");
  return { query: escaped, opts: { ...opts, regex: true } };
}
