import { WorkPanelGuestHost } from "./components/workpanel/WorkPanelGuestHost";
import { ErrorBoundary } from "./features/app/chrome";
import { AppShell } from "./features/app/AppShell";
import { useCopyTex } from "./hooks/use-copy-tex";

export default function App() {
  useCopyTex();
  return (
    <ErrorBoundary>
      <WorkPanelGuestHost />
      <AppShell />
    </ErrorBoundary>
  );
}
