import { resolve } from "node:path";

export function packagedRendererEntry(): string {
  return resolve(__dirname, "../renderer/index.html");
}
