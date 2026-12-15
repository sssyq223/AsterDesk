import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  inboxNotifications,
  inboxUnreadCount,
  unreadAssistantReports,
  unreadAssistantMessages,
} from "../src/lib/notification-inbox.ts";

const componentSource = await readFile(
  new URL("../src/components/NotificationCenter.tsx", import.meta.url),
  "utf8",
);

function notification(overrides) {
  return {
    id: "notification-1",
    kind: "task.completed",
    sessionId: "session-1",
    sessionTitle: "Session",
    turnId: "turn-1",
    createdAt: "2026-09-04T10:00:00.000Z",
    readAt: null,
    ...overrides,
  };
}

test("inbox hides successful completions and keeps failures in order", () => {
  const rows = inboxNotifications([
    notification({ id: "done-1" }),
    notification({ id: "failed-1", kind: "task.failed" }),
    notification({ id: "done-2", readAt: "2026-09-04T10:01:00.000Z" }),
    notification({ id: "failed-2", kind: "task.failed", readAt: "2026-09-04T10:02:00.000Z" }),
  ]);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["failed-1", "failed-2"],
  );
});

test("inbox unread count ignores unread completions", () => {
  assert.equal(
    inboxUnreadCount([
      notification({ id: "done-1" }),
      notification({ id: "done-2" }),
      notification({ id: "failed-1", kind: "task.failed" }),
      notification({ id: "failed-2", kind: "task.failed", readAt: "2026-09-04T10:02:00.000Z" }),
    ]),
    1,
  );
  assert.equal(inboxUnreadCount([notification({ id: "done-1" })]), 0);
});

test("notification center renders the filtered inbox instead of the raw store", () => {
  assert.match(componentSource, /inboxNotifications\(storedNotifications\)/);
  assert.match(componentSource, /inboxUnreadCount\(storedNotifications\)/);
  assert.doesNotMatch(componentSource, /state\.unreadNotificationCount/);
});

test("assistant reports remain visible without exposing ordinary successes", () => {
  const report = notification({ id: "report", assistantReport: { taskMessageId: "task", callbackMessageId: "callback" } });
  const read = { ...report, id: "read", readAt: "2026-11-01T12:00:00Z" };
  const rows = [notification({}), report, read, notification({ id: "failed", kind: "task.failed" })];
  assert.deepEqual(inboxNotifications(rows).map(n => n.id), ["report", "read", "failed"]);
  assert.equal(inboxUnreadCount(rows), 2);
  assert.deepEqual(unreadAssistantReports(rows, new Set(["session-1"])).map(n => n.id), ["report"]);
  assert.deepEqual(unreadAssistantReports(rows, new Set(["same-title-other-id"])), []);
});


test("assistant unread messages combine replies and reports without counting memory or other sessions",()=>{
 const rows=[notification({id:"reply",assistantReply:true}),notification({id:"report",assistantReport:{taskMessageId:"task",callbackMessageId:"callback"}}),notification({id:"failure",kind:"task.failed"}),notification({id:"read",assistantReply:true,readAt:"read"}),notification({id:"memory",kind:"memory.pending"}),notification({id:"other",sessionId:"worker",assistantReply:true})];
 assert.deepEqual(unreadAssistantMessages(rows,new Set(["session-1"])).map(n=>n.id),["reply","report"]);
 assert.deepEqual(unreadAssistantReports(rows,new Set(["session-1"])).map(n=>n.id),["report"]);
});
