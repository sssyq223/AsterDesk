import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@asterdesk/i18n";
import baseCss from "../../apps/desktop/src/styles/base.css";
import katexCss from "katex/dist/katex.min.css";
import { Markdown } from "../../apps/desktop/src/components/Markdown";
import { useCopyTex } from "../../apps/desktop/src/hooks/use-copy-tex";
import { texClipboardPayload } from "../../apps/desktop/src/lib/selection-tex";

declare global { var copyTexProbe: () => Promise<unknown>; }
function check(value: unknown, label: string): asserts value { if (!value) throw Error(label); }
function Fixture({source}:{source:string}) {
  useCopyTex();
  return <main className="prose-chat"><Markdown source={source} /></main>;
}
globalThis.copyTexProbe = async () => {
  const i18n=createInstance();
  await i18n.init({lng:"en",resources:{en:{translation:en}},interpolation:{escapeValue:false}});
  const style=document.createElement("style");style.textContent=baseCss+"\n"+katexCss;document.head.append(style);
  const mount=document.createElement("div");mount.id="root";document.body.append(mount);
  const root=createRoot(mount);
  const render=(source:string)=>flushSync(()=>root.render(<I18nextProvider i18n={i18n}><Fixture source={source}/></I18nextProvider>));
  const select=(element:Element)=>{const range=document.createRange();range.selectNodeContents(element);const s=window.getSelection()!;s.removeAllRanges();s.addRange(range);return s;};
  const copy=()=>{const data=new DataTransfer();const event=new ClipboardEvent("copy",{clipboardData:data,bubbles:true,cancelable:true});document.querySelector("main")!.dispatchEvent(event);return {text:data.getData("text/plain"),prevented:event.defaultPrevented,html:data.getData("text/html")};};
  const results:string[]=[];
  render("Before $x^2$ after.");select(document.querySelector("main p")!);
  let payload=copy();check(payload.text==="Before $x^2$ after."&&payload.prevented,"mixed formula copy");check(!payload.html,"plain TeX clipboard");results.push("mixed prose and inline formula copy");
  const formula=document.querySelector(".katex-html .base")!;select(formula);payload=copy();check(payload.text==="$x^2$","partial formula expands");results.push("partial formula becomes whole TeX");
  const s=window.getSelection()!;const p=document.querySelector("main p")!;const end=p.lastChild!;s.setBaseAndExtent(end,end.textContent!.length,p.firstChild!,0);copy();check(s.anchorNode===end,"backward selection direction");results.push("selection direction survives copy");
  render("$$\nx^2+y^2\n$$");select(document.querySelector(".katex-display")!);check(copy().text.trim()==="$$\nx^2+y^2\n$$","display math delimiters");results.push("display formula copy");
  render("First $x$ and $y$.\n\n- Item $z$\n- plain");select(document.querySelector("main")!);payload=copy();check(payload.text.includes("$x$ and $y$")&&payload.text.includes("Item $z$")&&!payload.text.includes("copy-tex:"),"multiblock copy");results.push("lists and multiple formulas");
  render("Plain text only");select(document.querySelector("main")!);check(!copy().prevented,"ordinary copy unchanged");check(texClipboardPayload(window.getSelection())===null,"no formula payload");results.push("ordinary copy stays native");
  render("Amount \\$5 with $x$.");select(document.querySelector("main")!);check(copy().text.includes("\\$5"),"prose dollar escaped");results.push("prose dollars stay literal");
  render("| A | B |\n| --- | --- |\n| $a+b$ | value |");select(document.querySelector("table")!);check(copy().text.includes("$a+b$")&&copy().text.includes("value"),"table formula");results.push("formulas inside tables");
  root.unmount();check(document.querySelectorAll('[style*="99999"]').length===0,"clone cleanup");
  return {ok:true,checks:results};
};
