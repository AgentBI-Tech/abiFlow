import { L } from "../lib/i18n";
import { useEffect, useState } from "react";
import {
  errMessage,
  llmStatus,
  sopParseText,
  sopUpsert,
} from "../lib/ipc";

export default function LlmPanel({ onError }: { onError: (s: string) => void }) {
  const [status, setStatus] = useState<{ name: string; mock: boolean } | null>(null);
  const [text, setText] = useState(L("每日检查 agentbi.tech 的异常订单，异常转人工"));
  const [draft, setDraft] = useState("");
  const [name, setName] = useState(L("生成的 SOP"));
  const [busy, setBusy] = useState("");
  const [saved, setSaved] = useState("");

  useEffect(() => {
    llmStatus().then(setStatus).catch((e) => onError(errMessage(e)));
  }, [onError]);

  const parse = async () => {
    setBusy("parse"); setSaved("");
    try {
      const d = await sopParseText(text);
      setDraft(JSON.stringify(d, null, 2));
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
      const r = await sopUpsert({
        id: undefined, name, triggerJson: '{"type":"manual"}', risk: "low",
        ownerPolicy: "hybrid", definition: def, expectVersion: undefined,
      });
      setSaved(L("已保存：") + r.id + L("（v") + r.version + L("）"));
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
        <p className="sub-row">
          {L("默认 Mock（输出标注 mock）。可切两类真模型，核心代码不动：")}
          {L("① 本地 Ollama：ABI_LLM_PROVIDER=ollama、ABI_LLM_HOST=http://127.0.0.1:11434、ABI_LLM_MODEL=qwen2.5:3b；")}
          {L("② 云 API（OpenAI 兼容，如智谱 GLM）：ABI_LLM_PROVIDER=openai-compatible、")}
          ABI_LLM_HOST=https://open.bigmodel.cn/api/paas/v4、ABI_LLM_MODEL=glm-4.7-flash、
          {L("ABI_LLM_API_KEY=你的key。")}
        </p>
        <p className="sub-row">
          {L("云 API 的 key 只从 env 读、不进 config.json，也不显示在本界面；")}
          {L("把它写进配置目录下的 llm.env（权限 600），重启生效。切厂商只需改 host/model/key。")}
        </p>
      </section>

      <section className="card">
        <h2>{L("自然语言生成 SOP（草稿→人工确认）")}</h2>
        <p className="sub-row">{L("模型只产出草稿，不落库、不放行；确认后才保存为可运行 SOP。")}</p>
        <label className="stack">{L("用一句话描述需求")}
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="row actions"><button disabled={!!busy} onClick={parse}>{L("生成草稿")}</button></div>

        {draft && (
          <>
            <h3>{L("草稿（可编辑，确认后保存）")}</h3>
            <label className="stack">{L("SOP 名称")}<input value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label className="stack">AST JSON
              <textarea rows={14} value={draft} onChange={(e) => setDraft(e.target.value)} />
            </label>
            <div className="row actions">
              <button disabled={!!busy} onClick={confirmSave}>{L("确认并保存为 SOP")}</button>
            </div>
            {saved && <p className="pill on">{saved}</p>}
            <p className="sub-row">{L("提示：草稿里若出现 PLACEHOLDER_TOOL，需改成「自定义工具」tab 里已注册的工具 id。")}</p>
          </>
        )}
      </section>
    </>
  );
}
