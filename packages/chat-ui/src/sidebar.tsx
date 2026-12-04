import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { HTMLAttributes, ButtonHTMLAttributes, ReactNode } from "react";

/** Shared DOM, not a second mobile imitation. Hosts supply behavior and rich content. */
export function SidebarSessionRow({ status, actions, children, ...props }: HTMLAttributes<HTMLDivElement> & { status?: ReactNode; actions?: ReactNode }) {
  return <div {...props}>{status}{children}{actions}</div>;
}
export function SidebarSessionButton(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...props} className={["thread-item-main", props.className].filter(Boolean).join(" ")} />;
}
export function SidebarSessionContent({ icon, prefix, title, detail }: { icon?: ReactNode; prefix?: ReactNode; title: ReactNode; detail?: ReactNode }) {
  return <>{icon}{prefix}<span className="thread-item-copy">{title}{detail}</span></>;
}
export function SidebarProjectContent({ icon, name }: { icon: ReactNode; name: string }) {
  return <>{icon}<span>{name}</span></>;
}

export function ScrollingThreadTitle({ title }: { title: string }) {
  const viewportRef = useRef<HTMLSpanElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const [overflow, setOverflow] = useState(0);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const label = labelRef.current;
    if (!viewport || !label) return;

    // Rows carrying a status capsule or dot inset the viewport with
    // `padding-right` plus a matching `clip-path`, so the readable band is
    // narrower than the element. Measure it from the box model instead of
    // `clientWidth`, which includes that padding and hid real overflow.
    const measure = () => {
      const style = getComputedStyle(viewport);
      const readable =
        viewport.clientWidth -
        parseFloat(style.paddingRight || "0") -
        parseFloat(style.paddingLeft || "0");
      setOverflow(Math.max(0, Math.ceil(label.scrollWidth - Math.max(0, readable))));
    };
    measure();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    // The label is observed too: its own width changes when the reserved
    // status band appears or a localization swaps to a longer string.
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(label);
    return () => observer.disconnect();
  }, [title]);

  // The old duration grew as `overflow * 35` inside a 1800..6000ms clamp, so a
  // long title crawled for six seconds while a short one already sat on the
  // floor: neighbouring rows scrolled at visibly different rates purely from
  // title length.
  //
  // Scroll at a roughly constant speed instead of a fixed total time. The floor
  // only exists to stop a couple of clipped pixels from flashing past, so it
  // stays low enough to cover the 420ms start delay plus a readable beat
  // without bending the pace of normal rows; the ceiling is a sanity bound.
  // Measured on real rows (7..149px of travel) this keeps every row within a
  // few px/s of the others apart from the extremes.
  const duration = Math.min(4000, Math.max(450, Math.round((overflow / 30) * 1000)));
  const style = {
    "--thread-title-shift": `${overflow}px`,
    "--thread-title-scroll-duration": `${duration}ms`,
  } as CSSProperties;

  return (
    <span
      ref={viewportRef}
      className="thread-item-title"
      data-overflow={overflow > 0 ? "true" : undefined}
      style={style}
    >
      <span ref={labelRef} className="thread-item-title-label">{title}</span>
      <span
        className="thread-item-title-marquee"
        aria-hidden
      >
        {title}
      </span>
    </span>
  );
}

/** Structural primitives preserve desktop markup; platform-specific behavior stays in props. */
export function SidebarSection({ children, ...props }: HTMLAttributes<HTMLElement>) {
  return <section {...props}>{children}</section>;
}
export function SidebarSectionHeader({ children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props}>{children}</div>;
}
export function SidebarSectionToggle({ label, labelId, icon, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & { label: ReactNode; labelId?: string; icon: ReactNode }) {
  return <button type="button" className="sidebar-section-collapse-toggle" {...props}><span id={labelId} className="sidebar-list-label">{label}</span>{icon}</button>;
}
export function SidebarSectionBody({ children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props}>{children}</div>;
}
