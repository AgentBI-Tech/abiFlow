import { L } from "../lib/i18n";
import { useEffect, useState } from "react";
import ViewSelect from "./ViewSelect";
import {
  errMessage,
  toolGrantList,
  toolGrantSet,
  toolList,
  type ToolGrantRow,
  type ToolRow,
} from "../lib/ipc";

const MODES = ["plan", "build", "review"];
const PLANES = ["public", "content", "cost", "ops", "finance"];
const VIEW_LABEL: Record<string, string> = { plan: "计划", build: "执行", review: "复核", all: "全部" };
const PLANE_LABEL: Record<string, string> = { public: "公开权限", content: "内容权限", cost: "进价权限", ops: "运营权限", finance: "财务权限" };
const ROLE_HINT: Record<string, string> = {
  admin: "可修改各阶段授权",
  content: "仅查看",
  ops: "仅查看",
  agent: "仅查看",
};
const viewLabel = (v: string) => L(VIEW_LABEL[v] ?? v);
const planeLabel = (p: string) => L(PLANE_LABEL[p] ?? p);
const roleHint = (r: string) => L(ROLE_HINT[r] ?? "仅查看");

export default function ToolsPanel({ onError, role: roleProp, canManage }: { onError: (s: string) => void; role?: string; canManage?: boolean }) {
  // 角色由登录用户决定（未登录回退 agent）；不再允许在此手动切换，避免与权限体系脱节。
  const role = roleProp ?? "agent";
  // 能否改授权由后端 can_manage_grants 判定，前端只据此禁用，不作为安全边界。
  const manage = !!canManage;
  const [view, setView] = useState("build");
  const [tools, setTools] = useState<ToolRow[]>([]);
  const [grants, setGrants] = useState<ToolGrantRow[]>([]);
  // 阶段开关单独记 busy：只禁用被点的那一个，且切换后只改本地那一条，避免整表重拉闪烁。
  const [busyKey, setBusyKey] = useState("");
  // 面选择器 busy（与阶段开关分开，避免互相禁用）。
  const [busyPlanes, setBusyPlanes] = useState("");

  const load = async () => {
    try {
      // tool_list 返回全部工具并带 visible 标记；「全部」视图在前端放行全部，其余只显示当前阶段可见的。
      const backendMode = view === "all" ? "build" : view;
      const [t, g] = await Promise.all([toolList(role, backendMode), toolGrantList()]);
      setTools(t); setGrants(g); onError("");
    } catch (e) { onError(errMessage(e)); }
  };

  useEffect(() => { void load(); /* eslint-disable-next-line */ }, [role, view]);

  const grantFor = (toolId: string, m: string) =>
    grants.find((g) => g.toolId === toolId && g.mode === m);

  // 阶段开关即真相：只更新本地那一条 grant，不整表重拉，避免闪烁和误触其它开关。
  const toggleGrant = async (tool: ToolRow, m: string) => {
    const key = `${tool.id}:${m}`;
    if (busyKey) return;
    const g = grantFor(tool.id, m);
    const next = !(g?.allowed ?? false);
    const planes = g?.planes ?? ["public", "content"];
    setBusyKey(key);
    try {
      await toolGrantSet(tool.id, m, next, planes);
      setGrants((prev) => {
        const idx = prev.findIndex((x) => x.toolId === tool.id && x.mode === m);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = { ...copy[idx], allowed: next, planes };
          return copy;
        }
        return [...prev, { toolId: tool.id, mode: m, allowed: next, planes }];
      });
      onError("");
    } catch (e) {
      onError(errMessage(e));
    } finally {
      setBusyKey("");
    }
  };

  // 工具级面选择器：三阶段共用一组面。改一个面就把新 planes 写回所有阶段（保持各自 allowed 不变）。
  const togglePlane = async (tool: ToolRow, plane: string) => {
    if (busyPlanes) return;
    const current = grantFor(tool.id, "build")?.planes ?? ["public", "content"];
    const next = current.includes(plane)
      ? current.filter((p) => p !== plane)
      : [...current, plane];
    if (!next.length) { onError(L("至少保留一项数据权限")); return; }
    setBusyPlanes(tool.id);
    try {
      for (const m of MODES) {
        const allowed = grantFor(tool.id, m)?.allowed ?? false;
        await toolGrantSet(tool.id, m, allowed, next);
      }
      setGrants((prev) => {
        const out = prev.map((g) => g.toolId === tool.id ? { ...g, planes: next } : g);
        // 若该工具原本三阶段都没有 grant 行，补上（allowed 默认 false），否则面选择不显示。
        for (const m of MODES) {
          if (!out.some((g) => g.toolId === tool.id && g.mode === m)) {
            out.push({ toolId: tool.id, mode: m, allowed: false, planes: next });
          }
        }
        return out;
      });
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusyPlanes(""); }
  };

  const visibleTools = view === "all" ? tools : tools.filter((t) => t.visible);

  return (
    <section className="card">
        <h2>{L("工具注册表")}</h2>
        <div className="row tool-toolbar">
          <span className="pill">{L("角色：")}{role} · {roleHint(role)}</span>
          <ViewSelect value={view} onChange={setView} disabledValues={manage ? [] : ["all"]} testId="tool-view" />
        </div>
        <p className="sub-row">{L("模式说明")}</p>
        {!manage && <p className="sub-row">{L("仅管理员可改授权")}</p>}
        <ul className="list">
          {visibleTools.map((t) => (
            <li key={t.id} data-testid="tool-item" className="tool-item">
              <div className="row tool-head">
                <strong>{t.title}</strong>
                <span className="pill">{t.risk}</span>
                <span className="ver">{planeLabel(t.plane)}</span>
                {t.readOnly
                  ? <span className="pill on">{L("只读")}</span>
                  : <span className="pill off">{L("写入类")}</span>}
                {t.requiresApproval && <span>{L("需批准")}</span>}
                {t.irreversible && <span className="pill off">{L("不可逆·永人工")}</span>}
              </div>
              <div className="row tool-foot">
                <span className="ver tool-id">{t.id}</span>
                <span className="row stage-switches">
                  {MODES.map((m) => {
                    const on = grantFor(t.id, m)?.allowed ?? false;
                    return (
                      <button
                        key={m}
                        className={`stage-toggle ${on ? "on" : "off"}`}
                        disabled={busyKey === `${t.id}:${m}` || !manage}
                        data-testid="stage-grant"
                        onClick={() => void toggleGrant(t, m)}
                      >
                        {viewLabel(m)}:{on ? L("开") : L("关")}
                      </button>
                    );
                  })}
                </span>
              </div>
              <div className="row plane-picker" data-testid="plane-picker">
                <span className="ver">{L("数据权限")}:</span>
                {PLANES.map((p) => {
                  const on = (grantFor(t.id, "build")?.planes ?? ["public", "content"]).includes(p);
                  return (
                    <button key={p}
                      className={`plane-chip ${on ? "on" : "off"}`}
                      disabled={busyPlanes === t.id || !manage}
                      data-testid="plane-chip"
                      onClick={() => void togglePlane(t, p)}>
                      {planeLabel(p)}
                    </button>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
        <p className="sub-row">{L("数据权限：")}{PLANES.map(planeLabel).join(" / ")} · {L("数据权限说明尾")}</p>
    </section>
  );
}
