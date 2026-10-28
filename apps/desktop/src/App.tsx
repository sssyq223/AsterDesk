import { WorkPanelGuestHost } from "./components/workpanel/WorkPanelGuestHost";
import { ErrorBoundary } from "./features/app/chrome";
import { AppShell } from "./features/app/AppShell";

export default function App() {
  return (
    <ErrorBoundary>
      <WorkPanelGuestHost />
      <AppShell />
    </ErrorBoundary>
  );
}
