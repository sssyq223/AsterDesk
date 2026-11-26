type MdastLike = {
  type?: string;
  value?: string;
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
  data?: Record<string, unknown>;
  children?: MdastLike[];
};

/** Convert TeX-style delimiters without changing source offsets. */
export function normalizeLatexMathDelimiters(source: string): string {
  return transformMathSource(source, false);
}

/** Protect prose prices before the length-preserving TeX normalization pass. */
export function escapeMarkdownCurrency(source: string): string {
  return transformMathSource(source, true);
}

/** Keep parser positions anchored to the message before currency escaping. */
export function prepareMarkdownCurrency(source: string) {
  const insertions: number[] = [];
  const escaped = transformMathSource(source, true, insertions);
  return { source: escaped, offsetKey: insertions.join(",") };
}

/** Memoize this mapper by offsetKey so settled streaming blocks stay mounted. */
export function markdownCurrencyOffsetMapper(offsetKey: string) {
  const insertions = offsetKey ? offsetKey.split(",").map(Number) : [];
  return (offset: number) => {
    let low = 0;
    let high = insertions.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (insertions[mid] < offset) low = mid + 1;
      else high = mid;
    }
    return offset - low;
  };
}

function transformMathSource(source: string, currencyOnly: boolean, insertions?: number[]): string {
  const output = source.split("");
  let offset = 0;
  let codeTicks = 0;
  let fence: { char: "`" | "~"; length: number } | null = null;
  let math: { close: ")" | "]"; open: number } | null = null;
  let dollarMath = 0;

  const isEscaped = (index: number) => {
    let slashes = 0;
    while (source[--index] === "\\") slashes++;
    return slashes % 2 === 1;
  };

  const isDelimiter = (index: number, bracket: string) => {
    if (source[index] !== "\\" || source[index + 1] !== bracket) return false;
    let precedingSlashes = 0;
    for (let i = index - 1; i >= 0 && source[i] === "\\"; i--) precedingSlashes++;
    return precedingSlashes % 2 === 0;
  };

  for (const line of source.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!line) continue;
    const body = line.endsWith("\n") ? line.slice(0, -1) : line;
    const fenceMatch = !codeTicks && !math
      ? /^( {0,3})(`{3,}|~{3,})(.*?)(?:\r)?$/.exec(body)
      : null;
    if (fence) {
      if (
        fenceMatch?.[2]?.[0] === fence.char &&
        fenceMatch[2].length >= fence.length &&
        !fenceMatch[3]?.trim()
      ) {
        fence = null;
      }
      offset += line.length;
      continue;
    }
    if (fenceMatch) {
      fence = {
        char: fenceMatch[2][0] as "`" | "~",
        length: fenceMatch[2].length,
      };
      offset += line.length;
      continue;
    }

    for (let i = 0; i < line.length;) {
      const index = offset + i;
      if (math) {
        if (isDelimiter(index, math.close)) {
          if (!currencyOnly) {
            output[math.open] = output[math.open + 1] = "$";
            output[index] = output[index + 1] = "$";
            // Keep display math together through marked's block lexer while
            // retaining offsets for the bracket-display remark plugin.
            for (let j = math.open + 2; j < index; j++) {
              if (output[j] === "\n") output[j] = " ";
            }
          }
          math = null;
          i += 2;
        } else {
          i++;
        }
        continue;
      }

      if (line[i] === "`") {
        let length = 1;
        while (line[i + length] === "`") length++;
        if (!codeTicks) codeTicks = length;
        else if (codeTicks === length) codeTicks = 0;
        i += length;
        continue;
      }
      if (codeTicks) {
        i++;
        continue;
      }
      // Escaping a dollar inside a GFM autolink would change its href.
      if (currencyOnly && (line.startsWith("https://", i) || line.startsWith("http://", i) || line.startsWith("www.", i))) {
        i += /^[^\s<>]+/u.exec(line.slice(i))![0].length;
        continue;
      }
      // Currency stays prose, while paired dollar formulas retain their syntax.
      if (currencyOnly && line[i] === "$" && !isEscaped(index)) {
        let run = 1;
        while (line[i + run] === "$") run++;
        if (dollarMath) {
          if (run === dollarMath) dollarMath = 0;
        } else if (run > 1) {
          dollarMath = run;
        } else {
          const currencyPrefix = /(?:^|[^\p{L}])(?:US|CA|AU|NZ|HK|SG|NT|R)$/u.test(source.slice(Math.max(0, index - 3), index));
          let close = source.indexOf("$", index + 1);
          while (close >= 0 && isEscaped(close)) close = source.indexOf("$", close + 1);
          const numeric = /^\d/u.test(source[index + 1] ?? "");
          const body = close < 0 ? "" : source.slice(index + 1, close);
          // A numeric formula can contain operators, variables and TeX commands.
          // Ordinary words/CJK prose between prices must not become math.
          const prose = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\s[a-zA-Z]{2,}\b/u.test(
            body.replace(/\\(?:text|textrm|mathrm)\{[^}]*\}/gu, "").replace(/\\[a-zA-Z]+/gu, ""),
          );
          const hasMathClose = close >= 0 && source[close + 1] !== "$"
            && !/\d/u.test(source[close + 1] ?? "")
            && !/\n\s*\n/u.test(body) && !(numeric && prose);
          if (numeric && (currencyPrefix || !hasMathClose)) {
            insertions?.push(index + insertions.length);
            output[index] = "\\$";
          } else if (hasMathClose) dollarMath = 1;
        }
        i += run;
        continue;
      }
      if (isDelimiter(index, "(") || isDelimiter(index, "[")) {
        math = {
          close: source[index + 1] === "(" ? ")" : "]",
          open: index,
        };
        i += 2;
        continue;
      }
      i++;
    }
    offset += line.length;
  }

  return output.join("");
}

/** Preserve TeX bracket display semantics after remark-math parses `$$…$$`. */
export function remarkLatexBracketDisplay(source: string) {
  return function latexBracketDisplay() {
    return (tree: MdastLike) => {
      const visit = (node: MdastLike) => {
        const start = node.position?.start?.offset;
        const end = node.position?.end?.offset;
        if (
          node.type === "inlineMath" &&
          typeof start === "number" &&
          typeof end === "number" &&
          source.slice(start, start + 2) === "\\[" &&
          source.slice(end - 2, end) === "\\]"
        ) {
          node.data = {
            ...node.data,
            hProperties: { className: ["language-math", "math-display"] },
          };
        }
        node.children?.forEach(visit);
      };
      visit(tree);
    };
  };
}
