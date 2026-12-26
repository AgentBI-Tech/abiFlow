import { formatTime, L } from "../lib/i18n";
import { useState } from "react";

import type { RunDetail, StepRow } from "../lib/ipc";

// 时间轴 / 甘特图（参考 ShopPilot 原型前三项之一，2026-11-26）：
// 什么时候跑、耗多久、哪几段并行。数据全部来自 RunDetail 真实字段，缺失显示「—」，不造数。
// 两种视图：顺序（按 seq 等分、色带首尾衔接，Mock 秒级完成也清晰）/ 时间（真实时间语义）。

const KIND: Record<string, string> = {
  agent_step: "agent", mcp_tool: "tool", human_gate: "human", review_loop: "review",
  acceptance: "acceptance", condition: "condition", start: "other", end: "other",
};
const KIND_LABEL: Record<string, string> = {
  agent: "Agent", tool: "工具", human: "人工", review: "人工",
  acceptance: "验收", condition: "条件", other: "其它",
};
const kindLabel = (k: string) => L(KIND_LABEL[k] ?? k);
// 与 SOP 画布、时间线保持一致的节点名称（展示类型名而非 n1/mcp_tool 原始 id）。
const NODE_TYPE_LABEL: Record<string, string> = {
  start: "开始", agent_step: "Agent 步骤", mcp_tool: "工具调用",
  human_gate: "人工门", condition: "条件分支", acceptance: "验收门",
  review_loop: "审阅循环", end: "结束",
};
const nodeLabel = (s: StepRow) => L(NODE_TYPE_LABEL[s.nodeType] ?? s.nodeType);

function dur(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  return sec < 60 ? `${sec.toFixed(1)}s` : `${(sec / 60).toFixed(1)}min`;
}
function clock(ts: number | null): string {
  if (!ts) return "—";
  return formatTime(ts);
}
function prettyJson(raw: string | null): string {
  if (!raw) return "—";
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}
function truncate(s: string, n = 2000): string {
  return s.length > n ? s.slice(0, n) + "\n" + L("…（已截断）") : s;
}

type View = "seq" | "time";

export default function RunGantt({
  detail,
  onSelectStep,
}: {
  detail: RunDetail;
  onSelectStep?: (step: StepRow) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>("seq");
  const steps = [...detail.steps].sort((a, b) => a.seq - b.seq);
  const run = detail.run;
  const start = run.startedAt ?? Math.min(Infinity, ...steps.map((s) => s.startedAt ?? Infinity));
  const end = run.finishedAt ?? Math.floor(Date.now() / 1000);
  const base = Number.isFinite(start) ? start : end;
  const total = Math.max(1, end - base);
  const nowSec = Math.floor(Date.now() / 1000);
  const n = steps.length || 1;

  // 顺序视图：按 seq 等分轨道，色带首尾衔接；运行中步骤画满整段，pending 画浅色空槽。
  const seqPos = (s: StepRow) => {
    const left = (s.seq / n) * 100;
    const width = 100 / n;
    return { left, width };
  };
  // 时间视图：把「相邻步骤间 >2s 的无活动段」压缩成固定窄宽，活动段仍按真实耗时比例。
  // 这样既保留时间语义（耗时/并行可读），又不会因一段长时间等待留下大片空白。
  const GAP_THRESHOLD = 2;   // 秒：超过此值视为空白段
  const GAP_PCT = 4;         // 每个空白段压缩后占压缩轴 4%
  const MIN_BAR_PCT = 1.5;   // 色带最小可见宽度
  type Seg = { start: number; end: number; width: number; offset: number; gap: boolean };
  const intervals = steps.filter((s) => s.startedAt).map((s) => ({
    start: s.startedAt!, end: Math.max(s.startedAt!, s.finishedAt ?? nowSec),
  })).sort((a, b) => a.start - b.start);

  const segments: Seg[] = [];
  if (intervals.length) {
    segments.push({ ...intervals[0], width: 0, offset: 0, gap: false });
    for (let i = 1; i < intervals.length; i++) {
      const iv = intervals[i];
      const prevEnd = Math.max(segments[segments.length - 1].end, intervals[i - 1].end);
      if (iv.start - prevEnd > GAP_THRESHOLD) {
        segments.push({ start: prevEnd, end: iv.start, width: GAP_PCT, offset: 0, gap: true });
      }
      segments.push({ ...iv, width: 0, offset: 0, gap: false });
    }
  }
  const gapCount = segments.filter((s) => s.gap).length;
  const activeSecs = segments.filter((s) => !s.gap)
    .reduce((n, s) => n + Math.max(0.001, s.end - s.start), 0);
  const activePctTotal = Math.max(1, 100 - gapCount * GAP_PCT);
  for (const seg of segments) {
    if (!seg.gap) seg.width = (Math.max(0.001, seg.end - seg.start) / activeSecs) * activePctTotal;
  }
  let cursor = 0;
  for (const seg of segments) { seg.offset = cursor; cursor += seg.width; }

  const timeToPct = (ts: number): number => {
    if (!segments.length) return 0;
    if (ts <= segments[0].start) return 0;
    for (const seg of segments) {
      if (ts >= seg.end) continue;
      if (ts <= seg.start) return seg.offset;
      return seg.offset + ((ts - seg.start) / Math.max(0.001, seg.end - seg.start)) * seg.width;
    }
    return cursor;
  };
  const timePos = (s: StepRow) => {
    if (!s.startedAt) return { left: Math.max(0, 100 - MIN_BAR_PCT), width: MIN_BAR_PCT };
    const left = timeToPct(s.startedAt);
    const right = timeToPct(Math.max(s.startedAt, s.finishedAt ?? nowSec));
    return { left, width: Math.max(MIN_BAR_PCT, right - left) };
  };
  // 刻度：活动段标起始时间，空白段标「…N s 无活动」，按压缩轴位置绝对定位。
  const timeTicks = segments.map((seg) => ({
    left: seg.gap ? seg.offset + seg.width / 2 : seg.offset,
    label: seg.gap ? `…${Math.max(1, Math.round(seg.end - seg.start))}s` : clock(seg.start),
    gap: seg.gap,
  }));
  const pos = view === "seq" ? seqPos : timePos;

  // 只有「已开始、未结束」的运行中步骤才脉冲；pending（startedAt 为空）一律不闪。
  const isLive = (s: StepRow) => Boolean(s.startedAt && !s.finishedAt && run.status !== "wait_human" && !["done", "failed", "cancelled"].includes(run.status));

  const longest = steps.reduce<StepRow | null>((best, s) => {
    if (!s.startedAt) return best;
    const d = (s.finishedAt ?? nowSec) - s.startedAt;
    return !best || d > ((best.finishedAt ?? nowSec) - (best.startedAt ?? nowSec)) ? s : best;
  }, null);
  let parallel = 0;
  for (let i = 1; i < steps.length; i++) {
    const a = steps[i - 1], b = steps[i];
    if (a.startedAt && b.startedAt && a.finishedAt && b.startedAt < a.finishedAt) parallel++;
  }
  const humanWait = steps
    .filter((s) => s.nodeType === "human_gate" && s.startedAt)
    .reduce((n2, s) => n2 + ((s.finishedAt ?? nowSec) - s.startedAt!), 0);

  const selStep = steps.find((s) => s.id === selected) ?? null;

  return (
    <section className="card gantt" data-testid="run-gantt">
      <div className="row">
        <h3>{L("执行流程时间线")}</h3>
        <span className="ver">{L("共")} {steps.length} {L("步 ·")} {clock(base)} – {clock(end)}</span>
      </div>
      <div className="gantt-toolbar">
        <div className="gantt-view-switch">
          <button className={view === "seq" ? "tab on" : "tab"} onClick={() => setView("seq")} data-view="seq">{L("顺序")}</button>
          <button className={view === "time" ? "tab on" : "tab"} onClick={() => setView("time")} data-view="time">{L("时间")}</button>
        </div>
        <span className="sub-row">
          {view === "seq"
            ? L("按步骤顺序等分、色带首尾衔接；耗时见色带标签，点击看输入 / 输出。")
            : L("横轴为真实时间、色带长度＝耗时；并排表示并行。秒级完成时色带会很短。")}
        </span>
      </div>

      <div className="gantt-scroll">
        <div className="gantt-inner">
          <div className="gantt-head">
            <div>{L("步骤 / 执行主体")}</div>
            <div className={`gantt-ticks ${view === "time" ? "abs" : ""}`}>
              {view === "seq"
                ? steps.map((s) => <span key={s.id}>{s.seq}</span>)
                : timeTicks.map((t, i) => (
                    <span key={i} className={t.gap ? "gap" : ""} style={view === "time" ? { left: `${Math.min(97, t.left)}%` } : undefined}>
                      {t.label}
                    </span>
                  ))}
            </div>
          </div>
          {steps.length === 0 && <p className="empty">{L("本次 run 尚无步骤。")}</p>}
          {steps.map((s) => {
            const kind = KIND[s.nodeType] ?? "other";
            const p = pos(s);
            const d = s.startedAt ? (s.finishedAt ?? nowSec) - s.startedAt : 0;
            const live = isLive(s);
            const skipped = s.status === "skipped";
            const pending = !s.startedAt && !skipped;
            const durLabel = skipped ? L("已跳过") : pending ? L("待执行") : dur(d);
            return (
              <div key={s.id} className="gantt-row" data-step-id={s.id}>
                <div className="gantt-label">
                  <span className="gantt-seq">{s.seq}</span>
                  <span className={`gantt-badge ${kind}`}>{kindLabel(kind)}</span>
                  <span className="gantt-name">{nodeLabel(s)}</span>
                  <span className="gantt-dur">{durLabel}</span>
                </div>
                <div className="gantt-track">
                  <button type="button"
                    className={`gantt-bar ${kind} ${live ? "live" : ""} ${pending || skipped ? "pending" : ""} ${selected === s.id ? "sel" : ""}`}
                    style={{ left: `${p.left}%`, width: `${p.width}%` }}
                    data-bar-id={s.id}
                    title={`${skipped ? L("已跳过") : clock(s.startedAt)} · ${durLabel} · ${s.status === "skipped" ? L("已跳过") : s.status}`}
                    onClick={() => { setSelected(s.id); if (onSelectStep) onSelectStep(s); }} />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="gantt-summary">
        <span>{L("最长：")}{longest && (longest.finishedAt ?? nowSec) - (longest.startedAt ?? nowSec) > 0
          ? `${nodeLabel(longest)} · ${dur((longest.finishedAt ?? nowSec) - (longest.startedAt ?? nowSec))}`
          : longest ? L("均 <1s（秒级时间戳）") : "—"}</span>
        <span>{L("并行区间：")}{parallel} {L("处")}</span>
        <span>{L("人工等待占比：")}{total > 0 ? `${((humanWait / total) * 100).toFixed(0)}%` : "—"}</span>
      </div>
      <p className="sub-row">{L("摘要只陈述观测，不据此自动改流程或催方向。")}</p>

      {selStep && (
        <div className="gantt-detail" data-selected-step={selStep.id}>
          <div className="row">
            <strong>{L("步骤")} {selStep.seq} · {nodeLabel(selStep)}{selStep.nodeId ? ` (${selStep.nodeId})` : ""}</strong>
            <button className="close" onClick={() => setSelected(null)}>{L("关闭")}</button>
          </div>
          <dl className="detail-dl">
            <div><dt>{L("状态")}</dt><dd>{selStep.status}</dd></div>
            <div><dt>{L("主体")}</dt><dd>{selStep.owner}</dd></div>
            <div><dt>{L("工具")}</dt><dd>{selStep.toolRef ?? "—"}</dd></div>
            <div><dt>{L("起止")}</dt><dd>{clock(selStep.startedAt)} – {clock(selStep.finishedAt)}</dd></div>
          </dl>
          <h4>{L("输入")}</h4><pre>{truncate(prettyJson(selStep.inputJson))}</pre>
          <h4>{L("输出")}</h4><pre>{truncate(prettyJson(selStep.outputJson))}</pre>
        </div>
      )}
    </section>
  );
}
