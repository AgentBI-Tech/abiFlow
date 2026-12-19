import { L } from "../lib/i18n";
// 应用配置（语言/主题/非敏感配置项）。MCP server 与工具生成入口已统一搬到 CustomToolsPanel。

import { useEffect, useState } from "react";
import { configSet, errMessage, llmConfigGet, llmConfigSet } from "../lib/ipc";
import { currentTheme, saveTheme, type Theme } from "../lib/theme";
import { applyLang, saveLang, t as tr, type Dict, type Lang } from "../lib/i18n";
import zhDict from "../i18n/zh.json";
import enDict from "../i18n/en.json";

export default function ConfigPanel({ onError, lang, onLangChange }: { onError: (s: string) => void; lang: Lang; onLangChange: (l: Lang) => void }) {
  const [busy, setBusy] = useState("");
  const [theme, setTheme] = useState<Theme>(currentTheme());
  const [llm, setLlm] = useState({ provider: "", host: "", model: "", hasApiKey: false });
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [savedMsg, setSavedMsg] = useState("");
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
      const c = await llmConfigGet();
      setLlm(c);
      setApiKeyDraft("");
      setClearKey(false);
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line */ }, []);

  const saveCfg = async () => {
    setBusy("save-cfg");
    setSavedMsg("");
    try {
      // key 输入框留空 = 保留原值；清除按钮 = 写 ""；否则写新值。
      const key = apiKeyDraft.trim();
      const apiKey = clearKey ? "" : (key || null);
      await llmConfigSet({ provider: llm.provider, host: llm.host, model: llm.model, apiKey });
      await load();
      setSavedMsg(clearKey ? L("API key 已清除，立即生效") : L("已保存，立即生效"));
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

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

      <section className="card" data-testid="llm-config">
        <h2>{L("LLM 配置（写入 llm.env，立即生效）")}</h2>
        <p className="sub-row">{L("四项都直接写入 llm.env（权限 600）。密钥不在此显示、不进 config.json 或日志；保存后立即落盘并重建 provider，无需重启。")}</p>
        <label className="stack">{L("provider")}
          <input value={llm.provider} placeholder={L("ollama / openai-compatible / 留空=Mock")}
            onChange={(e) => setLlm((d) => ({ ...d, provider: e.target.value }))} />
        </label>
        <label className="stack">{L("host")}
          <input value={llm.host} placeholder={L("http://127.0.0.1:11434 或 https://open.bigmodel.cn/api/paas/v4")}
            onChange={(e) => setLlm((d) => ({ ...d, host: e.target.value }))} />
        </label>
        <label className="stack">{L("model")}
          <input value={llm.model} placeholder={L("qwen2.5:3b 或 glm-4.7-flash")}
            onChange={(e) => setLlm((d) => ({ ...d, model: e.target.value }))} />
        </label>
        <label className="stack">{L("API key")}
          <input type="password" autoComplete="off" data-testid="llm-api-key"
            value={apiKeyDraft}
            placeholder={llm.hasApiKey ? L("已设置 API key；留空则保留现有 key") : L("尚未设置 API key")}
            onChange={(e) => { setApiKeyDraft(e.target.value); setClearKey(false); }} />
        </label>
        <div className="row actions">
          <button data-testid="llm-save" disabled={!!busy} onClick={saveCfg}>{busy === "save-cfg" ? L("保存中…") : L("保存配置")}</button>
          <button data-testid="llm-clear-key" disabled={!!busy || (!llm.hasApiKey && !apiKeyDraft)}
            onClick={() => { setApiKeyDraft(""); setClearKey(true); }}>{L("清除 API key")}</button>
        </div>
        {savedMsg && <p className="pill on" data-testid="llm-saved">{savedMsg}</p>}
      </section>
    </div>
  );
}
