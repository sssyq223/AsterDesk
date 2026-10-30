import { createContext } from "react";

/** null: outside a retained transcript; undefined: hidden/unselected pane. */
export const ToolDetailSessionContext = createContext<string | null | undefined>(null);
