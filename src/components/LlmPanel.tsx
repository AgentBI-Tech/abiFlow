import { L } from "../lib/i18n";
import { useEffect, useState } from "react";
import ComboSelect, { type ComboOption } from "./ComboSelect";
import {
  errMessage,
  llmConfigGet,
  llmCodebuddyHostSet,
  llmSetProvider,
  llmStatus,
  sopParseText,
  sopUpsert,
} from "../lib/ipc";

const PROVIDER_OPTIONS: ComboOption[] = [
  { value: "mock", label: L("mock（离线、标注 mock）") },
  { value: "ollama", label: L("ollama（本地模型）") },
  { value: "openai-compatible", label: L("模型 API（OpenAI 兼容）") },
  { value: "codebuddy-sse", label: L("codebuddy-sse（本机 serve）") },
];

export default function LlmPanel({ onError, onSaved }: { onError: (s: string) => void; onSaved?: () => void }) {
  const [status, setStatus] = useState<{ name: string; mock: boolean } | null>(null);
  const [provider, setProvider] = useState("mock");
  const [codebuddyHost, setCodebuddyHost] = useState("http://127.0.0.1:8899");
  const [cfgSaved, setCfgSaved] = useState("");
  const [text, setText] = useState(L("每日检查 agentbi.tech 的异常订单，异常转人工"));
  const [draft, setDraft] = useState("");
  const [name, setName] = useState(L("生成的 SOP"));
  const [busy, setBusy] = useState("");
  const [saved, setSaved] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);

  const busyDot = (label: string) => (
    <span className="busy-indicator"><i className="busy-spinner" />{label}</span>
  );

  useEffect(() => {
    llmStatus().then(setStatus).catch((e) => onError(errMessage(e)));
    llmConfigGet().then((c) => {
      setProvider(c.provider || "mock");
      setCodebuddyHost(c.codebuddyHost || "http://127.0.0.1:8899");
    }).catch((e) => onError(errMessage(e)));
  }, [onError]);

  const switchProvider = async (v: string) => {
    setProvider(v); setCfgSaved("");
    try {
      await llmSetProvider(v);
      setCfgSaved(L("已切换，立即生效（其他 provider 参数保留）"));
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };

  const saveCodebuddyHost = async () => {
    setBusy("cb-host"); setCfgSaved("");
    try {
      await llmCodebuddyHostSet(codebuddyHost);
      setCfgSaved(L("codebuddy host 已保存，立即生效"));
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const parse = async () => {
    setBusy("parse"); setSaved(""); setWarnings([]);
    try {
      const r = await sopParseText(text);
      setDraft(JSON.stringify(r.draft, null, 2));
      setWarnings(r.warnings ?? []);
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const confirmSave = async () => {
    setBusy("save");
    try {
      const def = JSON.parse(draft);
      if (!def.nodes || !def.edges) throw new Error(L("草稿缺 nodes/edges"));
      // 人工确认后才落库；清掉 mock 元字段。
      delete def._mock; delete def._hint;
      // 草稿里的 name / trigger 合法就采用（否则会被静默丢弃）；面板值作缺省。
      const draftName = typeof def.name === "string" && def.name.trim() ? def.name.trim() : name;
      let triggerJson = '{"type":"manual"}';
      const t = def.trigger;
      if (t && typeof t === "object") {
        if (t.type === "interval" && typeof t.secs === "number" && t.secs > 0) {
          triggerJson = JSON.stringify({ type: "interval", secs: Math.floor(t.secs) });
        } else if (t.type === "cron" && typeof t.expr === "string" && t.expr.trim()) {
          triggerJson = JSON.stringify({ type: "cron", expr: t.expr.trim() });
        } else if (t.type === "event" && typeof t.event === "string" && t.event.trim()) {
          triggerJson = JSON.stringify({ type: "event", event: t.event.trim() });
        }
      }
      delete def.name; delete def.trigger;
      const r = await sopUpsert({
        id: undefined, name: draftName, triggerJson, risk: "low",
        ownerPolicy: "hybrid", definition: def, expectVersion: undefined,
      });
      setSaved(L("已保存：") + r.id + L("（v") + r.version + L("）"));
      onSaved?.(); // 通知外层刷新 SOP 列表（本组件保存后 data.sops 会过期）
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  return (
    <>
      <section className="card">
        <h2>{L("LLM Provider 状态")}</h2>
        {!status ? <p className="empty">{L("加载中…")}</p> : (
          <dl className="info">
            <div><dt>Provider</dt><dd>{status.name}</dd></div>
            <div><dt>{L("模式")}</dt><dd>{status.mock ? L("Mock（离线、未接真模型）") : L("真实模型")}</dd></div>
          </dl>
        )}
        <label className="stack">{L("切换 Provider（只改 provider，其他参数保留；立即生效）")}
          <ComboSelect options={PROVIDER_OPTIONS} value={provider}
            onChange={(v) => void switchProvider(v)} triggerClassName="combo-trigger form" menuWidth={280} />
        </label>
        {cfgSaved && <p className="pill on">{cfgSaved}</p>}
        <p className="sub-row">
          {L("四个 provider 的参数各自独立、互不覆盖：")}
          {L("mock=离线标注；ollama=本地（host/model）；模型 API=OpenAI 兼容（host/model/key）；codebuddy-sse=本机 serve。")}
        </p>
        {provider === "codebuddy-sse" && (
          <>
            <label className="stack">{L("codebuddy serve 地址")}
              <input value={codebuddyHost} onChange={(e) => setCodebuddyHost(e.target.value)}
                placeholder="http://127.0.0.1:8899" />
            </label>
            <div className="row actions">
              <button disabled={!!busy} onClick={() => void saveCodebuddyHost()}>{L("保存 serve 地址")}</button>
              {busy === "cb-host" && busyDot(L("正在保存 serve 地址…"))}
            </div>
            <p className="sub-row">
              {L("启动：")}<code>codebuddy --serve --port 8899 --host 127.0.0.1 --auth password --no-session-persistence</code>
              {L("。token 取启动日志里的 Password，填到「自定义工具 → 密钥引用」的 cb_token（值只进 keystore）；每次重启 serve 会变，需重新填。codebuddy-sse 把 prompt 作为任务发给 serve，用 SSE 拿回 markdown 当 LLM 输出。")}
            </p>
          </>
        )}
        <p className="sub-row">
          {L("模型 API 的 key 只从 llm.env 读、不进 config.json，也不显示在本界面；")}
          {L("在「配置」页填 host/model/key，保存后立即生效。")}
        </p>
      </section>

      <section className="card">
        <h2>{L("自然语言生成 SOP（草稿→人工确认）")}</h2>
        <p className="sub-row">{L("模型只产出草稿，不落库、不放行；确认后才保存为可运行 SOP。")}</p>
        <label className="stack">{L("用一句话描述需求")}
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="row actions">
          <button disabled={!!busy} onClick={parse}>{L("生成草稿")}</button>
          {busy === "parse" && busyDot(L("正在生成草稿，模型处理中…"))}
        </div>

        {warnings.length > 0 && (
          <div className="draft-warnings">
            <strong>{L("草稿体检提示（不阻断保存，请核对后再确认）")}</strong>
            <ul>{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
          </div>
        )}

        {draft && (
          <>
            <h3>{L("草稿（可编辑，确认后保存）")}</h3>
            <label className="stack">{L("SOP 名称")}<input value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label className="stack">AST JSON
              <textarea rows={14} value={draft} onChange={(e) => setDraft(e.target.value)} />
            </label>
            <div className="row actions">
              <button disabled={!!busy} onClick={confirmSave}>{L("确认并保存为 SOP")}</button>
              {busy === "save" && busyDot(L("正在保存…"))}
            </div>
            {saved && <p className="pill on">{saved}</p>}
            <p className="sub-row">{L("提示：草稿里若出现 PLACEHOLDER_TOOL，需改成「自定义工具」tab 里已注册的工具 id。")}</p>
          </>
        )}
      </section>
    </>
  );
}
