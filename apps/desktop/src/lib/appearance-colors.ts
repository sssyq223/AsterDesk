/**
 * The appearance palette lives in `@asterdesk/shared` so the desktop renderer
 * and the remote (LAN/relay) web client resolve the exact same colours from the
 * same preset table. This module is only the desktop import path.
 */
export * from "@asterdesk/shared/appearance-colors";
