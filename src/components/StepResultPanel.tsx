import { useState } from "react";
import type { StepRow } from "../lib/ipc";
import { L } from "../lib/i18n";

// 运行时结果面板（期 1，纯前端）：展示选中步骤的 outputJson。
// 数据来自 runGet 的 StepRow，不在本组件发请求；输出走 React 转义，不注入 HTML。
function pretty(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export default function StepResultPanel({
  step,
  runId,
  autoFollow,
  onToggleFollow,
  onClose,
}: {
  step: StepRow | null;
  runId: string;
  autoFollow: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [showInput, setShowInput] = useState(false);
  const output = pretty(step?.outputJson ?? null);
  const input = pretty(step?.inputJson ?? null);
  const elapsed = step?.startedAt && step?.finishedAt
    ? `${step.finishedAt - step.startedAt}s`
    : "—";

  async function copy() {
    if (!output) return;
    try {
      await navigator.clipboard.writeText(output);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 非安全上下文下剪贴板不可用，静默不打断查看。
    }
  }

  return (
    <aside className="step-result-panel" data-testid="step-result-panel" data-run-id={runId}>
      <header className="srp-head">
        <strong>{L("结果面板")}</strong>
        <div className="row">
          <button className={autoFollow ? "on" : ""} data-srp-follow
            onClick={onToggleFollow} title={autoFollow ? L("暂停跟随") : L("跟随运行")}>
            {autoFollow ? L("跟随运行") : L("暂停跟随")}
          </button>
          <button className="srp-close" data-srp-close onClick={onClose} title={L("关闭")}>×</button>
        </div>
      </header>
      {!step ? (
        <p className="srp-empty">{L("点击任意步骤查看输出")}</p>
      ) : (
        <>
          <div className="srp-meta" data-srp-meta>
            <span data-srp-seq>#{step.seq}</span>
            <span data-srp-node>{step.nodeType}</span>
            <span data-srp-status>{step.status}</span>
            <span data-srp-elapsed>{elapsed}</span>
          </div>
          <section className="srp-output">
            <div className="srp-section-head">
              <span>{L("步骤输出")}</span>
              {output && <button data-srp-copy onClick={copy}>{copied ? L("已复制") : L("复制")}</button>}
            </div>
            {output ? <pre data-srp-json>{output}</pre> : <p className="srp-empty">{L("该步骤暂无输出")}</p>}
          </section>
          {input && (
            <section className="srp-input">
              <button data-srp-input-toggle onClick={() => setShowInput((v) => !v)}>
                {showInput ? L("收起输入") : L("查看输入")}
              </button>
              {showInput && <pre data-srp-input>{input}</pre>}
            </section>
          )}
        </>
      )}
    </aside>
  );
}
