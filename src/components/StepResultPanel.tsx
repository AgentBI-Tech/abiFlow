import { useState } from "react";
import type { AcceptanceRow, GateRow, StepRow } from "../lib/ipc";
import { L } from "../lib/i18n";

// 运行时结果面板：默认展示人类可读的「要点」，原始 JSON 折叠预览。
// 数据来自 runGet 的 StepRow，不在本组件发请求；输出走 React 转义，不注入 HTML。
const PREVIEW_LIMIT = 4000;

function parse(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

function size(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function kind(v: unknown): string {
  if (Array.isArray(v)) return `array(${v.length})`;
  if (v !== null && typeof v === "object") return `object(${Object.keys(v as object).length})`;
  return String(v);
}

function scalar(v: unknown, key: string): string {
  if (typeof v === "number" && /(at|time)$/i.test(key) && v > 1e9) {
    return `${v} (${new Date(v * 1000).toLocaleString()})`;
  }
  const s = typeof v === "string" ? v : String(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/** 把巨大的工具输出压成几行要点：status + body 里的标量字段，容器只标大小。 */
function summaryRows(raw: string | null): Array<[string, string]> {
  const v = parse(raw);
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return v === null ? [] : [["output", kind(v)]];
  }
  const o = v as Record<string, unknown>;
  const rows: Array<[string, string]> = [];
  if ("status" in o) rows.push(["status", scalar(o.status, "status")]);
  const body = o.body;
  const src = body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : o;
  for (const [k, val] of Object.entries(src)) {
    if (rows.length >= 12) {
      rows.push(["…", L("其余字段已省略")]);
      break;
    }
    if (src === o && k === "status") continue;
    rows.push([k, val !== null && typeof val === "object" ? kind(val) : scalar(val, k)]);
  }
  return rows;
}

/** 步骤明细列表用的一行摘要（供 App.tsx 复用）。 */
export function stepBrief(s: StepRow): string {
  if (!s.outputJson) return s.status;
  const v = parse(s.outputJson);
  const st = v !== null && typeof v === "object" && !Array.isArray(v) && "status" in (v as object)
    ? `status=${(v as Record<string, unknown>).status} · `
    : "";
  return `${st}${size(s.outputJson.length)}`;
}

export default function StepResultPanel({
  step,
  runId,
  autoFollow,
  onToggleFollow,
  onClose,
  acceptance,
  gates,
}: {
  step: StepRow | null;
  runId: string;
  autoFollow: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
  acceptance: AcceptanceRow[];
  gates: GateRow[];
}) {
  const [copied, setCopied] = useState(false);
  const [showInput, setShowInput] = useState(false);
  const output = step?.outputJson ?? null;
  const input = step?.inputJson ?? null;
  const rows = summaryRows(output);
  const elapsed = step?.startedAt && step?.finishedAt
    ? `${step.finishedAt - step.startedAt}s`
    : "—";
  const myGates = gates.filter((g) => g.stepId === step?.id);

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
              <span>{L("步骤要点")}</span>
              {output && <button data-srp-copy onClick={copy}>{copied ? L("已复制") : L("复制原文")}</button>}
            </div>
            {rows.length > 0 ? (
              <dl className="srp-summary" data-srp-json>
                {rows.map(([k, v]) => (
                  <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
                ))}
              </dl>
            ) : (
              <p className="srp-empty">{L("该步骤暂无输出")}</p>
            )}
          </section>
          {output && (
            <section className="srp-raw">
              <details>
                <summary>{L("原始输出（展开仅预览前 4000 字）")} · {size(output.length)}</summary>
                <pre>{output.slice(0, PREVIEW_LIMIT)}</pre>
                <p className="srp-raw-note">{L("复制原文可获取完整数据")}</p>
              </details>
            </section>
          )}
          {myGates.length > 0 && (
            <section className="srp-checks">
              <div className="srp-section-head"><span>{L("人工门")}</span></div>
              {myGates.map((g) => (
                <p key={g.id} className="srp-check">
                  {g.decision ? `${g.decision} · ` : ""}{g.reason}
                </p>
              ))}
            </section>
          )}
          {acceptance.length > 0 && (
            <section className="srp-checks">
              <div className="srp-section-head"><span>{L("验收结论")}</span></div>
              <ul className="srp-acceptance">
                {acceptance.map((a) => (
                  <li key={a.id} className={a.passed ? "ok" : "bad"}>
                    {a.passed ? "✓" : "✗"} {a.criterion} · {a.checkedBy}
                  </li>
                ))}
              </ul>
            </section>
          )}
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
