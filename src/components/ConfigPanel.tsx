import { L } from "../lib/i18n";
// 应用配置（语言/主题/非敏感配置项）。MCP server 与工具生成入口已统一搬到 CustomToolsPanel。

import { useEffect, useState } from "react";
import { configGet, configSet, errMessage } from "../lib/ipc";
import { currentTheme, saveTheme, type Theme } from "../lib/theme";
import { applyLang, saveLang, t as tr, type Dict, type Lang } from "../lib/i18n";
import zhDict from "../i18n/zh.json";
import enDict from "../i18n/en.json";

export default function ConfigPanel({ onError, lang, onLangChange }: { onError: (s: string) => void; lang: Lang; onLangChange: (l: Lang) => void }) {
  const [cfg, setCfg] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [theme, setTheme] = useState<Theme>(currentTheme());
  const dict: Dict = lang === "en" ? (enDict as Dict) : (zhDict as Dict);
  const t = (k: string, fallback: string) => tr(dict, k, fallback);

  const switchTheme = async (v: Theme) => {
    if (v === theme) return;
    setTheme(v);
    try { await saveTheme(v, configSet); onError(""); }
    catch (e) { onError(errMessage(e)); }  // DOM 已切、本地已存；后端写失败只提示
  };

  const switchLang = async (l: Lang) => {
    if (l === lang) return;
    onLangChange(l); // 语言状态归 App 所有：App 重渲染后全部 tr()/L() 文案跟着切
    applyLang(l);
    try { await saveLang(l, configSet); onError(""); }
    catch (e) { onError(errMessage(e)); }  // DOM 已切、本地已存；后端写失败只提示
  };

  const load = async () => {
    try {
      const c = await configGet();
      setCfg(c); setDraft({ ...c });
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line */ }, []);

  const saveCfg = async () => {
    setBusy("save-cfg");
    try {
      // 只写有变化的非密钥项（后端也会拒绝密钥类键名）。
      for (const [k, v] of Object.entries(draft)) {
        if (cfg[k] !== v) await configSet(k, v);
      }
      await load();
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const llmKeys = ["llm.provider", "llm.host", "llm.model"];

  return (
    <div className="stack" data-testid="config-panel">
      <section className="card">
        <h2>{t("config.language", L("界面语言"))}</h2>
        <p className="sub-row">{t("config.language_note", L("切换立即生效并记住选择（重启后保持）。"))}</p>
        <div className="row" data-testid="lang-switch">
          <button data-active={lang === "zh"} onClick={() => switchLang("zh")}>{L("中文")}</button>
          <button data-active={lang === "en"} onClick={() => switchLang("en")}>English</button>
        </div>
      </section>

      <section className="card">
        <h2>{t("config.theme", L("外观主题"))}</h2>
        <p className="sub-row">{t("config.theme_note", L("默认浅色。切换立即生效并记住选择（重启后保持）。"))}</p>
        <div className="row" data-testid="theme-switch">
          <button data-active={theme === "light"} onClick={() => switchTheme("light")}>{L("☀ 浅色")}</button>
          <button data-active={theme === "dark"} onClick={() => switchTheme("dark")}>{L("☾ 深色")}</button>
        </div>
      </section>

      <section className="card">
        <h2>{L("应用配置")}</h2>
        <p className="sub-row">{L("非敏感配置；密钥只进密钥链/llm.env，不在此显示或保存。LLM 配置改后需重启生效；云 API 的 ABI_LLM_API_KEY 只写到 llm.env。")}</p>
        {llmKeys.map((k) => (
          <label className="stack" key={k}>{k}
            <input
              value={draft[k] ?? ""}
              placeholder={k === "llm.host" ? L("http://127.0.0.1:11434 或 https://open.bigmodel.cn/api/paas/v4") : k === "llm.model" ? L("qwen2.5:3b 或 glm-4.7-flash") : L("ollama / openai-compatible / 留空=Mock")}
              onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
            />
          </label>
        ))}
        <div className="row actions">
          <button disabled={!!busy} onClick={saveCfg}>{busy === "save-cfg" ? L("保存中…") : L("保存配置")}</button>
        </div>
      </section>
    </div>
  );
}
