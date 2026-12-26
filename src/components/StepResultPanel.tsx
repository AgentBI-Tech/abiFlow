import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { AlertTriangle } from "lucide-react";
import {
  artifactRead,
  gateDecide as gateDecideApi,
  runArbitrate as runArbitrateApi,
  runControl as runControlApi,
  runRetry as runRetryApi,
  toolGet,
  type AcceptanceRow, type ArtifactContent, type ArtifactRow,
  type GateRow, type RunDetail, type StepRow,
} from "../lib/ipc";
import { L } from "../lib/i18n";
import ArtifactView from "./ArtifactView";
import JsonView from "./JsonView";

// 运行时结果面板：默认展示人类可读的「要点」，原始 JSON 折叠预览。
// 2026-12-22：人工操作（人工门批准/驳回、仲裁/重试、人工干预）从甘特图主区迁入，
// 固定在面板顶部常驻；数据来自 runGet 的 RunDetail，不在本组件发请求；输出走 React 转义。
const PREVIEW_LIMIT = 4000;
// 与 App.tsx 一致：后端后台推进失败写进 run.note 的标记。
const ERROR_NOTE_MARK = "推进失败：";

function parse(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

/** 完整输出是对象/数组 JSON 时才交给 JsonView；截断后的 JSON 无法解析，会只剩「原文」。 */
function isJsonObject(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const v = JSON.parse(raw);
    return v !== null && typeof v === "object";
  } catch { return false; }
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

/** 审阅门 prompt 形如「… · 第 3/10 项 · 文件名」，抽出进度与当前项标题。 */
function reviewProgress(prompt: string): { label: string; title: string } | null {
  const m = prompt.match(/\u7b2c\s*(\d+)\s*\/\s*(\d+)\s*\u9879(?:\s*\u00b7\s*(.+))?$/);
  if (!m) return null;
  return {
    label: L("第 {k}/{n} 项").replace("{k}", m[1]).replace("{n}", m[2]),
    title: m[3] ?? "",
  };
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

type OutputField = { path: string; note: string };

/** 读工具 scope.output_fields：对象 {path,note} 或字符串（整串当 path）。 */
function declaredOutputFields(scope: Record<string, unknown> | undefined): OutputField[] {
  const arr = scope?.output_fields;
  if (!Array.isArray(arr)) return [];
  return arr.map((v) => {
    if (typeof v === "string") return { path: v.trim(), note: "" };
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return {
        path: typeof o.path === "string" ? o.path.trim() : "",
        note: typeof o.note === "string" ? o.note.trim() : "",
      };
    }
    return { path: "", note: "" };
  }).filter((f) => f.path);
}

/** 按点分路径取值，兼容 body.result.fixes、items[0].name 两种写法。 */
function pathValue(root: unknown, path: string): unknown {
  const tokens = path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean);
  let cur: unknown = root;
  for (const t of tokens) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[t];
  }
  return cur;
}

function objectTitle(o: Record<string, unknown>): string {
  for (const k of ["title", "name", "message", "detail", "code", "label", "id"]) {
    const v = o[k];
    if (v !== null && v !== undefined && typeof v !== "object") return String(v);
  }
  return JSON.stringify(o);
}

function fieldValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? L("是") : L("否");
  if (Array.isArray(v)) {
    if (!v.length) return L("无");
    const items = v.slice(0, 6).map((x) => {
      if (x !== null && typeof x === "object" && !Array.isArray(x)) return objectTitle(x as Record<string, unknown>);
      return String(x);
    }).join("；");
    return v.length > 6
      ? `${items}${L("…（共 {n} 项）").replace("{n}", String(v.length))}` : items;
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).slice(0, 4)
      .map(([k, x]) => `${k}=${x !== null && typeof x === "object" ? kind(x) : String(x)}`).join("，");
    return entries.length > 160 ? `${entries.slice(0, 160)}…` : entries || L("空对象");
  }
  const s = String(v);
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

/** 按工具声明的 output_fields 生成「结论」行；无字段或无命中时返回空数组，交回通用摘要。 */
function conclusionRows(raw: string | null, fields: OutputField[]): Array<[string, string]> {
  if (!fields.length || !raw) return [];
  const v = parse(raw);
  if (v === null || typeof v !== "object") return [];
  return fields.map((f): [string, string] => [f.note || f.path, fieldValue(pathValue(v, f.path))])
    .filter(([, val]) => val !== "—");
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
  reviewMode,
  busy,
  arbNote,
  onArbNote,
  onAct,
  pathTarget,
  onPathTarget,
  artifacts,
  activeArtifactId,
  onSelectArtifact,
  pinnedNotice,
  onJumpLatest,
  exportDir,
  onExportDirChange,
  onSaveArtifacts,
  savedPaths,
  rootDir,
  onRootDirChange,
}: {
  step: StepRow | null;
  runId: string;
  autoFollow: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
  acceptance: AcceptanceRow[];
  gates: GateRow[];
  detail: RunDetail | null;
  reviewMode: boolean;
  busy: string | null;
  arbNote: string;
  onArbNote: (v: string) => void;
  onAct: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  pathTarget: string;
  onPathTarget: (v: string) => void;
  artifacts: ArtifactRow[];
  activeArtifactId: string | null;
  onSelectArtifact: (id: string | null) => void;
  pinnedNotice: string | null;
  onJumpLatest: () => void;
  exportDir: string;
  onExportDirChange: (v: string) => void;
  onSaveArtifacts: (ids: string[]) => void;
  savedPaths: string[];
  rootDir: string;
  onRootDirChange: (v: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [showInput, setShowInput] = useState(false);
  const [content, setContent] = useState<ArtifactContent | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [dirDraft, setDirDraft] = useState(exportDir);
  const [rootDraft, setRootDraft] = useState(rootDir);
  const [outputFields, setOutputFields] = useState<OutputField[]>([]);
  const reviewBodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setDirDraft(exportDir); }, [exportDir]);
  useEffect(() => { setRootDraft(rootDir); }, [rootDir]);
  const pendingGates = detail?.gates.filter((g) => g.decidedAt === null) ?? [];
  const reviewGate = pendingGates.find((g) => g.reason === "review_item") ?? null;
  const reviewErrorGate = pendingGates.find((g) => g.reason === "review_error") ?? null;
  // reviewMode 由 App 按 run 粘连，两项间短暂无待决门时仍保持同一审阅面板。
  // 审阅模式下只展示当前项（本轮最新产物），不看历史产物条。
  const reviewArtifact = artifacts[artifacts.length - 1] ?? null;
  const viewedArtifactId = reviewMode ? (reviewArtifact?.id ?? null) : activeArtifactId;

  // 切换 run / SOP 时必须清空上一帧产物内容，否则空时间线还会残留上次运行的报表。
  useEffect(() => { setContent(null); }, [runId]);
  useEffect(() => {
    if (!viewedArtifactId) { setContent(null); return; }
    let alive = true;
    // 切换审阅项时保留上一项内容直到新内容到达，避免空白闪烁与滚动条跳动。
    void artifactRead(viewedArtifactId, !isTauri()).then((c) => { if (alive) setContent(c); }).catch(() => {});
    return () => { alive = false; };
  }, [viewedArtifactId, runId]);
  useEffect(() => {
    if (reviewBodyRef.current) reviewBodyRef.current.scrollTop = 0;
  }, [viewedArtifactId]);
  // 工具声明的 output_fields 决定结论区展示哪些字段；切 run / 切步骤时先清空，避免串帧。
  const toolRef = step?.toolRef ?? null;
  useEffect(() => {
    setOutputFields([]);
    if (!toolRef) return;
    let alive = true;
    void toolGet(toolRef).then((d) => {
      if (alive) setOutputFields(declaredOutputFields(d.scope));
    }).catch(() => { /* 非 Tauri 环境或工具已删除，回退通用摘要 */ });
    return () => { alive = false; };
  }, [toolRef, runId]);
  const output = step?.outputJson ?? null;
  const input = step?.inputJson ?? null;
  const conclusions = conclusionRows(output, outputFields);
  const hasConclusion = conclusions.length > 0;
  const rows = hasConclusion ? conclusions : summaryRows(output);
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

  // 逐项审阅模式：大图直接铺满 + 底部常驻操作条；通用运维控件与历史产物条全部隐藏。
  if (reviewMode) {
    const prog = reviewProgress(reviewGate?.prompt ?? "");
    const activeGate = reviewGate ?? reviewErrorGate;
    return (
      <aside className="step-result-panel review-mode" data-testid="step-result-panel" data-run-id={runId}>
        <header className="srp-head srp-review-head">
          <strong>{L("逐项审阅")}</strong>
          <div className="row">
            {prog && <span className="ver">{prog.label}</span>}
            <button className="srp-close" data-srp-close onClick={onClose} title={L("关闭")}>×</button>
          </div>
        </header>
        <div className="srp-review-body" ref={reviewBodyRef} data-testid="review-body">
          {reviewErrorGate ? (
            <div className="srp-review-error" data-testid="review-error-body" role="alert">
              <AlertTriangle size={28} aria-hidden="true" />
              <h3>{L("审阅无法继续")}</h3>
              <p className="srp-review-error-tip">{L("请检查上游节点生成的文件与交接配置，修正后重新运行本 SOP。")}</p>
              <pre className="srp-review-error-detail">{reviewErrorGate.prompt}</pre>
            </div>
          ) : content ? <ArtifactView content={content} large /> : <p className="srp-empty">{reviewGate?.prompt ?? ""}</p>}
        </div>
        <footer className="srp-review-bar" data-testid="review-bar">
          <div className="srp-review-info">
            <strong title={prog?.title || reviewArtifact?.title || ""}>{prog?.title || reviewArtifact?.title || ""}</strong>
            {prog && <span className="ver">{prog.label}</span>}
          </div>
          <div className="row actions">
            <button disabled={!!busy || !activeGate} data-gate-action="reject"
              onClick={() => activeGate && onAct(L("终止审阅"), () => gateDecideApi(activeGate.id, "reject"))}>
              {L("终止审阅")}
            </button>
            <button disabled={!!busy || !activeGate} data-gate-action="approve"
              onClick={() => activeGate && onAct(L("继续下一项"), () => gateDecideApi(activeGate.id, "approve"))}>
              {L("继续下一项")}
            </button>
          </div>
        </footer>
      </aside>
    );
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
              acceptance: L("验收确认"), review_item: L("审阅项"),
              error: L("运行出错"), review_error: L("审阅出错"),
            };
            return (
              <div className="stack gantt-action-box gate-top" data-testid="gate-approve-box">
                <h3>{L("待你处理")} · {pending.length} {L("个人工门")}</h3>
                <p className="sub-row">{pending.some((g) => g.reason === "review_item")
                  ? L("看完当前项后点继续下一项；点终止则优雅收尾。")
                  : pending.some((g) => g.reason === "error" || g.reason === "review_error")
                    ? L("本步执行出错：请先按提示修正问题，再决定重试或结束；重试仍会重新执行该步。")
                    : L("危险操作（退款 / 补发 / 补偿）必须在这里由人确认；批准或驳回后，流程才会继续。")}</p>
                {pending.map((g) => {
                  const isErrorGate = g.reason === "error" || g.reason === "review_error";
                  return (
                  <div className={`gate-card${isErrorGate ? " error" : ""}`} key={g.id} data-gate-id={g.id}>
                    <div className="row">
                      {isErrorGate && <AlertTriangle size={15} aria-hidden="true" />}
                      <strong>{reasonZh[g.reason] ?? g.reason}</strong>
                      <span className="ver">{L("步骤")} {g.stepId}</span>
                    </div>
                    <p className="sub-row">{g.prompt}</p>
                    <div className="row actions">
                      <button disabled={!!busy} data-gate-action="approve"
                        onClick={() => onAct(isErrorGate ? L("重试") : L("批准"), () => gateDecideApi(g.id, "approve", arbNote || undefined))}>
                        {g.reason === "review_item" ? L("继续下一项") : isErrorGate ? L("重试") : L("批准通过")}
                      </button>
                      <button disabled={!!busy} data-gate-action="reject"
                        onClick={() => onAct(L("驳回"), () => gateDecideApi(g.id, "reject", arbNote || undefined))}>{g.reason === "review_item" ? L("终止审阅") : L("驳回")}</button>
                    </div>
                  </div>
                  );
                })}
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
          {/* 正常运行的 run 不展示通用运维控件；仅 wait_human 出现且默认折叠，避免被误认成别的任务待办 */}
          {detail.run.status === "wait_human" && (
            <details className="stack gantt-action-box control-box" data-testid="control-box">
              <summary>{L("人工干预（保留上下文）")}</summary>
              <p className="sub-row">{L("接管把当前步交给人工；改路径只改本次 run 的剩余节点。暂停 / 恢复只放行「暂停门」，不绕过真实人工门——真实人工门请在上方批准。")}</p>
              <label className="stack">{L("改路径目标节点 id（当前步骤见上方步骤列表）")}
                <input value={pathTarget} onChange={(e) => onPathTarget(e.target.value)} placeholder={L("如 n3")} />
              </label>
              <div className="row actions">
                {(() => {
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
            </details>
          )}
        </div>
      )}

      <div className="srp-body">
        {detail?.run.note?.includes(ERROR_NOTE_MARK) && (
          <p className="err srp-run-error" data-testid="srp-run-error">{detail.run.note}</p>
        )}
        {pinnedNotice && (
          <div className="srp-pinned" data-testid="srp-pinned">
            <span>{pinnedNotice}</span>
            <button disabled={!!busy} onClick={onJumpLatest}>{L("跳到最新")}</button>
          </div>
        )}
        {content && <ArtifactView content={content} />}
        {!content && (!step ? (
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
              <span>{hasConclusion ? L("结论") : L("步骤要点")}</span>
              {output && <button data-srp-copy onClick={copy}>{copied ? L("已复制") : L("复制原文")}</button>}
            </div>
            {rows.length > 0 ? (
              <dl className={`srp-summary${hasConclusion ? " srp-conclusion" : ""}`} data-srp-json>
                {rows.map(([k, v], i) => (
                  <div key={`${k}-${i}`}><dt>{k}</dt><dd>{v}</dd></div>
                ))}
              </dl>
            ) : (
              <p className="srp-empty">{L("该步骤暂无输出")}</p>
            )}
          </section>
          {output && (
            <section className="srp-raw">
              <details>
                <summary>{hasConclusion
                  ? L("查看原始数据（表格 / 树形 / 原文）")
                  : isJsonObject(output)
                    ? L("原始输出（完整 JSON，可切表格/树形）")
                    : L("原始输出（展开仅预览前 4000 字）")} · {size(output.length)}</summary>
                {isJsonObject(output)
                  ? <JsonView text={output} defaultMode="tree" />
                  : <pre>{output.slice(0, PREVIEW_LIMIT)}</pre>}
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
        ))}
      </div>

      {/* 产物条常驻底部：缩略标签多选 + 保存到目录 + 路径明确展示 */}
      <div className="srp-artifact-bar" data-testid="srp-artifact-bar">
        <div className="row srp-artifact-head">
          <span>{L("产物")} ({artifacts.length})</span>
          {activeArtifactId && <button onClick={() => onSelectArtifact(null)}>{L("步骤要点")}</button>}
          <button disabled={!!busy || selectedIds.length === 0}
            onClick={() => onSaveArtifacts(selectedIds)}>{L("保存到目录")}{selectedIds.length ? ` (${selectedIds.length})` : ""}</button>
        </div>
        {artifacts.length > 0 ? (
          <div className="srp-artifact-chips">
            {artifacts.map((a) => (
              <div key={a.id} className={`art-chip${activeArtifactId === a.id ? " on" : ""}`}>
                <input type="checkbox" title={L("选择保存")}
                  checked={selectedIds.includes(a.id)}
                  onChange={(e) => setSelectedIds(e.target.checked
                    ? [...selectedIds, a.id]
                    : selectedIds.filter((x) => x !== a.id))} />
                <button type="button" className="art-chip-name" title={`${a.title} · ${a.mime}`}
                  onClick={() => onSelectArtifact(a.id)}>{a.title}</button>
                <span className="ver">{Math.max(1, Math.round(a.sizeBytes / 1024))}KB</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="srp-artifact-empty">{L("暂无产物（工具输出带 artifacts 时显示）")}</p>
        )}
        <details className="srp-paths">
          <summary>{L("产物与保存路径")}</summary>
          <div className="stack">
            <label className="stack">{L("产物根目录")}
              <input value={rootDraft} placeholder={L("填写产物根目录")}
                onChange={(e) => setRootDraft(e.target.value)}
                onBlur={() => { if (rootDraft.trim() && rootDraft !== rootDir) onRootDirChange(rootDraft.trim()); }} />
            </label>
            <label className="stack">{L("保存到目录")}
              <input value={dirDraft} placeholder={L("填写保存目录")}
                onChange={(e) => setDirDraft(e.target.value)}
                onBlur={() => { if (dirDraft.trim() && dirDraft !== exportDir) onExportDirChange(dirDraft.trim()); }} />
            </label>
            {savedPaths.length > 0 && (
              <div className="stack">
                <span>{L("最近保存位置")}</span>
                <ul className="srp-saved-list">{savedPaths.map((p) => <li key={p} title={p}>{p}</li>)}</ul>
              </div>
            )}
          </div>
        </details>
      </div>
    </aside>
  );
}
