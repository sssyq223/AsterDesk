/**
 * Glass Themes
 *
 * Data-only appearance contribution: two scoped theme sheets (Aurora Scenic
 * and Winter Glass). It registers no commands, tools, services, or bus
 * routes, so `onLoad` has nothing to set up — the host applies the CSS as
 * soon as a theme is selected and drops it on switch, disable, or uninstall.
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
