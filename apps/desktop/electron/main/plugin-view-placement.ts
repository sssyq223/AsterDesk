import { BrowserWindow } from "electron";
import type { WorkPanelSurface } from "./work-panel-surface";

/** Owns only the native container. The plugin document always belongs to its view host. */
export class DetachedPluginView {
  private readonly window: BrowserWindow;
  private disposed = false;

  constructor(private readonly surface: WorkPanelSurface, title: string, onClose: () => void) {
    if (!surface.native) throw new Error("PERMISSION_DENIED: this view does not support placement");
    this.window = new BrowserWindow({
      title, width: 1100, height: 760, minWidth: 320, minHeight: 240,
      show: false, autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
    });
    try {
      this.window.setMenu(null);
      this.window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      this.window.on("close", event => {
        if (this.disposed) return;
        event.preventDefault();
        onClose();
      });
      this.window.on("resize", () => this.resize());
      surface.setVisible(false);
      surface.moveToWindow(this.window);
      this.resize();
      surface.setVisible(true);
      this.window.show();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  private resize(): void {
    if (this.disposed || this.window.isDestroyed()) return;
    const { width, height } = this.window.getContentBounds();
    this.surface.setBounds({ x: 0, y: 0, width, height });
  }

  viewport(): { width: number; height: number } | null {
    if (this.disposed || this.window.isDestroyed() || !this.window.isVisible() || this.window.isMinimized() ||
        !this.surface.visible || this.surface.destroyed) return null;
    const { width, height } = this.window.getContentBounds();
    return width > 0 && height > 0 ? { width, height } : null;
  }

  /** Remove the native child before closing its container; closing it must never close the document. */
  release(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.surface.setVisible(false);
    if (!this.surface.destroyed) this.surface.moveToWindow(null);
    if (!this.window.isDestroyed()) this.window.destroy();
  }
}
