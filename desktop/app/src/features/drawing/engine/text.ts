// Text wrapping — our own code. Pure functions; the measurer is injected
// so this works in Node tests (pass a fake) and in the browser
// (pass ctx.measureText). No DOM dependency here.

/** Split `text` into lines that fit `maxWidth`, word by word. */
export function wrapLines(
  text: string,
  maxWidth: number,
  measure: (s: string) => number
): string[] {
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine === "") {
      out.push("");
      continue;
    }
    const words = rawLine.split(/\s+/).filter((w) => w.length > 0);
    let current = "";
    for (const word of words) {
      const candidate = current === "" ? word : current + " " + word;
      if (measure(candidate) <= maxWidth || current === "") {
        current = candidate;
      } else {
        out.push(current);
        current = word;
      }
    }
    // A single word wider than the box: hard-split it by characters.
    while (measure(current) > maxWidth && current.length > 1) {
      let cut = 1;
      while (
        cut < current.length &&
        measure(current.slice(0, cut + 1)) <= maxWidth
      ) {
        cut++;
      }
      out.push(current.slice(0, cut));
      current = current.slice(cut);
    }
    out.push(current);
  }
  return out;
}

/** Height of `lineCount` lines at this font size and line-height. */
export function textHeight(
  lineCount: number,
  fontSize: number,
  lineHeight: number
): number {
  return lineCount * fontSize * lineHeight;
}
