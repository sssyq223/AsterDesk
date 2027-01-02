export function resolve(specifier, context, nextResolve) {
  if (specifier === "electron") return { url: new URL("./theme-electron-fixture.mjs", import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
