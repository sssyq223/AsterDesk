/* Lives in @asterdesk/chat-ui so the desktop and remote transcripts classify
   tools from one implementation. This shim stays so existing desktop importers
   keep their path; do not add logic or copy the values back here. */
export * from "@asterdesk/chat-ui/tool-display";
