import { api } from "./api";
import { useAppStore } from "../stores/app-store";

const intentKey = "asterdesk.assistant.restart.request.v1";
const validId = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** A refresh failure must retry the receipt, never create a second destructive request. */
export function createAssistantRestartAttempt() {
  let receipt: Awaited<ReturnType<typeof api.assistantRestart>> | undefined;
  let inFlight = false;
  return {
    get committed() { return !!receipt; },
    async run() {
      if (inFlight) throw Error("助理重启正在处理中");
      inFlight = true;
      try {
        if (!receipt) {
          let requestId = localStorage.getItem(intentKey);
          if (requestId !== null && !validId(requestId)) throw Error("本地重启请求记录无效；为保护数据，未发起新的重启");
          if (!requestId) {
            requestId = crypto.randomUUID();
            // Fail closed if persistence is unavailable, before sending destructive IPC.
            localStorage.setItem(intentKey, requestId);
          }
          receipt = await api.assistantRestart({ requestId, confirmed: true });
        }
        const store = useAppStore.getState();
        store.forgetRetiredAssistantSessions(receipt.retiredSessionIds);
        const snapshot = await api.assistantSnapshot();
        if (snapshot.primarySessionId !== receipt.sessionId) throw Error("助理身份已变化，请关闭后刷新；不会重新清空数据");
        const settings = await api.getSettings();
        useAppStore.setState({ settings });
        await store.refreshSessions();
        await store.selectSession(receipt.sessionId, { skipModelPin: true });
        store.setPage("chat");
        localStorage.removeItem(intentKey);
        return receipt;
      } finally { inFlight = false; }
    },
  };
}
