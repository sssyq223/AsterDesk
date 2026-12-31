# Bundled browser automation

The Browser tool controls the invoking conversation's retained browser target.
It uses the host's CDP controller, not Playwright or a global foreground tab.

For an already-open page, call Browser with action=tabs (or BrowserREPL with
`await tab.tabs()`), match its title/URL, then select its exact tabId with
action=selectTab (or `await tab.select(tabId)`). Ask if multiple matches remain.
The list belongs only to the invoking conversation and includes unloaded entries
marked available=false; selection never loads, navigates or activates a page.
The Agent target remains fixed when the user switches visible tabs. If it closes
or is evicted, stop and select explicitly instead of silently using another page.
No toolbar handoff is needed. The SDK methods are pi.browser.listTabs() and
pi.browser.selectTab(tabId), gated by the existing browser.cdp permission.

Then use `snapshot` and its current UIDs. Snapshot results include input
capabilities; `capabilities` additionally reports viewport settings and supported
keys. Background webviews allow synthetic click/fill but reject hover and keys.
Native background targets support protocol input without taking desktop focus.

For asynchronous results, use `wait` or add `waitFor` to click/fill/hover/press:

```json
{"action":"click","uid":"<latest UID>","title":"Submit the search","waitFor":{"selector":"#results","text":"Search results","timeoutMs":5000}}
```

Conditions are AND-combined; URL matching is exact. `state:"hidden"` waits for a
selector to be absent or hidden. A timeout reports failure. When a postcondition
fails after dispatch, inspect before retrying: the original action is not undone.
The default limit is 5 seconds, maximum 15 seconds; zero checks immediately.
### Keyboard and downloads

Check `(await tab.capabilities()).result.keyboard` before sending keys. Use the
current page focus. Filling a field does not focus it. If the guest lacks
keyboard focus, ask the user to focus it. Pointer input rejects covered or
disabled targets. Use Shift for uppercase letters. Each chord releases its key.

```js
await tab.press({key:"a", ctrl:true, snapshotAfter:false});
await tab.press({key:"ArrowRight", shift:true, repeat:3});
```

For a direct HTTP(S) or web blob link, start once with the current snapshot UID.
Choose the save location in the native dialog. Check the same tab with the
returned ID. Only a completed result carries the saved path.

```js
const transfer = (await tab.download({uid:linkUid})).result;
const progress = (await tab.download({operation:"wait", downloadId:transfer.downloadId, timeoutMs:5000})).result;
text(progress);
```

Use `status` for an immediate check or `cancel` to request cancellation.
A wait deadline returns the current state. Never click again to poll. Only the
latest transfer per tab is retained. For a script-only export button, use
ordinary UI interaction and verify the outcome manually.

```json
{"action":"viewport","width":390,"height":844,"deviceScaleFactor":3,"mobile":true,"touch":true,"title":"Check the phone layout"}
```

Viewport dimensions range from 240 to 3840 CSS pixels; DPR ranges from 1 to 4.
Use `{"action":"viewport","reset":true}` to restore the panel's viewport.
The user agent and browser engine remain unchanged. Settings belong to one live
target and are cleared on controlled debugger detachment or target destruction.
This is layout/touch-capability emulation, not a complete phone identity.

The public SDK bridge is `pi.browser.automation(input)`, gated by `browser.cdp`.
Raw CDP keeps its existing whitelist. No cookie/storage/network-interception or
cross-target access is added. Existing navigate/snapshot/click/fill/evaluate/
screenshot/console/cdp calls remain supported.

The toolbar speaker button mutes only the selected tab. It preserves the choice
while navigating or switching conversations, and clears it when the tab closes
or the app exits. Audio playback highlights the button; a crossed speaker and
pressed state indicate mute. Failed changes show an inline status. This user
control does not add an agent tool or public SDK method.

### Sign in with a popup

Click the site’s sign-in button in the visible, active Browser tab. A site
can open one restricted HTTP(S) window within five seconds of your input.
The window shares the Browser session so the site can notify the original
page when sign-in finishes and close the popup. Hiding the Browser, switching
tabs, loading a new document in the original tab or closing it ends the popup.

Some providers block embedded sign-in. Ordinary external links still open
in your system browser. The popup is not a new Browser tool or SDK capability.

### Attach a page element to a draft

In the visible Browser tab, choose **Select an element** and wait for the
prompt. Click the highlighted element to insert an HTML file card at the
caret in the main chat for that conversation. This keeps existing text and
cards and does not send a message. Press Esc, switch tabs or conversations,
or hide the Browser to cancel a pending pick.

The file contains a size-limited copy of the element and its descendants.
It omits scripts and masks password values, but page text and other fields
can still contain private information. Review the file or remove the card
before sending.
