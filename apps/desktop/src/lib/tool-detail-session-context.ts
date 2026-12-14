import { createContext } from "react";

export const MemberTraceContext = createContext(false);

/** Stable owning session; null outside a transcript, undefined without a selection.
 * Detail readers gate their requests on selection, without invalidating every
 * collapsed row when a retained pane changes visibility.
 */
export const ToolDetailSessionContext = createContext<string | null | undefined>(null);
