import { useState } from "react";
import {
  gateDecide as gateDecideApi,
  runArbitrate as runArbitrateApi,
  runControl as runControlApi,
  runRetry as runRetryApi,
  type AcceptanceRow, type GateRow, type RunDetail, type StepRow,
} from "../lib/ipc";
import { L } from "../lib/i18n";

// 运行时结果面板：默认展示人类可读的「要点」，原始 JSON 折叠预览。
// 2026-12-22：人工操作（人工门批准/驳回、仲裁/重试、人工干预）从甘特图主区迁入，
// 固定在面板顶部常驻；数据来自 runGet 的 RunDetail，不在本组件发请求；输出走 React 转义。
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
  detail,
  busy,
  arbNote,
  onArbNote,
  onAct,
  pathTarget,
  onPathTarget,
}: {
  step: StepRow | null;
  runId: string;
  autoFollow: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
  acceptance: AcceptanceRow[];
  gates: GateRow[];
  detail: RunDetail | null;
  busy: string | null;
  arbNote: string;
  onArbNote: (v: string) => void;
  onAct: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  pathTarget: string;
  onPathTarget: (v: string) => void;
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

      {/* 人工操作区：固定在面板顶部，与当前选中的步骤无关 */}
      {detail && (
        <div className="srp-actions" data-testid="srp-actions">
          {(() => {
            const pending = detail.gates.filter((g) => g.decidedAt === null);
            if (!pending.length) return null;
            const reasonZh: Record<string, string> = {
              anomaly_review: L("异常清单审核"), pause: L("暂停确认"), takeover: L("人工接管确认"),
              acceptance: L("验收确认"),
            };
            return (
              <div className="stack gantt-action-box gate-top" data-testid="gate-approve-box">
                <h3>{L("待你处理")} · {pending.length} {L("个人工门")}</h3>
                <p className="sub-row">{L("危险操作（退款 / 补发 / 补偿）必须在这里由人确认；批准或驳回后，流程才会继续。")}</p>
                {pending.map((g) => (
                  <div className="gate-card" key={g.id} data-gate-id={g.id}>
                    <div className="row">
                      <strong>{reasonZh[g.reason] ?? g.reason}</strong>
                      <span className="ver">{L("步骤")} {g.stepId}</span>
                    </div>
                    <p className="sub-row">{g.prompt}</p>
                    <div className="row actions">
                      <button disabled={!!busy} data-gate-action="approve"
                        onClick={() => onAct(L("批准"), () => gateDecideApi(g.id, "approve", arbNote || undefined))}>{L("批准通过")}</button>
                      <button disabled={!!busy} data-gate-action="reject"
                        onClick={() => onAct(L("驳回"), () => gateDecideApi(g.id, "reject", arbNote || undefined))}>{L("驳回")}</button>
                    </div>
                  </div>
                ))}
                <label className="stack">{L("批准 / 驳回说明（可选，留痕）")}
                  <input value={arbNote} onChange={(e) => onArbNote(e.target.value)} placeholder={L("写明理由")} />
                </label>
              </div>
            );
          })()}
          {(detail.run.status === "rejected" || detail.run.status === "review") && (
            <div className="stack gantt-action-box" data-testid="arbitration-box">
              <label className="stack">{L("仲裁/重试说明（可选，留痕）")}
                <input value={arbNote} onChange={(e) => onArbNote(e.target.value)} placeholder={L("写明理由")} />
              </label>
              <div className="row actions">
                {detail.run.status === "rejected" && (
                  <button disabled={!!busy} onClick={() => onAct(L("重试"), () => runRetryApi(detail.run.id))}>
                    {L("重试（第 2 轮）")}
                  </button>
                )}
                {detail.run.status === "review" && (
                  <>
                    <button disabled={!!busy} onClick={() => onAct(L("仲裁放行"), () => runArbitrateApi(detail.run.id, "resume", arbNote || undefined))}>
                      {L("仲裁放行")}
                    </button>
                    <button disabled={!!busy} onClick={() => onAct(L("仲裁失败"), () => runArbitrateApi(detail.run.id, "fail", arbNote || undefined))}>
                      {L("仲裁失败")}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          {!["done", "failed", "cancelled"].includes(detail.run.status) && (
            <div className="stack gantt-action-box" data-testid="control-box">
              <h3>{L("人工干预（保留上下文）")}</h3>
              <p className="sub-row">{L("接管把当前步交给人工；改路径只改本次 run 的剩余节点。暂停 / 恢复只放行「暂停门」，不绕过真实人工门——真实人工门请在上方批准。")}</p>
              <label className="stack">{L("改路径目标节点 id（当前步骤见上方步骤列表）")}
                <input value={pathTarget} onChange={(e) => onPathTarget(e.target.value)} placeholder={L("如 n3")} />
              </label>
              <div className="row actions">
                {["running", "pending"].includes(detail.run.status) && (
                  <button disabled={!!busy} onClick={() => onAct(L("暂停"), () => runControlApi(detail.run.id, "pause"))}>{L("暂停")}</button>
                )}
                {detail.run.status === "wait_human" &&
                  (() => {
                    const pending = detail.gates.filter((g) => g.decidedAt === null);
                    const onlyPause = pending.length === 0 || pending.every((g) => g.reason === "pause");
                    return onlyPause ? (
                      <button disabled={!!busy} onClick={() => onAct(L("恢复"), () => runControlApi(detail.run.id, "resume", undefined, arbNote || undefined))}>{L("恢复（暂停门）")}</button>
                    ) : (
                      <span className="sub-row">{L("有真实人工门待批准，「恢复」不可用——请在上方批准。")}</span>
                    );
                  })()}
                <button disabled={!!busy} onClick={() => onAct(L("接管"), () => runControlApi(detail.run.id, "takeover", undefined, arbNote || undefined))}>{L("接管当前步")}</button>
                {detail.steps.some((s) => s.nodeType === "acceptance" && s.status !== "done") && (
                  <button data-testid="skip-acceptance" disabled={!!busy}
                    onClick={() => onAct(L("跳过验收"), () => runControlApi(detail.run.id, "skip_step", undefined, arbNote || undefined))}>{L("跳过验收")}</button>
                )}
                <button disabled={!!busy} onClick={() => onAct(L("改路径"), () => runControlApi(detail.run.id, "change_path", pathTarget, arbNote || undefined))}>{L("改路径")}</button>
              </div>
            </div>
          )}
        </div>
      )}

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
