import { formatTime, L } from "../lib/i18n";
import type { StepRow } from "../lib/ipc";
import { stepBrief } from "./StepResultPanel";

// 看板「时间线」视图（2026-12-22）：当前 SOP 的不同节点按时间顺序纵向排列。
// 保持竖轴 + 分组卡片形态，内容来自当前运行详情的 StepRow，不造数；
// 点击节点走既有 onSelectStep → 结果面板展示该节点输出与人工操作。

const KIND: Record<string, string> = {
  agent_step: "agent", mcp_tool: "tool", human_gate: "human", review_loop: "review",
  acceptance: "acceptance", condition: "condition", start: "start", end: "end",
};
const KIND_LABEL: Record<string, string> = {
  agent: "Agent", tool: "工具", human: "人工", review: "人工",
  acceptance: "验收", condition: "条件", start: "开始", end: "结束", other: "其它",
};
const KIND_COLOR: Record<string, string> = {
  agent: "#7c3aed", tool: "#2563eb", human: "#d97706", review: "#b45309",
  acceptance: "#059669", condition: "#0891b2", start: "#64748b", end: "#64748b", other: "#8e8e93",
};
const NODE_TYPE_LABEL: Record<string, string> = {
  start: "开始", agent_step: "Agent 步骤", mcp_tool: "工具调用",
  human_gate: "人工门", condition: "条件分支", acceptance: "验收门",
  review_loop: "审阅循环", end: "结束",
};

function duration(a: number | null, b: number | null): string {
  if (!a) return "—";
  const sec = Math.max(0, (b ?? Math.floor(Date.now() / 1000)) - a);
  return sec < 60 ? `${sec}s` : `${(sec / 60).toFixed(1)}min`;
}

export default function RunTimeline({
  steps,
  sopName,
  selectedStepId,
  onSelectStep,
}: {
  steps: StepRow[];
  sopName: string;
  selectedStepId?: string | null;
  onSelectStep: (s: StepRow) => void;
}) {
  // 按 seq（SOP 拓扑执行序）排：skipped / 未开始节点 startedAt 为空，
  // 若按时间排会把它们全部顶到最前面，看起来像顺序乱了。
  const list = [...steps].sort((a, b) => a.seq - b.seq);
  return (
    <section className="card run-timeline" data-testid="run-timeline">
      <div className="row">
        <h2>{L("时间线")}</h2>
        <span className="ver">{sopName} · {list.length} {L("个节点")}</span>
      </div>
      <p className="sub-row">{L("当前 SOP 节点按时间顺序")}</p>
      {list.length === 0 ? (
        <p className="empty">{L("该 SOP 暂无节点执行记录")}</p>
      ) : (
        <ol className="tl-list">
          {list.map((s) => {
            const kind = KIND[s.nodeType] ?? "other";
            const color = KIND_COLOR[kind];
            return (
              <li key={s.id} className="tl-item" data-step-id={s.id}>
                <span className="tl-dot" style={{ background: color }} aria-hidden="true" />
                <button
                  type="button"
                  className={`tl-card${selectedStepId === s.id ? " sel" : ""}`}
                  onClick={() => onSelectStep(s)}
                >
                  <span className="tl-card-top">
                    <span className="tl-kind" style={{ color }}>{L(KIND_LABEL[kind])}</span>
                    <span className="tl-id">#{s.seq}</span>
                    <span className="tl-status">{s.status === "skipped" ? L("已跳过") : s.status}</span>
                  </span>
                  <strong className="tl-card-title">{L(NODE_TYPE_LABEL[s.nodeType] ?? s.nodeType)}</strong>
                  <span className="tl-card-meta">
                    {s.nodeId ? `${s.nodeId} · ` : ""}{formatTime(s.startedAt, true)} · {L("耗时")} {duration(s.startedAt, s.finishedAt)}
                    {s.owner ? ` · ${s.owner}` : ""}
                    {s.toolRef ? ` · ${s.toolRef}` : ""}
                  </span>
                  <span className="tl-card-note">{stepBrief(s)}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
