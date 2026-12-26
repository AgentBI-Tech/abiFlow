import { formatTime, L } from "../lib/i18n";
// 完整 SOP 编辑器（ReactFlow）：把 AST（definition）渲染成可编辑画布，
// 支持增删节点、连线、按类型改 config、编辑条件分支，保存回 AST 走 sop_upsert（含后端校验）。
// AST 节点可选带 position（2026-11-28：保存节点排列）。有则用之，无则 BFS 蛇形自动算
// （兼容老 SOP）。坐标随 sopUpsert 落库；后端 definition 原样存 JSON、executor 忽略未知字段，不影响运行。
// 节点带显式 style 宽高——实测 WebKitGTK 下缺尺寸会让 fitView 把节点缩到不可见（11-20 白屏）。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  addEdge,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  type Connection,
  type Node,
  type Edge,
  type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Pencil, Save, Trash2, Play, Bot, Wrench, UserCheck, ShieldCheck, GitBranch, Square, ListChecks } from "lucide-react";

import { sopGet, sopUpsert, toolList, type SopRow, type SopVersionInfo, type ToolRow } from "../lib/ipc";
import ComboSelect, { type ComboOption } from "./ComboSelect";

type AstNode = { id: string; type: string; config?: Record<string, unknown>; position?: { x: number; y: number } };
type AstEdge = { from: string; to: string; when?: string };
type AstDef = { version?: number; nodes: AstNode[]; edges: AstEdge[] };

const TYPE_LABEL: Record<string, string> = {
  start: "开始", agent_step: "Agent 步骤", mcp_tool: "工具调用",
  human_gate: "人工门", condition: "条件分支", acceptance: "验收门", review_loop: "审阅循环", end: "结束",
};
// 节点工具箱分组（左侧栏）：按用途归类，便于理解各节点角色。
const NODE_GROUPS: { label: string; color: string; types: { type: string; icon: typeof Play }[] }[] = [
  { label: "流程", color: "#0284c7", types: [{ type: "start", icon: Play }, { type: "end", icon: Square }] },
  { label: "执行", color: "#7c3aed", types: [{ type: "agent_step", icon: Bot }, { type: "mcp_tool", icon: Wrench }] },
  { label: "人工", color: "#d97706", types: [{ type: "human_gate", icon: UserCheck }, { type: "acceptance", icon: ShieldCheck }, { type: "review_loop", icon: ListChecks }] },
  { label: "逻辑", color: "#0d9488", types: [{ type: "condition", icon: GitBranch }] },
];
const typeLabel = (t: string) => L(TYPE_LABEL[t] ?? t);
const RISK_LABEL: Record<string, string> = { low: "低风险", medium: "中风险", high: "高风险" };
const OWNER_LABEL: Record<string, string> = { human: "全人工", agent: "全 Agent", hybrid: "人机协同" };
const RISK_OPTIONS: ComboOption[] = Object.entries(RISK_LABEL).map(([value, label]) => ({ value, label }));
const OWNER_OPTIONS: ComboOption[] = Object.entries(OWNER_LABEL).map(([value, label]) => ({ value, label }));
const NODE_OWNER_OPTIONS: ComboOption[] = [{ value: "agent", label: "agent", translate: false }, { value: "human", label: "human", translate: false }];
const TYPE_COLOR: Record<string, string> = {
  start: "#0284c7", agent_step: "#7c3aed", mcp_tool: "#2563eb",
  human_gate: "#d97706", condition: "#0d9488", acceptance: "#059669", review_loop: "#b45309", end: "#475569",
};
const NODE_W = 176;
const NODE_H = 58;
const GAP_X = 48;
const GAP_Y = 36;
const PAD = 20;
const COLS = 3;

function nodeDetail(n: AstNode): string {
  const c = n.config ?? {};
  switch (n.type) {
    case "mcp_tool": return typeof c.tool === "string" ? c.tool : L("未指定工具");
    case "agent_step": return typeof c.goal === "string" ? c.goal : L("未设目标");
    case "human_gate": return typeof c.reason === "string" ? c.reason : L("请人工确认");
    case "condition": return typeof c.expr === "string" ? c.expr : L("未设条件");
    case "acceptance": return `${Array.isArray(c.criteria) ? c.criteria.length : 0} ${L("条判定")}`;
    case "review_loop": return L("逐项审阅");
    default: return "";
  }
}
function clip(s: string, n: number) { return s.length > n ? s.slice(0, n - 1) + "…" : s; }

/** AST → ReactFlow nodes/edges。节点带 position 则用之，否则 BFS 定序 + 蛇形网格；节点显式尺寸。 */
function astToFlow(def: AstDef): { nodes: Node[]; edges: Edge[] } {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const out = new Map<string, AstEdge[]>();
  for (const e of def.edges) {
    const a = out.get(e.from) ?? [];
    a.push(e); out.set(e.from, a);
  }
  const depth = new Map<string, number>();
  const start = def.nodes.find((n) => n.type === "start");
  if (start) {
    const q = [start.id]; depth.set(start.id, 0);
    while (q.length) {
      const cur = q.shift()!;
      for (const e of out.get(cur) ?? []) {
        if (byId.has(e.to) && !depth.has(e.to)) {
          depth.set(e.to, depth.get(cur)! + 1); q.push(e.to);
        }
      }
    }
  }
  const maxD = Math.max(0, ...depth.values());
  for (const n of def.nodes) if (!depth.has(n.id)) depth.set(n.id, maxD + 1);
  const order = [...def.nodes].sort((a, b) => depth.get(a.id)! - depth.get(b.id)!);
  const pos = new Map<string, { x: number; y: number }>();
  order.forEach((n, i) => {
    const row = Math.floor(i / COLS);
    const col = i % COLS;
    const cc = row % 2 === 0 ? col : (COLS - 1 - col);
    pos.set(n.id, { x: PAD + cc * (NODE_W + GAP_X), y: PAD + row * (NODE_H + GAP_Y) });
  });
  const nodes: Node[] = def.nodes.map((n) => ({
    id: n.id,
    // 已保存的排列优先；老 SOP 没有 position 时才回退到 BFS 算出的坐标。
    position: n.position ?? pos.get(n.id) ?? { x: PAD, y: PAD },
    data: {
      label: typeLabel(n.type),
      detail: clip(nodeDetail(n), 18),
      color: TYPE_COLOR[n.type] ?? "#475569",
      nodeType: n.type,
    },
    style: { width: NODE_W, minHeight: NODE_H },
  }));
  const edges: Edge[] = def.edges
    .filter((e) => pos.has(e.from) && pos.has(e.to))
    .map((e, i) => ({
      id: `e-${e.from}-${e.to}-${i}`,
      source: e.from,
      target: e.to,
      label: e.when ? clip(e.when, 14) : undefined,
      data: { when: e.when ?? "" },
    }));
  return { nodes, edges };
}

/** ReactFlow nodes/edges → AST。config 从节点 data.cfg 取（编辑面板写入）。 */
function flowToAst(nodes: Node[], edges: Edge[], version: number): AstDef {
  return {
    version,
    nodes: nodes.map((n) => {
      const cfg = (((n.data as Record<string, unknown>).cfg as Record<string, unknown>) ?? {});
      // args 在编辑面板是文本，运行时必须是 JSON 对象（工具按 key 取参）；这里回转。
      let fixed = { ...cfg };
      if (typeof fixed.args === "string") {
        try { fixed.args = JSON.parse(fixed.args as string); }
        catch { fixed.args = {}; }
      }
      return {
        id: n.id,
        type: String((n.data as Record<string, unknown>).nodeType ?? "agent_step"),
        config: fixed,
        // 保存节点排列；老 SOP 没拖动过也会带上 BFS 初始坐标，无害。
        position: { x: n.position.x, y: n.position.y },
      };
    }),
    edges: edges.map((e) => {
      const when = (e.data as Record<string, unknown> | undefined)?.when;
      const base: AstEdge = { from: e.source, to: e.target };
      if (typeof when === "string" && when.trim()) base.when = when.trim();
      return base;
    }),
  };
}

// 自定义节点：色条 + 类型名 + 明细，显式尺寸，稳定渲染。
const SCNode = ({ data, selected }: { data: Record<string, unknown>; selected?: boolean }) => {
  const color = String(data.color ?? "#475569");
  return (
    <div
      data-sop-node={String(data.nodeType)}
      className={`sop-node-card${selected ? " selected" : ""}`}
      style={{ width: "100%", minHeight: NODE_H, boxSizing: "border-box", borderColor: selected ? "#0ea5e9" : color }}
    >
      <div className="sop-node-head" style={{ background: color }}>
        {String(data.label ?? "")}
      </div>
      <div className="sop-node-detail">{String(data.detail ?? "") || "—"}</div>
      <Handle type="target" position={Position.Top} className="sop-handle" />
      <Handle type="source" position={Position.Bottom} className="sop-handle" />
    </div>
  );
};
const nodeTypes: NodeTypes = { sop: SCNode };

export default function SopEditor({ sop, lang, onSaved }: { sop: SopRow; lang: "zh" | "en"; onSaved?: () => void }) {
  const [name, setName] = useState(sop.name);
  const [desc, setDesc] = useState(sop.description ?? "");
  const [risk, setRisk] = useState(sop.risk);
  const [owner, setOwner] = useState(sop.ownerPolicy);
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const [selNode, setSelNode] = useState<string | null>(null);
  const [selEdge, setSelEdge] = useState<string | null>(null);
  const [versions, setVersions] = useState<SopVersionInfo[]>([]);
  // 有未保存改动（拖动节点 / 改配置 / 改名 / 增删）。保存或切 SOP 后清除。
  const [dirty, setDirty] = useState(false);
  // 已注册工具清单：供 mcp_tool 节点下拉选择与参数表单使用。
  const [tools, setTools] = useState<ToolRow[]>([]);
  useEffect(() => { void toolList("agent", "build").then(setTools).catch(() => setTools([])); }, []);

  const initial = useMemo(() => {
    let def: AstDef;
    try { def = JSON.parse(sop.definition) as AstDef; } catch { def = { version: 1, nodes: [], edges: [] }; }
    if (!Array.isArray(def.nodes)) def.nodes = [];
    if (!Array.isArray(def.edges)) def.edges = [];
    return def;
  }, [sop.definition]);

  // 每个节点的 config 存在 node.data.cfg，供属性面板编辑。
  const initialGraph = useMemo(() => {
    const { nodes: ns, edges: es } = astToFlow(initial);
    return {
      nodes: ns.map((n) => {
        const orig = initial.nodes.find((x) => x.id === n.id);
        return { ...n, type: "sop", data: { ...(n.data as object), cfg: orig?.config ?? {} } };
      }),
      edges: es,
    };
  }, [initial]);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(initialGraph.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initialGraph.edges);
  // 拖动结束标 dirty（其余编辑在各 handler 显式标）。ReactFlow 的 onNodesChange 签名随版本变化，
  // 不包装它，改用专用回调 onNodeDragStop，避免版本耦合。

  // 语言切换：节点 label/detail 是渲染期翻译后存进 state 的，切换时按当前 cfg 重算，
  // 不动位置、cfg、选中态与 dirty（保留未保存编辑）。
  useEffect(() => {
    setNodes((nds) => nds.map((n) => {
      const d = n.data as Record<string, unknown>;
      const t = String(d.nodeType ?? "agent_step");
      const ast: AstNode = { id: n.id, type: t, config: (d.cfg ?? {}) as Record<string, unknown> };
      return { ...n, data: { ...d, label: typeLabel(t), detail: clip(nodeDetail(ast), 18) } };
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang]);

  // 切换 SOP 时重载
  useEffect(() => {
    const { nodes: ns, edges: es } = astToFlow(initial);
    setNodes(ns.map((n) => {
      const orig = initial.nodes.find((x) => x.id === n.id);
      return { ...n, type: "sop", data: { ...(n.data as object), cfg: orig?.config ?? {} } };
    }));
    setEdges(es);
    setSelNode(null); setSelEdge(null);
    setName(sop.name); setDesc(sop.description ?? ""); setRisk(sop.risk); setOwner(sop.ownerPolicy); setErr(""); setDirty(false);
    // 版本历史（sop_get）：只读展示，可瞻仰"那次是哪版流程跑的"。
    void sopGet(sop.id).then((d) => setVersions(d.versions)).catch(() => setVersions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sop.id, sop.definition]);

  const onConnect = useCallback(
    (c: Connection) => { setDirty(true); setEdges((eds) => addEdge({ ...c, id: `e-${c.source}-${c.target}-${Date.now()}` }, eds)); },
    [setEdges]
  );

  function addNode(type: string) {
    setDirty(true);
    const id = `n${Date.now().toString(36).slice(-5)}`;
    // acceptance 必须有非空 criteria 才能通过 validate。预填一条指向当前选中节点
    // （或最后一个节点）真实 id 的规则，避免照抄 steps.n1 这种不存在的 id（会规则失败/偷跑 LLM）。
    let acceptanceCriteria: string[] = [];
    if (type === "acceptance") {
      const anchor = selNode && nodes.some((n) => n.id === selNode)
        ? selNode
        : nodes[nodes.length - 1]?.id;
      acceptanceCriteria = anchor ? [`steps.${anchor}.status == done`] : ["true"];
    }
    const cfg: Record<string, unknown> =
      type === "mcp_tool" ? { tool: "" } :
      type === "agent_step" ? { goal: "", owner: "agent" } :
      type === "human_gate" ? { reason: "", prompt: "" } :
      type === "condition" ? { expr: "true" } :
      type === "acceptance" ? { criteria: acceptanceCriteria } :
      type === "review_loop" ? { dir: "", patterns: "", prompt: "", max_items: 500 } : {};
    setNodes((ns) => [
      ...ns,
      {
        id, type: "sop",
        position: { x: PAD + (ns.length % COLS) * (NODE_W + GAP_X), y: PAD + Math.floor(ns.length / COLS) * (NODE_H + GAP_Y) },
        data: { label: typeLabel(type), detail: L("（未配置）"), color: TYPE_COLOR[type] ?? "#475569", nodeType: type, cfg },
        style: { width: NODE_W, minHeight: NODE_H },
      },
    ]);
    setSelNode(id); setSelEdge(null);
  }

  function removeSelected() {
    if (!selNode && !selEdge) return;
    setDirty(true);
    if (selNode) {
      setNodes((ns) => ns.filter((n) => n.id !== selNode));
      setEdges((es) => es.filter((e) => e.source !== selNode && e.target !== selNode));
      setSelNode(null);
    } else if (selEdge) {
      setEdges((es) => es.filter((e) => e.id !== selEdge));
      setSelEdge(null);
    }
  }

  const selNodeObj = nodes.find((n) => n.id === selNode);
  const selEdgeObj = edges.find((e) => e.id === selEdge);

  function patchCfg(patch: Record<string, unknown>) {
    if (!selNodeObj) return;
    setDirty(true);
    setNodes((ns) => ns.map((n) =>
      n.id === selNodeObj.id
        ? { ...n, data: { ...(n.data as object), cfg: { ...((n.data as Record<string, unknown>).cfg as object ?? {}), ...patch } } }
        : n
    ));
  }
  function refreshDetail(n: Node) {
    const cfg = ((n.data as Record<string, unknown>).cfg as Record<string, unknown>) ?? {};
    const fake: AstNode = { id: n.id, type: String((n.data as Record<string, unknown>).nodeType), config: cfg };
    const detail = clip(nodeDetail(fake), 18);
    setNodes((ns) => ns.map((x) => x.id === n.id ? { ...x, data: { ...(x.data as object), detail } } : x));
  }

  async function save() {
    setSaving(true); setErr("");
    try {
      const def = flowToAst(nodes, edges, initial.version ?? 1);
      await sopUpsert({
        id: sop.id,
        name: name.trim() || sop.name,
        description: desc.trim(),
        triggerJson: sop.triggerJson,
        risk,
        ownerPolicy: owner,
        definition: def as unknown as Record<string, unknown>,
        expectVersion: sop.version,
      });
      setDirty(false);
      onSaved?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack card" data-testid="sop-editor">
      <div className="sop-editor-toolbar">
        <span className="edit-mode-badge" data-testid="editor-mode"><Pencil size={14} /> {L("编辑中")}</span>
        {dirty && <span className="dirty-badge" data-testid="dirty-badge">{L("有未保存改动")}</span>}
        <span className="toolbar-spacer" />
        <button onClick={save} disabled={saving} className={dirty ? "save-dirty" : ""}><Save size={15} /> {saving ? L("保存中…") : L("保存 SOP")}</button>
      </div>
      <div className="sop-editor-fields">
        <label className="stack">{L("名称")}<input value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></label>
        <label className="stack">{L("说明")}<input value={desc} onChange={(e) => { setDesc(e.target.value); setDirty(true); }} placeholder={L("这个 SOP 能做什么")} /></label>
        <label className="stack">{L("风险")}
          <ComboSelect options={RISK_OPTIONS} value={risk} testId="sop-editor-risk"
            onChange={(v) => { setRisk(v); setDirty(true); }} triggerClassName="combo-trigger form" menuWidth={160} />
        </label>
        <label className="stack">{L("归属策略")}
          <ComboSelect options={OWNER_OPTIONS} value={owner} testId="sop-editor-owner"
            onChange={(v) => { setOwner(v); setDirty(true); }} triggerClassName="combo-trigger form" menuWidth={180} />
        </label>
      </div>
      {err && <p className="err" data-testid="editor-error">{err}</p>}
      <div className="sop-editor-body">
        <aside className="sop-node-toolbox" data-testid="node-toolbox">
          <h3>{L("节点工具箱")}</h3>
          <p className="sub-row">{L("点击添加节点，拖端点连线。")}</p>
          {NODE_GROUPS.map((g) => (
            <div className="node-group" key={g.label}>
              <div className="node-group-label" style={{ color: g.color }}>{L(g.label)}</div>
              <div className="node-group-items">
                {g.types.map((t) => {
                  const Icon = t.icon;
                  return <button key={t.type} onClick={() => addNode(t.type)} style={{ borderColor: g.color, color: g.color }}><Icon size={14} strokeWidth={2} />{typeLabel(t.type)}</button>;
                })}
              </div>
            </div>
          ))}
          <div className="node-group toolbox-delete">
            <button className="danger" onClick={removeSelected} disabled={(!selNode && !selEdge) || saving}><Trash2 size={15} /> {L("删除选中")}</button>
          </div>
        </aside>
        <div className="sop-editor-canvas">
          <ReactFlow
            proOptions={{ hideAttribution: true }}
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={() => setDirty(true)}
            onConnect={onConnect}
            onNodeClick={(_, n) => { setSelNode(n.id); setSelEdge(null); }}
            onEdgeClick={(_, e) => { setSelEdge(e.id); setSelNode(null); }}
            onPaneClick={() => { setSelNode(null); setSelEdge(null); }}
            fitView
          >
            <Background />
            <Controls />
          </ReactFlow>
        </div>
        <div className="sop-editor-props" data-testid="prop-panel">
          {selNodeObj ? (
            <>
              <h3>{typeLabel(String((selNodeObj.data as Record<string, unknown>).nodeType)) ?? L("节点")} · {selNodeObj.id}</h3>
              <NodeConfigEditor
                node={selNodeObj}
                tools={tools}
                onPatch={(p) => { patchCfg(p); setTimeout(() => refreshDetail({ ...selNodeObj, data: { ...(selNodeObj.data as object), cfg: { ...((selNodeObj.data as Record<string, unknown>).cfg as object ?? {}), ...p } } }), 0); }}
              />
            </>
          ) : selEdgeObj ? (
            <>
              <h3>{L("连线 ·")} {selEdgeObj.source} → {selEdgeObj.target}</h3>
              <label className="stack">
                {L("条件（when，condition 分支用；留空=默认分支）")}
                <input
                  value={String((selEdgeObj.data as Record<string, unknown> | undefined)?.when ?? "")}
                  onChange={(e) => {
                    const v = e.target.value;
                    setDirty(true);
                    setEdges((es) => es.map((x) => x.id === selEdgeObj.id ? { ...x, data: { when: v }, label: v ? clip(v, 14) : undefined } : x));
                  }}
                />
              </label>
            </>
          ) : (
            <p className="empty">{L("点选节点或连线以编辑。拖节点端点可连线，选中后点「删除选中」移除。")}</p>
          )}
        </div>
      </div>
      <details data-testid="sop-versions">
        <summary>{L("版本历史（")}{versions.length} {L("次运行快照）")}</summary>
        {versions.length === 0 ? (
          <p className="empty">{L("尚无运行快照（此 SOP 还没有 run 记录）。")}</p>
        ) : (
          <table className="info">
            <thead><tr><th>{L("版本")}</th><th>{L("最近运行")}</th><th>{L("节点数")}</th></tr></thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.version}>
                  <td>v{v.version}</td>
                  <td>{v.ranAt ? formatTime(v.ranAt, true) : "—"}</td>
                  <td>{Array.isArray(v.definition?.nodes) ? (v.definition.nodes as unknown[]).length : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>
    </div>
  );
}

/** 读取节点 args（可能是 raw JSON 文本或已解析对象）。 */
function readArgs(cfg: Record<string, unknown>): Record<string, unknown> {
  if (typeof cfg.args === "string") {
    try {
      const v = JSON.parse(cfg.args);
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }
  return cfg.args && typeof cfg.args === "object" && !Array.isArray(cfg.args)
    ? cfg.args as Record<string, unknown> : {};
}

/** 按节点类型渲染 config 编辑控件。 */
function NodeConfigEditor({ node, tools, onPatch }: { node: Node; tools: ToolRow[]; onPatch: (p: Record<string, unknown>) => void }) {
  const cfg = ((node.data as Record<string, unknown>).cfg as Record<string, unknown>) ?? {};
  const type = String((node.data as Record<string, unknown>).nodeType);
  // 路径清单文本域保留未提交的换行/空行：若直接由 paths 数组重建 value，
  // 按下 Enter 产生的尾部空行会被 filter(Boolean) 抹掉，导致无法换行输入第二条。
  const pathsDraftRef = useRef<{ nodeId: string; raw: string } | null>(null);
  const str = (key: string, label: string, placeholder = "") => (
    <label className="stack">{label}
      <input value={String(cfg[key] ?? "")} placeholder={placeholder}
        onChange={(e) => onPatch({ [key]: e.target.value })} />
    </label>
  );
  switch (type) {
    case "mcp_tool": {
      const toolId = String(cfg.tool ?? "");
      const selected = tools.find((t) => t.id === toolId);
      const options: ComboOption[] = [
        { value: "", label: L("请选择工具"), translate: false },
        ...tools.map((t) => ({
          value: t.id,
          label: `${t.title || t.id} · ${t.id}${t.risk === "high" ? ` [${L("高风险")}]` : ""}`,
          translate: false as const,
        })),
      ];
      const args = readArgs(cfg);
      const patchArgs = (p: Record<string, unknown>) => onPatch({ args: { ...args, ...p } });
      const handoff = cfg.review_handoff && typeof cfg.review_handoff === "object" && !Array.isArray(cfg.review_handoff)
        ? cfg.review_handoff as Record<string, unknown> : {};
      const patchHandoff = (p: Record<string, unknown>) => onPatch({ review_handoff: { ...handoff, ...p } });
      const handoffMode = String(handoff.mode ?? "auto");
      const handoffOptions: ComboOption[] = [
        { value: "auto", label: L("自动（从 stdout 识别 review_items）"), translate: false },
        { value: "paths", label: L("指定文件清单（不依赖 stdout）"), translate: false },
      ];
      return <div className="stack">
        <label className="stack">{L("选择工具")}
          <ComboSelect options={options} value={toolId} searchable testId="node-tool-picker"
            searchPlaceholder={L("按名称或 id 搜索工具…")} menuWidth={340}
            onChange={(v) => onPatch({ tool: v, args: {} })} triggerClassName="combo-trigger form" />
        </label>
        {toolId && !selected && <p className="sub-row">{L("该工具 id 未在当前已注册清单中，可能是旧 SOP 或外部工具，可展开下方手动编辑。")}</p>}
        <details data-testid="node-tool-raw-id">
          <summary>{L("手动输入工具 id")}</summary>
          {str("tool", L("工具 id"), "demo:check_anomalies")}
        </details>

        {selected?.id === "builtin:shell-exec" ? (
          <div className="stack" data-testid="node-shell-exec-args">
            <p className="sub-row">{L("默认 argv 直接执行（跨平台一致，不经 shell）；需要管道/重定向时勾 shell。全局黑名单拦破坏性命令，默认不授权且每次执行前人工确认，禁止固化为导出模板。")}</p>
            <label className="stack">{L("命令（command）")}
              <input value={String(args.command ?? "")} placeholder="python3"
                onChange={(e) => patchArgs({ command: e.target.value })} /></label>
            <label className="stack">{L("参数（空格分隔，argv 数组）")}
              <input value={Array.isArray(args.args) ? args.args.join(" ") : String(args.args ?? "")}
                placeholder="tools/foo.py --add 2000"
                onChange={(e) => patchArgs({ args: e.target.value.split(/\s+/).filter(Boolean) })} /></label>
            <label className="tool-check"><input type="checkbox" checked={args.shell === true}
              onChange={(e) => patchArgs({ shell: e.target.checked })} />
              <span>{L("shell 模式（Unix sh -c / Windows cmd /C）")}</span></label>
            <label className="stack">{L("工作目录 cwd（可选，留空=应用数据目录）")}
              <input value={String(args.cwd ?? "")} placeholder={L("留空使用应用数据目录")}
                onChange={(e) => patchArgs({ cwd: e.target.value })} /></label>
            <div className="row">
              <label className="stack">{L("超时（秒，0=不限）")}
                <input type="number" min={0} max={86400} value={Number(args.timeout_s ?? 60)}
                  onChange={(e) => patchArgs({ timeout_s: Number(e.target.value) })} /></label>
              <label className="stack">{L("输出上限（字节）")}
                <input type="number" min={1024} max={1048576} value={Number(args.max_output_bytes ?? 65536)}
                  onChange={(e) => patchArgs({ max_output_bytes: Number(e.target.value) })} /></label>
            </div>
            <label className="tool-check"><input type="checkbox" checked={args.confirm !== false}
              onChange={(e) => patchArgs({ confirm: e.target.checked })} />
              <span>{L("执行前人工确认（默认开启）")}</span></label>
            <label className="stack">{L("追加禁用词（逗号分隔，可选）")}
              <input value={Array.isArray(args.blocked) ? args.blocked.join(",") : String(args.blocked ?? "")}
                placeholder="--drop,rmdir"
                onChange={(e) => patchArgs({ blocked: e.target.value.split(/[,，\s]+/).filter(Boolean) })} /></label>
            <details>
              <summary>{L("平台专属命令 / 高级 shell 选项")}</summary>
              <div className="stack">
                {(["linux", "macos", "windows"] as const).map((os) => {
                  const cmds = args.commands && typeof args.commands === "object" ? args.commands as Record<string, unknown> : {};
                  return <label className="stack" key={os}>{os}
                    <input value={String(cmds[os] ?? "")} placeholder={L("留空则用 command")}
                      onChange={(e) => patchArgs({ commands: { ...cmds, [os]: e.target.value } })} /></label>;
                })}
                <label className="stack">shell_bin
                  <input value={String(args.shell_bin ?? "")} placeholder="bash / powershell"
                    onChange={(e) => patchArgs({ shell_bin: e.target.value })} /></label>
              </div>
            </details>
          </div>
        ) : (selected?.argHints?.length ?? 0) > 0 ? (
          <div className="stack" data-testid="node-tool-args-form">
            <p className="sub-row">{L("按工具定义自动生成参数；密钥可用 {{cred:ref_id}} 引用。")}</p>
            {selected!.argHints!.map((k) => (
              <label className="stack" key={k}>{k}
                <input value={String(args[k] ?? "")} placeholder={L("填写参数值")}
                  onChange={(e) => patchArgs({ [k]: e.target.value })} /></label>
            ))}
          </div>
        ) : null}

        <details data-testid="node-review-handoff">
          <summary>{L("对接 review_loop（输出 → 审阅项）")}</summary>
          <div className="stack">
            <label className="stack">{L("交接方式")}
              <ComboSelect options={handoffOptions} value={handoffMode} testId="node-handoff-mode"
                onChange={(v) => patchHandoff({ mode: v })} triggerClassName="combo-trigger form" menuWidth={280} /></label>
            {handoffMode === "paths" ? (
              <>
                <label className="stack">{L("审阅文件清单（每行一个路径）")}
                  <textarea rows={5} data-testid="node-handoff-paths"
                    placeholder={"/path/to/report/01.md"}
                    value={(() => {
                      const fromCfg = Array.isArray(handoff.paths) ? handoff.paths.map(String).join("\n") : "";
                      const draft = pathsDraftRef.current;
                      if (draft && draft.nodeId === node.id
                        && draft.raw.split("\n").map((s) => s.trim()).filter(Boolean).join("\n") === fromCfg) {
                        return draft.raw;
                      }
                      return fromCfg;
                    })()}
                    onChange={(e) => {
                      const raw = e.target.value;
                      pathsDraftRef.current = { nodeId: String(node.id), raw };
                      patchHandoff({ paths: raw.split("\n").map((s) => s.trim()).filter(Boolean) });
                    }} /></label>
                <p className="sub-row">{L("相对路径按本节点 cwd 解析；文件缺失会在页面列出具体路径。review_loop 的「上游输出节点」填本节点 id。")}</p>
              </>
            ) : (
              <p className="sub-row">{L("保持现有行为：脚本 stdout 打印含 review_items 的 JSON，由本节点自动提升为审阅项。")}</p>
            )}
          </div>
        </details>

        <details data-testid="node-tool-args-raw">
          <summary>{L("高级：参数 JSON（args）")}</summary>
          <label className="stack">{L("参数 JSON（args）")}
            <textarea rows={4} value={typeof cfg.args === "string" ? cfg.args : JSON.stringify(cfg.args ?? {}, null, 2)}
              onChange={(e) => onPatch({ args: e.target.value })} /></label>
        </details>
      </div>;
    }
    case "agent_step":
      return <div className="stack">{str("goal", L("任务目标"))}
        <label className="stack">owner
          <ComboSelect options={NODE_OWNER_OPTIONS} value={String(cfg.owner ?? "agent")} testId="node-owner"
            onChange={(v) => onPatch({ owner: v })} triggerClassName="combo-trigger form" menuWidth={140} /></label></div>;
    case "human_gate":
      return <div className="stack">{str("reason", L("原因标识"))}{str("prompt", L("给人工看的提示"))}</div>;
    case "review_loop":
      return <div className="stack">
        {str("dir", L("本机目录（最简单：填目录即可逐项审阅）"), "/home/jc/Pictures")}
        {str("patterns", L("扩展名过滤（可选，逗号分隔，留空=已知类型）"), "png,jpg,md")}
        {str("prompt", L("给人工看的提示"))}
        <label className="stack">{L("最多审阅项数（1..10000）")}
          <input type="number" min={1} max={10000} value={Number(cfg.max_items ?? 500)}
            onChange={(e) => onPatch({ max_items: Number(e.target.value) })} /></label>
        <p className="sub-row">{L("一项一文件、按文件名排序；也可留空 dir，改由上游输出的 review_items 提供（source / items_path）；可用 when=terminated 出边做优雅收尾。")}</p>
        <label className="tool-check"><input type="checkbox" checked={cfg.newer_than_run === true}
          onChange={(e) => onPatch({ newer_than_run: e.target.checked })} />
          <span>{L("只审阅本次运行后新产生的文件（按修改时间过滤，避免看到上次残留）")}</span></label>
        {str("source", L("上游输出节点（仅不用 dir 时）"), "input")}
        {str("items_path", L("审阅项数组字段（仅不用 dir 时）"), "review_items")}
      </div>;
    case "condition":
      return <div className="stack">{str("expr", L("条件表达式（steps.真实节点id.字段 运算符 值，如 steps.n51abc.status == done）"), "true")}
        <p className="sub-row">{L("condition 需至少一条带 when 的出边（在线连线上填 when）。节点 id 在画布选中节点时右上角可见，不要用 n1 这种占位。")}</p></div>;
    case "acceptance":
      return <div className="stack">
        <label className="stack">{L("判定标准（每行一条；用 steps.真实节点id.字段，不要用 n1 占位）")}
          <textarea rows={5} value={Array.isArray(cfg.criteria) ? cfg.criteria.join("\n") : String(cfg.criteria ?? "")}
            onChange={(e) => onPatch({ criteria: e.target.value.split("\n").map((s) => s.trim()).filter(Boolean) })} /></label>
        <p className="sub-row">{L("新增时已预填前驱节点真实 id；规则求不出会判失败并留痕，不会自动调用 LLM。需要 LLM 评审时，把该条写成对象并设 mode 为 llm。")}</p>
      </div>;
    default:
      return <p className="sub-row">{L("该类型无需额外配置。")}</p>;
  }
}
