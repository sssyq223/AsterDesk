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
  const movingTextRef = useRef<HTMLSpanElement | null>(null);
  const [overflow, setOverflow] = useState(0);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const movingText = movingTextRef.current;
    if (!viewport || !movingText) return;

    const measure = () => {
      setOverflow(Math.max(0, Math.ceil(movingText.scrollWidth - viewport.clientWidth)));
    };
    measure();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(movingText);
    return () => observer.disconnect();
  }, [title]);

  const style = {
    "--thread-title-shift": `${overflow}px`,
    "--thread-title-scroll-duration": `${Math.min(
      6000,
      Math.max(1800, overflow * 35),
    )}ms`,
  } as CSSProperties;

  return (
    <span
      ref={viewportRef}
      className="thread-item-title"
      data-overflow={overflow > 0 ? "true" : undefined}
      style={style}
    >
      <span className="thread-item-title-label">{title}</span>
      <span
        ref={movingTextRef}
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
