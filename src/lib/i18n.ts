// 多语言：中文（默认）/ 英文。持久化双写，与 lib/theme.ts 同构：
//   localStorage 保证首屏无闪屏（main.tsx 在 React 挂载前同步读），
//   后端 config（config_get/config_set 的 "lang" 键）跨重启/机器权威。
// 组件只调 initLangFromStorage / currentLang / saveLang / langFromBackend / t。

export type Lang = "zh" | "en";

const LS_KEY = "abiflow.lang";

export type Dict = Record<string, string>;

/** 首屏同步读本地语言（main.tsx 用，防闪屏）；无记录默认 zh。 */
export function initLangFromStorage(): Lang {
  const v = localStorage.getItem(LS_KEY);
  return v === "en" ? "en" : "zh";
}

/** 当前生效语言（从 DOM 读，单一真相）。 */
export function currentLang(): Lang {
  return document.documentElement.getAttribute("lang") === "en" ? "en" : "zh";
}

/** 立即把语言写到 <html lang>，CSS/浏览器可据此调整。同步、可在 React 挂载前调用。 */
export function applyLang(lang: Lang): void {
  document.documentElement.setAttribute("lang", lang);
}

/** 切换并双写：本地立即生效、localStorage 落盘、后端 config 异步持久化。 */
export async function saveLang(
  lang: Lang,
  configSet: (k: string, v: string) => Promise<void>,
): Promise<void> {
  applyLang(lang);
  localStorage.setItem(LS_KEY, lang);
  await configSet("lang", lang);
}

/** 用后端 config 的 lang 值校正本地（App 挂载后调）；缺值/非法则不覆盖本地。 */
export function langFromBackend(cfg: Record<string, string>): Lang | null {
  const v = cfg.lang;
  return v === "en" || v === "zh" ? v : null;
}

/** 取文案：缺键时回退到传入的中文原文（未翻译文案保留中文，不显示 key）。 */
export function t(dict: Dict, key: string, fallback: string): string {
  return dict[key] ?? fallback;
}

import zhDict from "../i18n/zh.json";
import enDict from "../i18n/en.json";

/** 组件内快捷翻译：以中文原文作字典键，缺键时回退中文原文。
 *  在渲染期读取 currentLang()，语言切换后子组件重渲染即生效。 */
export function L(zh: string): string {
  const dict: Dict = currentLang() === "en" ? (enDict as Dict) : (zhDict as Dict);
  return dict[zh] ?? zh;
}

/** 随语言切换的时间格式化（保持 24 小时制）。 */
export function formatTime(ts: number | null, withDate = false): string {
  if (!ts) return "—";
  const locale = currentLang() === "en" ? "en-US" : "zh-CN";
  const d = new Date(ts * 1000);
  return withDate
    ? d.toLocaleString(locale, { hour12: false })
    : d.toLocaleTimeString(locale, { hour12: false });
}
