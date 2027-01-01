import { useEffect, type RefObject } from "react";

/** Inline pills dismiss outside. Docked drawers also allow work in the chat. */
export function useAssistantDrawerDismiss(
  open: boolean,
  variant: "icon" | "pill",
  container: RefObject<HTMLElement | null>,
  trigger: RefObject<HTMLButtonElement | null>,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      trigger.current?.focus();
    };
    const dismissOutside = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || container.current?.contains(target)) return;
      // Keyboard activation of a sibling toolbar button has no mousedown.
      if (event.type === "click" && !target.closest(".assistant-topbar-icon-btn")) return;
      if (variant === "icon" && target.closest(".assistant-chat-surface") &&
          window.matchMedia("(min-width: 1180px)").matches) return;
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", dismissOutside);
    document.addEventListener("click", dismissOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", dismissOutside);
      document.removeEventListener("click", dismissOutside);
    };
  }, [open, variant, container, trigger, setOpen]);
}
