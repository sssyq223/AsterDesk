import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { ThinkingSlider } from "../../chat-ui/src/thinking-slider";
import "../../chat-ui/src/thinking-slider.css";

type Props = {
  levels: string[];
  value: string;
  modelKey: string;
  active: boolean;
  labels: Record<string, string>;
  onChange(level: string): Promise<void>;
};
const roots = new WeakMap<HTMLElement, Root>();

export function renderThinkingSlider(element: HTMLElement, props: Props) {
  let root = roots.get(element);
  if (!root) { root = createRoot(element); roots.set(element, root); }
  flushSync(() => root.render(props.levels.length > 1 ? <ThinkingSlider
    key={props.modelKey} levels={props.levels} value={props.value}
    label="思考强度" formatLevel={level => props.labels[level] || level}
    active={props.active} commitOnRelease onChange={props.onChange}
  /> : null));
}
export function clearThinkingSlider(element: HTMLElement) {
  const root = roots.get(element);
  if (root) { root.unmount(); roots.delete(element); }
}
