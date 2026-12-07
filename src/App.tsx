import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  LayoutDashboard, Workflow, Wrench, Puzzle, BookOpen, Sparkles, Settings2, LogIn, UserRound, LockKeyhole, ChevronDown, ChartNoAxesCombined,
} from "lucide-react";
import ToolsPanel from "./components/ToolsPanel";
import ExperiencePanel from "./components/ExperiencePanel";
import CustomToolsPanel from "./components/CustomToolsPanel";
import LlmPanel from "./components/LlmPanel";
import ConfigPanel from "./components/ConfigPanel";
import UserPanel from "./components/UserPanel";
import { applyTheme, currentTheme, themeFromBackend } from "./lib/theme";
import { applyLang, currentLang, formatTime, L, langFromBackend, t as trFn, type Dict } from "./lib/i18n";
import zhDict from "./i18n/zh.json";
import enDict from "./i18n/en.json";
import SopCanvas from "./components/SopCanvas";
import SopLaneCanvas from "./components/SopLaneCanvas";
import SopEditor from "./components/SopEditor";
import BoardPanel from "./components/BoardPanel";
import RunGantt from "./components/RunGantt";
import StepResultPanel from "./components/StepResultPanel";
import abiLogo from "./assets/abilogo.svg";
import {
  configGet,
  dashboardGet,
  errMessage,
  gateDecide,
  runGet,
  runList,
  runArbitrate,
  runControl,
  runRetry,
  runStart,
  runAsAgent,
  scheduleSet,
  sopSetEnabled,
  sopDelete,
  sopUpsert,
  type DashboardData,
  type RunDetail,
  type RunRow,
  type CurrentUser,
} from "./lib/ipc";

const STATUS_ZH: Record<string, string> = {
  pending: "待运行", running: "运行中", wait_human: "待人工", rejected: "已打回",
  review: "待仲裁", done: "完成", failed: "失败", cancelled: "已取消",
};
// 侧栏导航项：icon 用 lucide，key 与 tab state 一致。label 渲染时按当前语言查字典。
const NAV_ITEMS = [
  { key: "board", label: "运营看板", i18n: "nav.board", icon: LayoutDashboard },
  { key: "stats", label: "历史分析", i18n: "nav.stats", icon: ChartNoAxesCombined },
  { key: "canvas", label: "自定义 SOP", i18n: "nav.canvas", icon: Workflow },
  { key: "tools", label: "工具与权限", i18n: "nav.tools", icon: Wrench },
  { key: "custom", label: "自定义工具", i18n: "nav.custom", icon: Puzzle },
  { key: "experience", label: "经验沉淀", i18n: "nav.experience", icon: BookOpen },
  { key: "llm", label: "AI / 建 SOP", i18n: "nav.llm", icon: Sparkles },
  { key: "config", label: "配置 / MCP", i18n: "nav.config", icon: Settings2 },
  { key: "user", label: "用户与权限", i18n: "nav.user", icon: UserRound },
] as const;

// 本地日期 yyyy-mm-dd，用于运营看板的日期范围过滤（字符串比较即按时间先后）。
function dayStr(sec: number): string {
  const d = new Date(sec * 1000);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}
function clockStr(sec: number | null): string {
  if (!sec) return "—";
  return formatTime(sec);
}
function runInRange(r: RunRow, from: string, to: string): boolean {
  if (r.startedAt == null) return false; // 未开始的 run 没有「开始日期」，不参与按日过滤
  const d = dayStr(r.startedAt);
  return (!from || d >= from) && (!to || d <= to);
}
// definition 存的是 AST（对象或 JSON 字符串），内容区只给用户看概览，不暴露技术细节。
function sopNodeCount(def: unknown): number {
  try {
    const o = typeof def === "string" ? JSON.parse(def) : def;
    return Array.isArray((o as { nodes?: unknown })?.nodes) ? (o as { nodes: unknown[] }).nodes.length : 0;
  } catch { return 0; }
}

export default function App() {
  const [lang, setLang] = useState(currentLang());
  // 字典随语言切换：未收录的键由 tr() 回退到中文原文（不显示 key）。
  const dict: Dict = lang === "en" ? (enDict as Dict) : (zhDict as Dict);
  const tr = (key: string, fallback: string) => trFn(dict, key, fallback);
  const statusLabel = (k: string) => tr(`status.${k}`, STATUS_ZH[k] ?? k);
  const [data, setData] = useState<DashboardData | null>(null);
  // 详情统一由内容区甘特图承载，不再用抽屉；事件按 runId 刷新当前展示的 run。
  const activeRunIdRef = useRef<string | null>(null);
  const [arbNote, setArbNote] = useState("");
  const [pathTarget, setPathTarget] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [tab, setTab] = useState<"board" | "stats" | "canvas" | "tools" | "custom" | "experience" | "llm" | "config" | "user">("board");
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [selCanvasSop, setSelCanvasSop] = useState("");
  const [canvasMode, setCanvasMode] = useState<"read" | "edit" | "lane">("edit");
  // 新建 / 删除 SOP 弹窗
  const [sopDialog, setSopDialog] = useState<"" | "create" | "delete">("");
  const [sopNameDraft, setSopNameDraft] = useState("");
  const [sopConfirmDraft, setSopConfirmDraft] = useState("");

  // 运营看板：左上视图、右上按日期范围统计 + SOP 下拉选择。
  const [boardView, setBoardView] = useState<"board" | "gantt" | "lane">("board");
  const [boardRuns, setBoardRuns] = useState<RunRow[]>([]);
  const [dateFrom, setDateFrom] = useState(() => dayStr(Date.now() / 1000));
  const [dateTo, setDateTo] = useState(() => dayStr(Date.now() / 1000));
  const [selectedSopId, setSelectedSopId] = useState("");
  const [sopPickerOpen, setSopPickerOpen] = useState(false);
  const [pickerPos, setPickerPos] = useState<{ top: number; left: number } | null>(null);
  const pickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const [contentFull, setContentFull] = useState(false);
  // 运行时结果面板：展开偏好存 localStorage（默认展开）；手动点选步骤后暂停自动跟随。
  const [resultPanelOpen, setResultPanelOpen] = useState(() => localStorage.getItem("abiflow.resultPanel") !== "0");
  const [selectedStepId, setSelectedStepId] = useState("");
  const [autoFollow, setAutoFollow] = useState(true);
  const [ganttDetail, setGanttDetail] = useState<RunDetail | null>(null);
  // 手动指定的 run（手动运行 / 点任务 / pill 下钻）；为空则展示日期范围内最新一条。
  const [targetRunId, setTargetRunId] = useState("");
  // 右上 pill 下钻："" 未展开 / all / done / failed；浮层坐标由点击的 pill 决定。
  const [pillFilter, setPillFilter] = useState<"" | "all" | "done" | "failed">("");
  const [pillPos, setPillPos] = useState<{ top: number; left: number } | null>(null);
  // 历史分析：子 tab 与查询条件。
  const [historySub, setHistorySub] = useState<"query" | "stats">("query");
  const [historyFrom, setHistoryFrom] = useState(() => dayStr(Date.now() / 1000 - 30 * 86400));
  const [historyTo, setHistoryTo] = useState(() => dayStr(Date.now() / 1000));
  const [historySop, setHistorySop] = useState("");
  const [historyStatus, setHistoryStatus] = useState("");

  const refresh = useCallback(async () => {
    try {
      // 运营看板要按日期范围统计，dashboardGet 的 runs 只含最近 30 条；单独拉一批供过滤。
      const [dash, runs] = await Promise.all([dashboardGet(), runList(undefined, undefined, 500)]);
      setData(dash);
      setBoardRuns(runs);
      setErr("");
    } catch (e) {
      setErr(errMessage(e));
    }
  }, []);

  // 新建 SOP：最小骨架 start → agent_step → acceptance → end，手动触发、可立即编辑。
  async function createSop() {
    const name = sopNameDraft.trim();
    if (!name) return;
    setBusy("create-sop"); setErr("");
    try {
      const id = `sop-${Date.now().toString(36).slice(-6)}`;
      const def = {
        version: 1,
        nodes: [
          { id: "n0", type: "start", config: {} },
          { id: "n1", type: "agent_step", config: { goal: L("汇总上游并给出建议"), owner: "agent" } },
          { id: "n2", type: "acceptance", config: { criteria: ["steps.n1.status == done"] } },
          { id: "n3", type: "end", config: {} },
        ],
        edges: [
          { from: "n0", to: "n1" }, { from: "n1", to: "n2" }, { from: "n2", to: "n3" },
        ],
      };
      await sopUpsert({ id, name, triggerJson: "{}", risk: "low", ownerPolicy: "hybrid", definition: def as unknown as Record<string, unknown> });
      await refresh();
      setSelCanvasSop(id);
      setCanvasMode("edit");
      setSopDialog(""); setSopNameDraft("");
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(""); }
  }

  // 删除 SOP：前端要求精确输入名称（后端再守 run 引用检查）。
  async function deleteSop() {
    const target = data?.sops.find((s) => s.id === selCanvasSop);
    if (!target || sopConfirmDraft !== target.name) return;
    setBusy("delete-sop"); setErr("");
    try {
      await sopDelete(target.id);
      await refresh();
      setSelCanvasSop("");
      setSopDialog(""); setSopConfirmDraft("");
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusy(""); }
  }

  useEffect(() => { void refresh(); }, [refresh]);

  // 后端 config 的 theme 是跨重启/机器权威：挂载后用它校正首屏的 localStorage 值。
  // 后端无值则保留首屏选择（首次启动时由 saveTheme 写入后端）。
  useEffect(() => {
    void configGet().then((cfg) => {
      const t = themeFromBackend(cfg);
      if (t && t !== currentTheme()) {
        applyTheme(t);
        localStorage.setItem("abiflow.theme", t);
      }
      // 语言同构校正：后端 lang 权威，缺值则保留首屏 localStorage 选择。
      const l = langFromBackend(cfg);
      if (l && l !== currentLang()) {
        applyLang(l);
        localStorage.setItem("abiflow.lang", l);
        setLang(l);
      }
    }).catch(() => { /* 非 Tauri 环境无 config，保留首屏主题/语言 */ });
  }, []);

  // 后端状态变更事件只当「该刷新了」的提示；真相仍以 dashboardGet / run_get 拉取为准。
  useEffect(() => {
    let alive = true;
    const events = ["run:status", "step:update", "gate:requested", "review:result", "tool:audit"];
    let cancels: Array<() => void> = [];
    Promise.all(events.map((name) =>
      listen(name, (e) => {
        if (!alive) return;
        void refresh();
        const rid = (e.payload as { runId?: string } | undefined)?.runId;
        if (rid && rid === activeRunIdRef.current) {
          void runGet(rid).then((d) => { if (alive) setGanttDetail(d); }).catch(() => {});
        }
      })
    )).then((fns) => {
      if (!alive) { fns.forEach((f) => f()); return; }
      cancels = fns;
    }).catch(() => { /* 非 Tauri 环境（如浏览器预览）无事件，忽略 */ });
    return () => { alive = false; cancels.forEach((f) => f()); };
  }, [refresh]);

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    setErr("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy("");
    }
  }

  // 不弹抽屉：直接切到运营看板的甘特图视图，并定位到指定 run。
  function focusRun(id: string) {
    setTab("board");
    setBoardView("gantt");
    setTargetRunId(id);
    setSopPickerOpen(false);
    setPillFilter("");
    setErr("");
    window.setTimeout(() => document.querySelector(".app-content")?.scrollTo({ top: 0, behavior: "smooth" }), 60);
  }

  function openRun(run: RunRow) {
    // 看板卡片是 run 级入口：打开 run 后恢复自动跟随，面板显示其最新 running 步。
    setAutoFollow(true);
    focusRun(run.id);
  }

  function toggleResultPanel() {
    setResultPanelOpen((v) => {
      localStorage.setItem("abiflow.resultPanel", v ? "0" : "1");
      return !v;
    });
  }

  // 手动点选步骤：选中它并暂停自动跟随；点面板的「跟随运行」可恢复。
  function selectStep(id: string) {
    setSelectedStepId(id);
    setAutoFollow(false);
  }

  // pill 下钻浮层：位置跟随被点的 pill，复用 SOP 下拉的浮层样式。
  function openPill(e: MouseEvent<HTMLButtonElement>, filter: "all" | "done" | "failed") {
    if (pillFilter === filter) { setPillFilter(""); return; }
    const r = e.currentTarget.getBoundingClientRect();
    setPillPos({ top: r.bottom + 8, left: Math.max(8, Math.min(r.left, window.innerWidth - 428)) });
    setPillFilter(filter);
  }

  // 启动 run 后直接切到甘特图：后台线程逐步推进，事件到达会自动刷新详情，色带逐条长出。
  async function runAndOpen(start: () => Promise<{ runId: string }>) {
    setBusy(L("启动"));
    setErr("");
    try {
      const { runId } = await start();
      focusRun(runId);
      await refresh();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy("");
    }
  }

  // ---- 运营看板派生数据：日期范围 → SOP 列表 / 计数 / 当前视图内容 ----
  const datedRuns = boardRuns.filter((r) => runInRange(r, dateFrom, dateTo));
  const datedSopIds = new Set(datedRuns.map((r) => r.sopId));
  const pickerSops = (data?.sops ?? []).filter((s) => datedSopIds.has(s.id));
  const activeSopId = selectedSopId && pickerSops.some((s) => s.id === selectedSopId)
    ? selectedSopId : (pickerSops[0]?.id ?? "");
  const activeSop = pickerSops.find((s) => s.id === activeSopId) ?? null;
  const scopedRuns = activeSopId ? datedRuns.filter((r) => r.sopId === activeSopId) : datedRuns;
  // 右上按「运行次数」计数，避开与下方条目列的 待办/进行中/已完成 重名。
  const countRuns = scopedRuns.length;
  const countDone = scopedRuns.filter((r) => r.status === "done").length;
  const countFailed = scopedRuns.filter((r) => r.status === "failed" || r.status === "cancelled").length;
  const pillRuns = scopedRuns.filter((r) =>
    pillFilter === "all" ? true :
    pillFilter === "done" ? r.status === "done" :
    pillFilter === "failed" ? (r.status === "failed" || r.status === "cancelled") : false);
  const historyRuns = boardRuns.filter((r) =>
    runInRange(r, historyFrom, historyTo) &&
    (!historySop || r.sopId === historySop) &&
    (!historyStatus || r.status === historyStatus));
  // 甘特/泳道视图：优先展示手动指定的 run，否则展示当前 SOP 在日期范围内最新的一条。
  const activeGanttId = targetRunId || (scopedRuns[0]?.id ?? "");
  const selectedStep = ganttDetail?.steps.find((s) => s.id === selectedStepId) ?? null;

  useEffect(() => {
    activeRunIdRef.current = activeGanttId;
    setSelectedStepId("");
    if (!activeGanttId) { setGanttDetail(null); return; }
    let alive = true;
    void runGet(activeGanttId).then((d) => { if (alive) setGanttDetail(d); }).catch(() => { if (alive) setGanttDetail(null); });
    return () => { alive = false; };
  }, [activeGanttId]);

  // step:update → runGet 更新 ganttDetail 后，跟随模式下自动选中最新 running 步。
  // 已完成的 run 没有 running 步，回退到最后一条有输出的步骤，避免面板空白。
  useEffect(() => {
    if (!autoFollow || !ganttDetail) return;
    const reversed = [...ganttDetail.steps].reverse();
    const latest = reversed.find((s) => s.status === "running")
      ?? reversed.find((s) => s.outputJson)
      ?? reversed[0];
    if (latest) setSelectedStepId(latest.id);
  }, [ganttDetail, autoFollow]);

  return (
    <div className={`app-root${contentFull ? " content-full" : ""}`} data-app="abiflow">
      {/* 顶部导航 bar：logo + 产品名 + 全局状态 */}
      <header className="app-topbar">
        <div className="app-brand">
          <span className="app-brand-mark" aria-hidden="true"><img src={abiLogo} alt="" /></span>
          <span className="app-brand-name">abiFlow</span>
          <span className="app-brand-sub">{tr("app.subtitle", "人机协同电商运营工作台")}</span>
        </div>
        <div className="app-topbar-right">
          <span className="app-topbar-tag">{tr("app.tagline", L("扫描·优化·运营"))}</span>
          <span className="app-topbar-tag">agentbi.tech</span>
        </div>
      </header>

      <div className="app-shell">
        {/* 左侧功能区（固定宽度），底部用户占位 */}
        <aside className="app-sidebar">
          <nav className="app-nav" aria-label={tr("app.func_area", "功能区")}>
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.key}
                  className={tab === item.key ? "app-nav-item on" : "app-nav-item"}
                  onClick={() => setTab(item.key)}
                >
                  <Icon size={16} strokeWidth={1.8} />
                  <span>{tr(item.i18n, item.label)}</span>
                </button>
              );
            })}
          </nav>
          <div className="app-user">
            <span className="app-user-avatar" aria-hidden="true">👤</span>
            <span className="app-user-label" data-user-label="1" title={currentUser ? `${currentUser.displayName}（@${currentUser.username}）· ${currentUser.role}` : tr("app.anonymous", "未登录")}>
              {currentUser ? `${currentUser.displayName} · ${currentUser.role}` : tr("app.anonymous", "未登录")}
            </span>
            <button className="app-user-login" onClick={() => setTab("user")} title={L("用户与权限")}>
              {currentUser ? <UserRound size={13} /> : <LogIn size={13} />}
              {currentUser ? tr("app.manage", "管理") : tr("app.login", "登录")}
            </button>
          </div>
        </aside>

        {/* 右侧浅色内容区（随窗口缩放） */}
        <main className="app-content">
          {err && <p className="err" data-testid="error">{err}</p>}

      {tab === "canvas" ? (
        !data ? <p>{L("加载中…")}</p> : (
          <>
            <section className="actions">
              <select value={selCanvasSop} onChange={(e) => setSelCanvasSop(e.target.value)}>
                <option value="">{L("选一条 SOP 查看画布")}</option>
                {data.sops.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} · v{s.version}</option>
                ))}
              </select>
              <button data-testid="canvas-mode-edit" className={`tab canvas-mode${canvasMode === "edit" ? " on" : ""}`} onClick={() => setCanvasMode("edit")}>{L("编辑")}</button>
              <button data-testid="canvas-mode-read" className={`tab canvas-mode${canvasMode === "read" ? " on" : ""}`} onClick={() => setCanvasMode("read")}>{L("只读")}</button>
              <button data-testid="canvas-mode-lane" className={`tab canvas-mode${canvasMode === "lane" ? " on" : ""}`} onClick={() => setCanvasMode("lane")}>{L("泳道")}</button>
              <button data-testid="sop-create" onClick={() => { setSopDialog("create"); setSopNameDraft(""); setErr(""); }}>{L("+ 新建 SOP")}</button>
              <button data-testid="sop-delete" disabled={!selCanvasSop} onClick={() => { setSopDialog("delete"); setSopConfirmDraft(""); setErr(""); }}>{L("删除 SOP")}</button>
            </section>
            {sopDialog === "create" && (
              <section className="sop-dialog" data-testid="create-dialog">
                <label className="row">{L("SOP 名称")}<input value={sopNameDraft} onChange={(e) => setSopNameDraft(e.target.value)} placeholder={L("例如：每日异常巡检")} /></label>
                <div className="row actions">
                  <button onClick={createSop} disabled={!sopNameDraft.trim() || !!busy}>{busy === "create-sop" ? L("创建中…") : L("创建")}</button>
                  <button onClick={() => setSopDialog("")}>{L("取消")}</button>
                </div>
              </section>
            )}
            {sopDialog === "delete" && (
              <section className="sop-dialog danger" data-testid="delete-dialog">
                <p>{L("删除不可恢复。请输入 SOP 名称")} <strong>{data?.sops.find((s) => s.id === selCanvasSop)?.name}</strong>{L("确认：")}</p>
                <label className="row">{L("确认名称")}<input value={sopConfirmDraft} onChange={(e) => setSopConfirmDraft(e.target.value)} /></label>
                <div className="row actions">
                  <button className="danger" onClick={deleteSop} disabled={sopConfirmDraft !== data?.sops.find((s) => s.id === selCanvasSop)?.name || !!busy}>{busy === "delete-sop" ? L("删除中…") : L("确认删除")}</button>
                  <button onClick={() => setSopDialog("")}>{L("取消")}</button>
                </div>
              </section>
            )}
            {selCanvasSop ? (
              (() => {
                const sop = data.sops.find((s) => s.id === selCanvasSop);
                if (!sop) return <p className="empty">{L("SOP 不存在。")}</p>;
                return canvasMode === "edit"
                  ? <SopEditor sop={sop} lang={lang} onSaved={refresh} />
                  : canvasMode === "lane"
                    ? <SopLaneCanvas sop={sop} steps={ganttDetail?.run.sopId === sop.id ? ganttDetail.steps : []}
                        onSelectStep={(s) => selectStep(s.id)} />
                    : <SopCanvas sop={sop} lang={lang} />;
              })()
            ) : (
              <p className="empty">{L("先选一条 SOP。")}</p>
            )}
          </>
        )
      ) : tab === "tools" ? (
        <ToolsPanel onError={setErr} role={currentUser?.role ?? "agent"} />
      ) : tab === "user" ? (
        <UserPanel onError={setErr} onUserChange={setCurrentUser} />
      ) : tab === "custom" ? (
        <CustomToolsPanel onError={setErr} />
      ) : tab === "experience" ? (
        <ExperiencePanel onError={setErr} />
      ) : tab === "llm" ? (
        <LlmPanel onError={setErr} />
      ) : tab === "config" ? (
        <ConfigPanel onError={setErr} lang={lang} onLangChange={setLang} />
      ) : (
      <>
      {!data ? (
        <p>{L("加载中…")}</p>
      ) : (
        <>
          {data.sops.length === 0 && (
            <section className="card"><p className="empty">{L("还没有 SOP。")}</p></section>
          )}

          {tab === "board" && (
          <>
          <section className="card board-header" data-testid="board-header">
            <div className="board-header-left">
              <div className="board-view-switch" role="tablist" aria-label={L("看板视图")}>
                <button className={boardView === "board" ? "tab on" : "tab"} onClick={() => setBoardView("board")}>{L("看板·状态机")}</button>
                <button className={boardView === "gantt" ? "tab on" : "tab"} onClick={() => setBoardView("gantt")}>{L("时间·甘特图")}</button>
                <button className={boardView === "lane" ? "tab on" : "tab"} onClick={() => setBoardView("lane")}>{L("泳道图")}</button>
              </div>
            </div>
            <div className="board-header-right">
              <div className="board-stats" data-testid="board-stats">
                <span className="board-stats-label">{L("运行次数（点击查看任务）")}</span>
                <button className={`stat-pill doing${pillFilter === "all" ? " on" : ""}`}
                  onClick={(e) => openPill(e, "all")}>{L("运行")} <strong>{countRuns}</strong> {L("次")}</button>
                <button className={`stat-pill done${pillFilter === "done" ? " on" : ""}`}
                  onClick={(e) => openPill(e, "done")}>{L("完成")} <strong>{countDone}</strong> {L("次")}</button>
                <button className={`stat-pill failed${pillFilter === "failed" ? " on" : ""}`}
                  onClick={(e) => openPill(e, "failed")}>{L("失败")} <strong>{countFailed}</strong> {L("次")}</button>
              </div>
              <button
                className={`result-panel-toggle${resultPanelOpen ? " on" : ""}`}
                data-testid="result-panel-toggle"
                onClick={toggleResultPanel}
                title={L("结果面板")}
              >{L("结果面板")}</button>
              <button
                className="fullscreen-toggle"
                onClick={() => setContentFull((v) => !v)}
                title={contentFull ? L("退出全屏") : L("内容区全屏")}
              >{contentFull ? L("退出全屏") : L("全屏")}</button>
              <div className="sop-picker" data-testid="sop-picker">
                <button
                  ref={pickerBtnRef}
                  className="sop-picker-btn"
                  aria-expanded={sopPickerOpen}
                  onClick={() => {
                    if (sopPickerOpen) { setSopPickerOpen(false); return; }
                    const rect = pickerBtnRef.current?.getBoundingClientRect();
                    setPickerPos(rect
                      ? { top: rect.bottom + 8, left: Math.max(8, Math.min(rect.left, window.innerWidth - 428)) }
                      : { top: 120, left: 300 });
                    setSopPickerOpen(true);
                  }}
                >
                  {activeSop ? `${activeSop.name} · v${activeSop.version}` : L("选择 SOP")}<ChevronDown size={14} />
                </button>
                {sopPickerOpen && <div className="sop-picker-away" onClick={() => setSopPickerOpen(false)} />}
                {sopPickerOpen && <div className="sop-picker-menu" data-sop-menu="1" style={{ top: pickerPos?.top, left: pickerPos?.left }}>
                  <div className="sop-picker-filters">
                    <label>{L("起")} <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} /></label>
                    <label>{L("止")} <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} /></label>
                    <button disabled={!!busy} onClick={() => act(L("刷新"), refresh)}>{L("刷新")}</button>
                  </div>
                  {pickerSops.length === 0 ? (
                    <p className="empty">{L("该日期范围内没有运行记录，换个日期试试。")}</p>
                  ) : (
                    <ul className="list sop-picker-list">
                      {pickerSops.map((s) => {
                        const sched = data.schedules.find((x) => x.sopId === s.id);
                        return (
                          <li
                            key={s.id}
                            className={`sop-picker-item${s.id === activeSopId ? " on" : ""}`}
                            data-sop-id={s.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => { setSelectedSopId(s.id); setTargetRunId(""); setSopPickerOpen(false); }}
                            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { setSelectedSopId(s.id); setSopPickerOpen(false); } }}
                          >
                            <div className="sop-picker-select">
                              <strong>{s.name}</strong> <span className="ver">v{s.version}</span>
                            </div>
                            <div className="row actions sop-picker-actions">
                              <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void runAndOpen(() => runStart(s.id)); }}>{L("手动运行")}</button>
                              <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void runAndOpen(() => runAsAgent(s.id)); }}>{L("以 agent 跑")}</button>
                              <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void act(L("启停"), () => sopSetEnabled(s.id, !s.enabled)); }}>
                                {s.enabled ? L("停用") : L("启用")}
                              </button>
                              {sched ? (
                                <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void act(L("停自动"), () => scheduleSet(s.id, false, 0, null)); }}>{L("停自动")}</button>
                              ) : (
                                <select
                                  disabled={!!busy}
                                  value="0"
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => { if (e.target.value !== "0") void act(L("设自动"), () => scheduleSet(s.id, true, Number(e.target.value), null)); }}
                                >
                                  <option value="0">{L("设自动")}</option>
                                  <option value="600">{L("10 分钟")}</option>
                                  <option value="1800">{L("30 分钟")}</option>
                                  <option value="3600">{L("1 小时")}</option>
                                  <option value="86400">{L("1 天")}</option>
                                </select>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>}
              </div>
            </div>
          </section>

          {pillFilter && (
            <>
              <div className="sop-picker-away" onClick={() => setPillFilter("")} />
              <div className="sop-picker-menu pill-menu" data-testid="pill-drill" style={{ top: pillPos?.top, left: pillPos?.left }}>
                <div className="row pill-menu-head">
                  <strong>{pillFilter === "all" ? L("全部运行") : pillFilter === "done" ? L("完成") : L("失败/取消")} {L("任务")}（{pillRuns.length}）</strong>
                  <button className="pill-drill-close" onClick={() => setPillFilter("")}>{L("收起")}</button>
                </div>
                {pillRuns.length === 0 ? (
                  <p className="empty">{L("该状态下暂无任务。")}</p>
                ) : (
                  <ul className="list sop-picker-list">
                    {pillRuns.map((r) => (
                      <li
                        key={r.id}
                        data-testid="pill-task"
                        className="sop-picker-item pill-task"
                        role="button"
                        tabIndex={0}
                        onClick={() => focusRun(r.id)}
                        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") focusRun(r.id); }}
                      >
                        <div className="pill-task-name">{data?.sops.find((s) => s.id === r.sopId)?.name ?? r.sopId}</div>
                        <div className="row pill-task-meta">
                          <span className="pill-task-status">{statusLabel(r.status)}</span>
                          <span>{L("日期")} {dayStr(r.startedAt ?? 0)}</span>
                          <span>{L("时间")} {clockStr(r.startedAt)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}

          <section className="card sop-content" data-testid="sop-content">
            {activeSop ? (
              <>
                <h2>{activeSop.name} <span className="ver">v{activeSop.version}</span></h2>
                <p className="sop-definition">
                  {sopNodeCount(activeSop.definition)} {L("个节点")} · {L("风险")} {activeSop.risk} · {L("归属")} {activeSop.ownerPolicy}
                </p>
                <div className="row sub-row">
                  <span>{L("统计范围：")}{dateFrom || L("不限")} ~ {dateTo || L("不限")} · {activeSop.name}</span>
                </div>
              </>
            ) : (
              <p className="empty">{L("该日期范围内暂无可展示的 SOP，试试放宽日期或从右上角选择。")}</p>
            )}
          </section>

          {/* 看板主体 + 结果面板共占下方区域；头部视图切换与 SOP 信息保持通栏。 */}
          <div className={`board-body${resultPanelOpen ? " with-result" : ""}`}>
            <div className="board-body-main">
          {boardView === "board" && (
            <BoardPanel runs={scopedRuns} onOpen={openRun} activeStatus={ganttDetail?.run.status ?? null} />
          )}
          {boardView === "gantt" && (
            <section className="card board-gantt" data-testid="board-gantt">
              {!ganttDetail || ganttDetail.run.id !== activeGanttId ? (
                <p className="empty">{activeGanttId ? L("加载运行详情…") : L("该日期范围内没有运行记录。")}</p>
              ) : (
                <>
                  <div className="row gantt-detail-head">
                    <h2>{L("运行详情")}</h2>
                    <span className="ver">{ganttDetail.run.id}</span>
                    <span className="pill">{statusLabel(ganttDetail.run.status)}</span>
                    {ganttDetail.gates.some((g) => g.decidedAt === null) && (
                      <span className="pill off" data-testid="gate-pending-badge">
                        {L("待你批准")} {ganttDetail.gates.filter((g) => g.decidedAt === null).length} {L("项")}
                      </span>
                    )}
                  </div>
                  {(() => {
                    const pending = ganttDetail.gates.filter((g) => g.decidedAt === null);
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
                                onClick={() => act(L("批准"), async () => { await gateDecide(g.id, "approve", arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("批准通过")}</button>
                              <button disabled={!!busy} data-gate-action="reject"
                                onClick={() => act(L("驳回"), async () => { await gateDecide(g.id, "reject", arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("驳回")}</button>
                            </div>
                          </div>
                        ))}
                        <label className="stack">{L("批准 / 驳回说明（可选，留痕）")}
                          <input value={arbNote} onChange={(e) => setArbNote(e.target.value)} placeholder={L("写明理由")} />
                        </label>
                      </div>
                    );
                  })()}
                  <RunGantt detail={ganttDetail} onSelectStep={(s) => selectStep(s.id)} />
                  <details className="steps-fold">
                    <summary>{L("步骤明细（")}{ganttDetail.steps.length}）</summary>
                    <ol className="steps">
                      {ganttDetail.steps.map((s) => (
                        <li key={s.id} data-testid="step-item" data-step-id={s.id}
                          className={`step-item${selectedStepId === s.id ? " sel" : ""}`}
                          onClick={() => selectStep(s.id)}>
                          <strong>{s.nodeType}</strong> — {s.status}
                          {s.toolRef && <span className="ver"> · {s.toolRef}</span>}
                          {s.outputJson && <pre>{s.outputJson}</pre>}
                        </li>
                      ))}
                    </ol>
                  </details>
                  <h3>{L("验收")}</h3>
                  <ul className="list">
                    {ganttDetail.acceptance.map((a) => (
                      <li key={a.id}>{a.passed ? "✓" : "✗"} {a.criterion}</li>
                    ))}
                    {ganttDetail.acceptance.length === 0 && <li className="empty">{L("无验收项")}</li>}
                  </ul>
                  {(ganttDetail.run.status === "rejected" || ganttDetail.run.status === "review") && (
                    <div className="stack gantt-action-box" data-testid="arbitration-box">
                      <label className="stack">{L("仲裁/重试说明（可选，留痕）")}
                        <input value={arbNote} onChange={(e) => setArbNote(e.target.value)} placeholder={L("写明理由")} />
                      </label>
                      <div className="row actions">
                        {ganttDetail.run.status === "rejected" && (
                          <button disabled={!!busy} onClick={() => act(L("重试"), async () => { await runRetry(ganttDetail.run.id); setGanttDetail(await runGet(ganttDetail.run.id)); })}>
                            {L("重试（第 2 轮）")}
                          </button>
                        )}
                        {ganttDetail.run.status === "review" && (
                          <>
                            <button disabled={!!busy} onClick={() => act(L("仲裁放行"), async () => { await runArbitrate(ganttDetail.run.id, "resume", arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>
                              {L("仲裁放行")}
                            </button>
                            <button disabled={!!busy} onClick={() => act(L("仲裁失败"), async () => { await runArbitrate(ganttDetail.run.id, "fail", arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>
                              {L("仲裁失败")}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                  {!["done", "failed", "cancelled"].includes(ganttDetail.run.status) && (
                    <div className="stack gantt-action-box" data-testid="control-box">
                      <h3>{L("人工干预（保留上下文）")}</h3>
                      <p className="sub-row">{L("接管把当前步交给人工；改路径只改本次 run 的剩余节点。暂停 / 恢复只放行「暂停门」，不绕过真实人工门——真实人工门请在上方批准。")}</p>
                      <label className="stack">{L("改路径目标节点 id（当前步骤见上方步骤列表）")}
                        <input value={pathTarget} onChange={(e) => setPathTarget(e.target.value)} placeholder={L("如 n3")} />
                      </label>
                      <div className="row actions">
                        {["running", "pending"].includes(ganttDetail.run.status) && (
                          <button disabled={!!busy} onClick={() => act(L("暂停"), async () => { await runControl(ganttDetail.run.id, "pause"); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("暂停")}</button>
                        )}
                        {ganttDetail.run.status === "wait_human" &&
                          (() => {
                            const pending = ganttDetail.gates.filter((g) => g.decidedAt === null);
                            const onlyPause = pending.length === 0 || pending.every((g) => g.reason === "pause");
                            return onlyPause ? (
                              <button disabled={!!busy} onClick={() => act(L("恢复"), async () => { await runControl(ganttDetail.run.id, "resume", undefined, arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("恢复（暂停门）")}</button>
                            ) : (
                              <span className="sub-row">{L("有真实人工门待批准，「恢复」不可用——请在上方批准。")}</span>
                            );
                          })()}
                        <button disabled={!!busy} onClick={() => act(L("接管"), async () => { await runControl(ganttDetail.run.id, "takeover", undefined, arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("接管当前步")}</button>
                        <button disabled={!!busy} onClick={() => act(L("改路径"), async () => { await runControl(ganttDetail.run.id, "change_path", pathTarget, arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("改路径")}</button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
          {boardView === "lane" && (
            <section className="card" data-testid="board-lane">
              {activeSop
                ? <SopLaneCanvas sop={activeSop} steps={ganttDetail && ganttDetail.run.sopId === activeSop.id ? ganttDetail.steps : []}
                    onSelectStep={(s) => selectStep(s.id)} />
                : <p className="empty">{L("先选一条 SOP。")}</p>}
            </section>
          )}
            </div>
            {resultPanelOpen && (
              <StepResultPanel
                step={selectedStep}
                runId={activeGanttId}
                autoFollow={autoFollow}
                onToggleFollow={() => setAutoFollow((v) => !v)}
                onClose={toggleResultPanel}
              />
            )}
          </div>
          </>
          )}

          {tab === "stats" && (
          <>
          <section className="card">
            <div className="history-tabs" role="tablist" aria-label={L("历史分析")}>
              <button className={historySub === "query" ? "tab on" : "tab"} onClick={() => setHistorySub("query")}>{L("历史查询")}</button>
              <button className={historySub === "stats" ? "tab on" : "tab"} onClick={() => setHistorySub("stats")}>{L("历史统计")}</button>
            </div>
          </section>

          {historySub === "query" ? (
          <section className="card" data-testid="history-query">
            <h2>{L("历史查询")}</h2>
            <div className="row history-filters">
              <label>{L("起")} <input type="date" value={historyFrom} onChange={(e) => setHistoryFrom(e.target.value)} /></label>
              <label>{L("止")} <input type="date" value={historyTo} onChange={(e) => setHistoryTo(e.target.value)} /></label>
              <label>SOP
                <select value={historySop} onChange={(e) => setHistorySop(e.target.value)}>
                  <option value="">{L("全部")}</option>
                  {data.sops.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
              <label>{L("状态")}
                <select value={historyStatus} onChange={(e) => setHistoryStatus(e.target.value)}>
                  <option value="">{L("全部")}</option>
                  {Object.keys(STATUS_ZH).map((k) => <option key={k} value={k}>{statusLabel(k)}</option>)}
                </select>
              </label>
            </div>
            <p className="sub-row">{L("共")} {historyRuns.length} {L("条记录（按开始日期）")}</p>
            {historyRuns.length === 0 ? (
              <p className="empty">{L("没有符合条件的记录。")}</p>
            ) : (
              <ul className="list">
                {historyRuns.map((r) => (
                  <li key={r.id} data-testid="history-run">
                    <div className="row">
                      <strong>{statusLabel(r.status)}</strong>
                      <span className="ver">{r.sopId}</span>
                      <span>{dayStr(r.startedAt ?? 0)}</span>
                    </div>
                    <div className="row actions">
                      <button onClick={() => focusRun(r.id)}>{L("查看甘特图")}</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          ) : (
          <section className="card" data-testid="board-summary">
            <h2>{L("完成度看板")}</h2>
            <div className="row board-periods">
              {[data.board.day, data.board.week].map((p) => (
                <div key={p.label} className="board-period">
                  <strong>{p.label}</strong>
                  <span>{L("共")} {p.total}</span>
                  <span>{L("完成")} {p.done}</span>
                  <span>{L("进行中")} {p.running}</span>
                  <span>{L("等人工")} {p.waitHuman}</span>
                  <span>{L("打回")} {p.rejected}</span>
                  <span>{L("失败")} {p.failed}</span>
                  <span>{L("取消")} {p.cancelled}</span>
                </div>
              ))}
            </div>
            <details className="stats-fold">
              <summary>{L("统计明细（按 SOP / 按风险，点击展开）")}</summary>
            <h3>{L("按 SOP 聚合（累计）")}</h3>
            <table className="board-table">
              <thead><tr><th>SOP</th><th>{L("总")}</th><th>{L("完成")}</th><th>{L("等人工")}</th><th>{L("失败")}</th></tr></thead>
              <tbody>
                {data.board.bySop.map((g) => (
                  <tr key={g.key} data-board-sop={g.key}>
                    <td>{g.label}</td><td>{g.total}</td><td>{g.done}</td><td>{g.waitHuman}</td><td>{g.failed}</td>
                  </tr>
                ))}
                {data.board.bySop.length === 0 && <tr><td colSpan={5} className="empty">{L("暂无运行记录")}</td></tr>}
              </tbody>
            </table>
            <h3>{L("按风险分类聚合（累计，risk 维度）")}</h3>
            <table className="board-table">
              <thead><tr><th>{L("风险")}</th><th>{L("总")}</th><th>{L("完成")}</th><th>{L("等人工")}</th><th>{L("失败")}</th></tr></thead>
              <tbody>
                {data.board.byRisk.map((g) => (
                  <tr key={g.key} data-board-risk={g.key}>
                    <td>{g.key}</td><td>{g.total}</td><td>{g.done}</td><td>{g.waitHuman}</td><td>{g.failed}</td>
                  </tr>
                ))}
                {data.board.byRisk.length === 0 && <tr><td colSpan={5} className="empty">{L("暂无运行记录")}</td></tr>}
              </tbody>
            </table>
            <p className="sub-row" style={{ marginTop: 10 }}>{data.board.scopeNote}</p>
            </details>
          </section>
          )}
          </>
          )}

        </>
      )}
      </>
      )}

      {/* 未登录锁屏：内容区半透明遮罩，提示先登录（用户与权限 tab 不遮，否则没法登录/建号）。 */}
      {!currentUser && tab !== "user" && (
        <div className="app-lock" data-lock="1">
          <div className="app-lock-card">
            <LockKeyhole size={30} strokeWidth={1.6} />
            <div className="lock-title">{L("请先登录")}</div>
            <div className="lock-sub">{L("登录后可查看内容、按角色使用工具与运行 SOP。")}</div>
            <button onClick={() => setTab("user")}>{L("去登录 / 管理用户")}</button>
          </div>
        </div>
      )}

        </main>
      </div>
    </div>
  );
}
