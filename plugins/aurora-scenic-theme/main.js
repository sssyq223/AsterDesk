/**
 * Aurora Scenic Theme
 *
 * This plugin contributes appearance data only: one light theme sheet and one
 * host-rendered scenic card. It registers no commands, tools, services, or bus
 * routes, so `onLoad` has nothing to set up — the host applies the CSS as soon
 * as the theme is selected and drops it on switch, disable, or uninstall.
 *
 * The entry point exists because `manifest.main` is required and the runtime
 * expects a lifecycle module in the plugin sandbox.
 */

async function onLoad() {}

async function onUnload() {}

module.exports = {
  onLoad,
  onUnload,
};
