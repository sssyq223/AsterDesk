// Queue regressions must exercise current Host source, not a stale dist build.
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = new URL("../../../../packages/agent-host/src/", import.meta.url);

export async function resolve(specifier, context, next) {
  if (specifier === "@asterdesk/agent-host") {
    return { url: new URL("index.ts", source).href, shortCircuit: true };
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url.startsWith(source.href) && url.endsWith(".ts")) {
    const { outputText } = ts.transpileModule(await readFile(new URL(url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  }
  return next(url, context);
}
