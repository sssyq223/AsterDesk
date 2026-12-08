/**
 * Module-level mutable state for the Electron main process.
 *
 * `index.ts` is the composition root and is held to a line budget by
 * `scripts/check-architecture.mjs`. The bindings below live here because a
 * facade in the root forces the root to own whatever it wraps: while these
 * accessors were written out in `index.ts`, every trim elsewhere just brought
 * the file back to the limit and the next feature broke it again.
 */

import { BrowserWindow, nativeTheme, Tray } from "electron";
import type { AgentEventEnvelope, AppMenuCommand, CloseBehavior } from "@asterdesk/shared";
import { createApplicationLifecycle, type ApplicationLifecycleState, type ApplicationAppearanceState } from "./bootstrap/app-lifecycle";
import { createCloseBehaviorRuntime } from "./bootstrap/close-behavior";
import { createLauncher, type LauncherState } from "./bootstrap/launcher";
import { registerShutdownHandlers, type ShutdownState } from "./bootstrap/shutdown";
import { registerApplicationStartup, type StartupState } from "./bootstrap/startup";
import { type WindowLifecycleState } from "./bootstrap/window";
import { createRuntimeLifecycle } from "./runtime/lifecycle";
import { createSessionLaunchRuntime } from "./runtime/session-launch";
import { AgentSidecar } from "./agent-sidecar";
import type { AgentHostBridge } from "./agent-host-bridge";
import { HostProcess } from "./host-process";
import { reconfigureLanRemoteServer, type LanRemoteServer } from "./lan-remote-server";
import type { McpControlController, McpControlServer } from "./mcp-control";
import type { RelayRemoteService } from "./relay-remote-service";
import {
  emptyWorkPanelReservationState,
  type WindowBounds,
  type WorkPanelReservationState,
} from "./work-panel-window";

type MenuRendererReadyGate = {
  window: BrowserWindow;
  ready: boolean;
  promise: Promise<void>;
  resolve: () => void;
};
type PluginPanelTheme = "light" | "dark";

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let pluginLauncherWindow: BrowserWindow | null = null;
let pluginLauncherCreationPromise: Promise<BrowserWindow> | null = null;
let pluginLauncherAccelerator: string | null = null;
let pluginLauncherBinding: string | null = null;
let toggleWindowAccelerator: string | null = null;
let windowCreationPromise: Promise<void> | null = null;
let applicationBooted = false;
let menuRendererReadyGate: MenuRendererReadyGate | null = null;
let requestedWorkPanelReservation = 0;
let workPanelReservation = emptyWorkPanelReservationState();
let workPanelDisplayKey: string | null = null;
// Base bounds are persistable; last-applied bounds isolate later native deltas.
let workPanelBaseBounds: WindowBounds | null = null;
let workPanelLastAppliedBounds: WindowBounds | null = null;
// A reservation changes native bounds intentionally. The next matching move
// event belongs to that mutation, not to a user dragging the window between
// displays.
let expectedWorkPanelBounds: WindowBounds | null = null;
// Set while a native `move` stream is unaccounted for, which is what separates
// a display change the user caused by dragging from one the OS imposed on
// bounds we asked for (D263). A flag rather than a deadline: attribution must
// not depend on how long the main process took to reach the classification.
let workPanelUserMovePending = false;
let workPanelNativeResizeActive = false;
let workPanelChatResizeActive = false;
let workPanelChatResizeTimer: NodeJS.Timeout | null = null;
let setWorkPanelChatWidthForWindow: ((width: number) => number) | null = null;
let host: HostProcess | null = null;
let sidecar: AgentSidecar | null = null;
let mcpControl: McpControlServer | null = null;
let agentHostBridge: AgentHostBridge | null = null;
let lanRemote: LanRemoteServer | null = null;
let lanRemoteError: string | null = null;
let lanRemoteReconfigure: Promise<LanRemoteServer> | null = null;
let relayRemote: RelayRemoteService | null = null;
let desktopControl: McpControlController | null = null;
let quitting = false;
let shutdownComplete = false;
let shutdownPromise: Promise<void> | null = null;
// User-chosen close behavior on Windows/Linux; "ask" prompts on first close.
// The tray itself is owned by D216 (always present on every platform), so
// close behavior only decides whether a close hides the window to it.
let closeBehavior: CloseBehavior = "ask";
let closePromptOpen = false;
// Set when the user has explicitly confirmed a quit through the confirmation
// dialog (Cmd+Q, tray quit, etc.). Prevents the dialog from showing again when
// `app.quit()` is re-issued after the user confirmed.
let quitConfirmed = false;
let applicationLifecycle: ReturnType<typeof createApplicationLifecycle> | null = null;
let launcherRuntime: ReturnType<typeof createLauncher> | null = null;
let closeBehaviorRuntime: ReturnType<typeof createCloseBehaviorRuntime> | null = null;
/** Product UI locale for shipped-locale update notes (mirrored from settings). */
let updaterLocale = "en";
let pluginPanelTheme: PluginPanelTheme = nativeTheme.shouldUseDarkColors
  ? "dark"
  : "light";
/** Raw theme preference from AppSettings.theme, surfaced by `app.getAppearance`. */
let appThemePreference: string = "system";
/** Last appearance broadcast to plugin panels; avoids redundant pushes. */
let broadcastAppearanceSignature = "";
let userMessageColor: string | undefined;
let pluginPreferences: ApplicationAppearanceState["pluginPreferences"];
let sessionLaunchRuntime: ReturnType<typeof createSessionLaunchRuntime> | null = null;
let appliedMenuSettings: string | null = null;
/**
 * Devtools stay locked until the user opts in via settings (D-dev mode);
 * mirrors `AppSettings.developerMode` so the IPC handler, the F12 shortcut
 * and the macOS View menu all read one flag.
 */
let developerMode = false;
let approvedExecutionDrain: Promise<void> | null = null;
/** Session currently rendered on the chat page; focus remains Main-owned. */
let notificationViewingSessionId: string | null = null;
/**
 * Applies a close-behavior choice. The tray icon is owned by D216 and stays
 * resident on every platform, so switching to "quit" must not destroy it —
 * minimize-to-tray still needs it to bring the window back.
 */
let runtimeLifecycle: ReturnType<typeof createRuntimeLifecycle> | null = null;
let emitAgentEvent: (envelope: AgentEventEnvelope) => void = () => undefined;

// The root keeps its call sites in the same shape (`state.mainWindow`) while the
// bindings above stay plain module-level `let`s: a getter/setter pair is the only
// form that preserves both the declared types and the mutation semantics.
export const pendingApplicationMenuCommands: AppMenuCommand[] = [];

export const applicationLifecycleState: ApplicationLifecycleState = {
  get windowCreationPromise() {
    return state.windowCreationPromise;
  },
  set windowCreationPromise(value) {
    state.windowCreationPromise = value;
  },
  get applicationBooted() {
    return state.applicationBooted;
  },
  set applicationBooted(value) {
    state.applicationBooted = value;
  },
  pendingApplicationMenuCommands,
  get appliedMenuSettings() {
    return state.appliedMenuSettings;
  },
  set appliedMenuSettings(value) {
    state.appliedMenuSettings = value;
  },
};

export const state = {
  get mainWindow() {
    return mainWindow;
  },
  set mainWindow(value) {
    mainWindow = value;
  },
  get tray() {
    return tray;
  },
  set tray(value) {
    tray = value;
  },
  get pluginLauncherWindow() {
    return pluginLauncherWindow;
  },
  set pluginLauncherWindow(value) {
    pluginLauncherWindow = value;
  },
  get pluginLauncherCreationPromise() {
    return pluginLauncherCreationPromise;
  },
  set pluginLauncherCreationPromise(value) {
    pluginLauncherCreationPromise = value;
  },
  get pluginLauncherAccelerator() {
    return pluginLauncherAccelerator;
  },
  set pluginLauncherAccelerator(value) {
    pluginLauncherAccelerator = value;
  },
  get pluginLauncherBinding() {
    return pluginLauncherBinding;
  },
  set pluginLauncherBinding(value) {
    pluginLauncherBinding = value;
  },
  get toggleWindowAccelerator() {
    return toggleWindowAccelerator;
  },
  set toggleWindowAccelerator(value) {
    toggleWindowAccelerator = value;
  },
  get windowCreationPromise() {
    return windowCreationPromise;
  },
  set windowCreationPromise(value) {
    windowCreationPromise = value;
  },
  get applicationBooted() {
    return applicationBooted;
  },
  set applicationBooted(value) {
    applicationBooted = value;
  },
  get menuRendererReadyGate() {
    return menuRendererReadyGate;
  },
  set menuRendererReadyGate(value) {
    menuRendererReadyGate = value;
  },
  get requestedWorkPanelReservation() {
    return requestedWorkPanelReservation;
  },
  set requestedWorkPanelReservation(value) {
    requestedWorkPanelReservation = value;
  },
  get workPanelReservation() {
    return workPanelReservation;
  },
  set workPanelReservation(value) {
    workPanelReservation = value;
  },
  get workPanelDisplayKey() {
    return workPanelDisplayKey;
  },
  set workPanelDisplayKey(value) {
    workPanelDisplayKey = value;
  },
  get workPanelBaseBounds() {
    return workPanelBaseBounds;
  },
  set workPanelBaseBounds(value) {
    workPanelBaseBounds = value;
  },
  get workPanelLastAppliedBounds() {
    return workPanelLastAppliedBounds;
  },
  set workPanelLastAppliedBounds(value) {
    workPanelLastAppliedBounds = value;
  },
  get expectedWorkPanelBounds() {
    return expectedWorkPanelBounds;
  },
  set expectedWorkPanelBounds(value) {
    expectedWorkPanelBounds = value;
  },
  get workPanelUserMovePending() {
    return workPanelUserMovePending;
  },
  set workPanelUserMovePending(value) {
    workPanelUserMovePending = value;
  },
  get workPanelNativeResizeActive() {
    return workPanelNativeResizeActive;
  },
  set workPanelNativeResizeActive(value) {
    workPanelNativeResizeActive = value;
  },
  get workPanelChatResizeActive() {
    return workPanelChatResizeActive;
  },
  set workPanelChatResizeActive(value) {
    workPanelChatResizeActive = value;
  },
  get workPanelChatResizeTimer() {
    return workPanelChatResizeTimer;
  },
  set workPanelChatResizeTimer(value) {
    workPanelChatResizeTimer = value;
  },
  get setWorkPanelChatWidthForWindow() {
    return setWorkPanelChatWidthForWindow;
  },
  set setWorkPanelChatWidthForWindow(value) {
    setWorkPanelChatWidthForWindow = value;
  },
  get host() {
    return host;
  },
  set host(value) {
    host = value;
  },
  get sidecar() {
    return sidecar;
  },
  set sidecar(value) {
    sidecar = value;
  },
  get mcpControl() {
    return mcpControl;
  },
  set mcpControl(value) {
    mcpControl = value;
  },
  get agentHostBridge() {
    return agentHostBridge;
  },
  set agentHostBridge(value) {
    agentHostBridge = value;
  },
  get lanRemote() {
    return lanRemote;
  },
  set lanRemote(value) {
    lanRemote = value;
  },
  get lanRemoteError() {
    return lanRemoteError;
  },
  set lanRemoteError(value) {
    lanRemoteError = value;
  },
  get lanRemoteReconfigure() {
    return lanRemoteReconfigure;
  },
  set lanRemoteReconfigure(value) {
    lanRemoteReconfigure = value;
  },
  get relayRemote() {
    return relayRemote;
  },
  set relayRemote(value) {
    relayRemote = value;
  },
  get desktopControl() {
    return desktopControl;
  },
  set desktopControl(value) {
    desktopControl = value;
  },
  get quitting() {
    return quitting;
  },
  set quitting(value) {
    quitting = value;
  },
  get shutdownComplete() {
    return shutdownComplete;
  },
  set shutdownComplete(value) {
    shutdownComplete = value;
  },
  get shutdownPromise() {
    return shutdownPromise;
  },
  set shutdownPromise(value) {
    shutdownPromise = value;
  },
  get closeBehavior() {
    return closeBehavior;
  },
  set closeBehavior(value) {
    closeBehavior = value;
  },
  get closePromptOpen() {
    return closePromptOpen;
  },
  set closePromptOpen(value) {
    closePromptOpen = value;
  },
  get quitConfirmed() {
    return quitConfirmed;
  },
  set quitConfirmed(value) {
    quitConfirmed = value;
  },
  get applicationLifecycle() {
    return applicationLifecycle;
  },
  set applicationLifecycle(value) {
    applicationLifecycle = value;
  },
  get launcherRuntime() {
    return launcherRuntime;
  },
  set launcherRuntime(value) {
    launcherRuntime = value;
  },
  get closeBehaviorRuntime() {
    return closeBehaviorRuntime;
  },
  set closeBehaviorRuntime(value) {
    closeBehaviorRuntime = value;
  },
  get updaterLocale() {
    return updaterLocale;
  },
  set updaterLocale(value) {
    updaterLocale = value;
  },
  get pluginPanelTheme() {
    return pluginPanelTheme;
  },
  set pluginPanelTheme(value) {
    pluginPanelTheme = value;
  },
  get appThemePreference() {
    return appThemePreference;
  },
  set appThemePreference(value) {
    appThemePreference = value;
  },
  get broadcastAppearanceSignature() {
    return broadcastAppearanceSignature;
  },
  set broadcastAppearanceSignature(value) {
    broadcastAppearanceSignature = value;
  },
  get pluginPreferences() { return pluginPreferences; },
  set pluginPreferences(value) { pluginPreferences = value; },
  get userMessageColor() {
    return userMessageColor;
  },
  set userMessageColor(value) {
    userMessageColor = value;
  },
  get sessionLaunchRuntime() {
    return sessionLaunchRuntime;
  },
  set sessionLaunchRuntime(value) {
    sessionLaunchRuntime = value;
  },
  get appliedMenuSettings() {
    return appliedMenuSettings;
  },
  set appliedMenuSettings(value) {
    appliedMenuSettings = value;
  },
  get developerMode() {
    return developerMode;
  },
  set developerMode(value) {
    developerMode = value;
  },
  get approvedExecutionDrain() {
    return approvedExecutionDrain;
  },
  set approvedExecutionDrain(value) {
    approvedExecutionDrain = value;
  },
  get notificationViewingSessionId() {
    return notificationViewingSessionId;
  },
  set notificationViewingSessionId(value) {
    notificationViewingSessionId = value;
  },
  get runtimeLifecycle() {
    return runtimeLifecycle;
  },
  set runtimeLifecycle(value) {
    runtimeLifecycle = value;
  },
  get emitAgentEvent() {
    return emitAgentEvent;
  },
  set emitAgentEvent(value) {
    emitAgentEvent = value;
  },
};

export const windowLifecycleState: WindowLifecycleState = {
  get mainWindow() {
    return mainWindow;
  },
  set mainWindow(value) {
    mainWindow = value;
  },
  get notificationViewingSessionId() {
    return notificationViewingSessionId;
  },
  set notificationViewingSessionId(value) {
    notificationViewingSessionId = value;
  },
  get requestedWorkPanelReservation() {
    return requestedWorkPanelReservation;
  },
  set requestedWorkPanelReservation(value) {
    requestedWorkPanelReservation = value;
  },
  get workPanelReservation() {
    return workPanelReservation;
  },
  set workPanelReservation(value) {
    workPanelReservation = value;
  },
  get workPanelDisplayKey() {
    return workPanelDisplayKey;
  },
  set workPanelDisplayKey(value) {
    workPanelDisplayKey = value;
  },
  get workPanelBaseBounds() {
    return workPanelBaseBounds;
  },
  set workPanelBaseBounds(value) {
    workPanelBaseBounds = value;
  },
  get workPanelLastAppliedBounds() {
    return workPanelLastAppliedBounds;
  },
  set workPanelLastAppliedBounds(value) {
    workPanelLastAppliedBounds = value;
  },
  get expectedWorkPanelBounds() {
    return expectedWorkPanelBounds;
  },
  set expectedWorkPanelBounds(value) {
    expectedWorkPanelBounds = value;
  },
  get workPanelUserMovePending() {
    return workPanelUserMovePending;
  },
  set workPanelUserMovePending(value) {
    workPanelUserMovePending = value;
  },
  get workPanelNativeResizeActive() {
    return workPanelNativeResizeActive;
  },
  set workPanelNativeResizeActive(value) {
    workPanelNativeResizeActive = value;
  },
  get workPanelChatResizeTimer() {
    return workPanelChatResizeTimer;
  },
  set workPanelChatResizeTimer(value) {
    workPanelChatResizeTimer = value;
  },
  get workPanelChatResizeActive() {
    return workPanelChatResizeActive;
  },
  set workPanelChatResizeActive(value) {
    workPanelChatResizeActive = value;
  },
  get setWorkPanelChatWidthForWindow() {
    return setWorkPanelChatWidthForWindow;
  },
  set setWorkPanelChatWidthForWindow(value) {
    setWorkPanelChatWidthForWindow = value;
  },
  get pluginLauncherBinding() {
    return pluginLauncherBinding;
  },
  set pluginLauncherBinding(value) {
    pluginLauncherBinding = value;
  },
  get closePromptOpen() {
    return closePromptOpen;
  },
  set closePromptOpen(value) {
    closePromptOpen = value;
  },
  get quitConfirmed() {
    return quitConfirmed;
  },
  set quitConfirmed(value) {
    quitConfirmed = value;
  },
  get menuRendererReadyGate() {
    return menuRendererReadyGate;
  },
  set menuRendererReadyGate(value) {
    menuRendererReadyGate = value;
  },
  get quitting() {
    return quitting;
  },
  set quitting(value) {
    quitting = value;
  },
  get tray() {
    return tray;
  },
  set tray(value) {
    tray = value;
  },
  get closeBehavior() {
    return closeBehavior;
  },
  set closeBehavior(value) {
    closeBehavior = value;
  },
  get developerMode() {
    return developerMode;
  },
  set developerMode(value) {
    developerMode = value;
  },
  get pluginLauncherWindow() {
    return pluginLauncherWindow;
  },
  set pluginLauncherWindow(value) {
    pluginLauncherWindow = value;
  },
  get host() {
    return host;
  },
  set host(value) {
    host = value;
  },
};
export const startupState: StartupState = {
  get applicationBooted() {
    return applicationLifecycleState.applicationBooted;
  },
  set applicationBooted(value) {
    applicationLifecycleState.applicationBooted = value;
  },
  get closeBehavior() {
    return closeBehavior;
  },
  set closeBehavior(value) {
    closeBehavior = value;
  },
  get agentHostBridge() {
    return agentHostBridge;
  },
  set agentHostBridge(value) {
    agentHostBridge = value;
  },
  get lanRemote() {
    return lanRemote;
  },
  set lanRemote(value) {
    lanRemote = value;
  },
  get lanRemoteError() {
    return lanRemoteError;
  },
  set lanRemoteError(value) {
    lanRemoteError = value;
  },
  get relayRemote() {
    return relayRemote;
  },
  set relayRemote(value) {
    relayRemote = value;
  },
  backendRouter: null,
  get desktopControl() {
    return desktopControl;
  },
  set desktopControl(value) {
    desktopControl = value;
  },
  get mcpControl() {
    return mcpControl;
  },
  set mcpControl(value) {
    mcpControl = value;
  },
};
export const shutdownState: ShutdownState = {
  get shutdownComplete() {
    return shutdownComplete;
  },
  set shutdownComplete(value) {
    shutdownComplete = value;
  },
  get shutdownPromise() {
    return shutdownPromise;
  },
  set shutdownPromise(value) {
    shutdownPromise = value;
  },
  get quitting() {
    return quitting;
  },
  set quitting(value) {
    quitting = value;
  },
  get quitConfirmed() {
    return quitConfirmed;
  },
  set quitConfirmed(value) {
    quitConfirmed = value;
  },
  get closeBehavior() {
    return closeBehavior;
  },
  set closeBehavior(value) {
    closeBehavior = value;
  },
  get tray() {
    return tray;
  },
  set tray(value) {
    tray = value;
  },
  get pluginLauncherAccelerator() {
    return pluginLauncherAccelerator;
  },
  set pluginLauncherAccelerator(value) {
    pluginLauncherAccelerator = value;
  },
  get toggleWindowAccelerator() {
    return toggleWindowAccelerator;
  },
  set toggleWindowAccelerator(value) {
    toggleWindowAccelerator = value;
  },
};
