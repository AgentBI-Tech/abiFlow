import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  LayoutDashboard, Workflow, Wrench, Puzzle, BookOpen, Sparkles, Settings2, LogIn, UserRound, LockKeyhole, ChevronDown, ChartNoAxesCombined,
  ListTree, Pencil, Eye, Columns3, FilePlus2, Trash2, CalendarClock, Square, LayoutGrid,
} from "lucide-react";
import ToolsPanel from "./components/ToolsPanel";
import StageSelect, { StageBadge } from "./components/StageSelect";
import ComboSelect, { type ComboOption } from "./components/ComboSelect";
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
import StepResultPanel, { stepBrief } from "./components/StepResultPanel";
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
  canManageGrants,
  scheduleSet,
  sopSetEnabled,
  sopDelete,
  sopUpsert,
  type DashboardData,
  type RunDetail,
  type RunRow,
  type CurrentUser,
  type ScheduleInfo,
  type SopRow,
} from "./lib/ipc";

// 后端 resume 失败时写入 run.note 的标记，界面据此显示错误横幅。
const ERROR_NOTE_MARK = "推进失败：";

const RISK_LABEL: Record<string, string> = { low: "低风险", medium: "中风险", high: "高风险" };
const OWNER_LABEL: Record<string, string> = { human: "全人工", agent: "全 Agent", hybrid: "人机协同" };
const RISK_OPTIONS: ComboOption[] = Object.entries(RISK_LABEL).map(([value, label]) => ({ value, label }));
const OWNER_OPTIONS: ComboOption[] = Object.entries(OWNER_LABEL).map(([value, label]) => ({ value, label }));
const RISK_FILTER_OPTIONS: ComboOption[] = [{ value: "", label: "全部风险" }, ...RISK_OPTIONS];
const OWNER_FILTER_OPTIONS: ComboOption[] = [{ value: "", label: "全部归属" }, ...OWNER_OPTIONS];
const ALL_LABEL = "全部";

const STATUS_ZH: Record<string, string> = {
  pending: "待运行", running: "运行中", wait_human: "待人工", rejected: "已打回",
  review: "待仲裁", done: "完成", failed: "失败", cancelled: "已取消",
};
// 功能开关：经验沉淀暂不开放，等有真实客户需求时改成 true 即可恢复，无需改其它代码。
const EXPERIENCE_ENABLED = false;

// 侧栏导航项：icon 用 lucide，key 与 tab state 一致。label 渲染时按当前语言查字典。
const NAV_ITEMS_ALL = [
  { key: "board", label: "运营看板", i18n: "nav.board", icon: LayoutDashboard },
  { key: "stats", label: "历史分析", i18n: "nav.stats", icon: ChartNoAxesCombined },
  { key: "canvas", label: "自定义 SOP", i18n: "nav.canvas", icon: Workflow },
  { key: "tools", label: "工具与权限", i18n: "nav.tools", icon: Wrench },
  { key: "custom", label: "自定义工具", i18n: "nav.custom", icon: Puzzle },
  { key: "experience", label: "经验沉淀", i18n: "nav.experience", icon: BookOpen },
  { key: "llm", label: "AI / 建 SOP", i18n: "nav.llm", icon: Sparkles },
  { key: "config", label: "配置", i18n: "nav.config", icon: Settings2 },
  { key: "user", label: "用户与权限", i18n: "nav.user", icon: UserRound },
] as const;
const NAV_ITEMS = NAV_ITEMS_ALL.filter((item) => EXPERIENCE_ENABLED || item.key !== "experience");

// 自定义 SOP 页 toolbox：列表 + 编辑/只读/泳道 + 调度。
const SOP_MODES = [
  { key: "list", label: "已生成 SOP", icon: ListTree },
  { key: "edit", label: "编辑", icon: Pencil },
  { key: "read", label: "只读", icon: Eye },
  { key: "lane", label: "泳道", icon: Columns3 },
  { key: "schedule", label: "sop调度", icon: CalendarClock },
] as const;

// 固定调度间隔快捷项（秒），cron 表达式另行输入。
const INTERVAL_OPTIONS: ComboOption[] = [
  { value: "0", label: "设自动" },
  { value: "600", label: "10 分钟" },
  { value: "1800", label: "30 分钟" },
  { value: "3600", label: "1 小时" },
  { value: "86400", label: "1 天" },
];

const HISTORY_RANGE_OPTIONS: ComboOption[] = [
  { value: "week", label: "本周" },
  { value: "month", label: "本月" },
  { value: "year", label: "本年" },
  { value: "custom", label: "自定义" },
];

const SCHED_TYPE_FILTER_OPTIONS: ComboOption[] = [
  { value: "", label: "全部类型" },
  { value: "interval", label: "固定间隔" },
  { value: "cron", label: "cron" },
  { value: "once", label: "定时一次" },
  { value: "date", label: "仅记日期" },
];

// epoch 秒 → datetime-local 输入框用的本地时间串 yyyy-mm-ddThh:mm
function localDateTimeInput(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 调度方案生效日期：once 用目标时刻、date 用记录日期、interval/cron 用下次运行日期。
function scheduleEffectiveDate(sc: ScheduleInfo): string {
  if (sc.mode === "date") return sc.recordDate ?? "";
  const ts = sc.mode === "once" ? sc.runAt : sc.nextRunAt;
  return ts ? dayStr(ts) : "";
}

// 看板下拉每行展示的具体调度内容。
function scheduleHint(sc: ScheduleInfo | undefined): string {
  if (!sc) return L("未设自动");
  if (sc.mode === "cron") return `cron ${sc.cronExpr ?? ""}`;
  if (sc.mode === "once") return `${L("时间")} ${formatTime(sc.runAt, true)}`;
  if (sc.mode === "date") return `${L("不定时间")} ${sc.recordDate ?? ""}`;
  return `${L("固定间隔")} ${sc.intervalSecs}s`;
}

// 本地日期 yyyy-mm-dd，用于运营看板的日期范围过滤（字符串比较即按时间先后）。
function dayStr(sec: number): string {
  const d = new Date(sec * 1000);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}
// 历史查询的时间范围预设：本周=本周一至今，本月=1 号至今，本年=1 月 1 日至今。
type HistoryRangePreset = "week" | "month" | "year" | "custom";
function presetRange(preset: Exclude<HistoryRangePreset, "custom">): { from: string; to: string } {
  const now = new Date();
  const to = dayStr(now.getTime() / 1000);
  let d: Date;
  if (preset === "week") {
    const mondayOffset = (now.getDay() + 6) % 7;
    d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - mondayOffset);
  } else if (preset === "month") {
    d = new Date(now.getFullYear(), now.getMonth(), 1);
  } else {
    d = new Date(now.getFullYear(), 0, 1);
  }
  return { from: dayStr(d.getTime() / 1000), to };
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
  // 每个 SOP 在任务列表里单独选运行阶段，默认执行。
  const [sopStages, setSopStages] = useState<Record<string, string>>({});
  const stageOf = (id: string) => sopStages[id] ?? "build";
  const [canManage, setCanManage] = useState(false);
  const [selCanvasSop, setSelCanvasSop] = useState("");
  const [canvasMode, setCanvasMode] = useState<"list" | "read" | "edit" | "lane" | "schedule">("list");
  // 切换 SOP 页内模式时收起新建/删除弹窗，避免弹窗残留在别的视图上。
  const switchCanvasMode = (m: "list" | "read" | "edit" | "lane" | "schedule") => {
    setCanvasMode(m);
    setSopDialog("");
  };
  // 新建 / 删除 SOP 弹窗
  const [sopDialog, setSopDialog] = useState<"" | "create" | "delete">("");
  const [sopNameDraft, setSopNameDraft] = useState("");
  const [sopDescDraft, setSopDescDraft] = useState("");
  const [sopRiskDraft, setSopRiskDraft] = useState("low");
  const [sopOwnerDraft, setSopOwnerDraft] = useState("hybrid");
  const [sopConfirmDraft, setSopConfirmDraft] = useState("");
  // 已生成 SOP 列表过滤 + 调度 cron 草稿
  const [sopSearch, setSopSearch] = useState("");
  const [sopFilterRisk, setSopFilterRisk] = useState("");
  const [sopFilterOwner, setSopFilterOwner] = useState("");
  // 调度页：单/多视图 + cron/一次性/仅日期草稿
  const [schedView, setSchedView] = useState<"single" | "multiple">("single");
  const [schedQuery, setSchedQuery] = useState("");
  const [schedType, setSchedType] = useState("");
  const [cronDraft, setCronDraft] = useState<Record<string, string>>({});
  const [onceDraft, setOnceDraft] = useState<Record<string, string>>({});
  const [dateDraft, setDateDraft] = useState<Record<string, string>>({});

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
  const [historyRange, setHistoryRange] = useState<HistoryRangePreset>("week");
  const [historyFrom, setHistoryFrom] = useState(() => presetRange("week").from);
  const [historyTo, setHistoryTo] = useState(() => presetRange("week").to);
  const [historySop, setHistorySop] = useState("");
  const [historyStatus, setHistoryStatus] = useState("");
  const chooseHistoryRange = (v: HistoryRangePreset) => {
    setHistoryRange(v);
    if (v === "custom") return;
    const b = presetRange(v);
    setHistoryFrom(b.from);
    setHistoryTo(b.to);
  };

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
      await sopUpsert({ id, name, description: sopDescDraft.trim(), triggerJson: "{}", risk: sopRiskDraft, ownerPolicy: sopOwnerDraft, definition: def as unknown as Record<string, unknown> });
      await refresh();
      setSelCanvasSop(id);
      setCanvasMode("edit");
      setSopDialog(""); setSopNameDraft(""); setSopDescDraft(""); setSopRiskDraft("low"); setSopOwnerDraft("hybrid");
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

  // 授权管理边界以后端为准（首个用户 users 表空时也放行）。
  useEffect(() => {
    void canManageGrants().then(setCanManage).catch(() => setCanManage(false));
  }, [currentUser]);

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

  // ---- 已生成 SOP 列表过滤：名称/说明搜索 + 风险 + 归属策略（与已注册工具页同构）----
  const sopQuery = sopSearch.trim().toLowerCase();
  const filteredSops = (data?.sops ?? []).filter((s) => {
    const hitQ = !sopQuery || [s.name, s.description].some((v) => (v ?? "").toLowerCase().includes(sopQuery));
    const hitRisk = !sopFilterRisk || s.risk === sopFilterRisk;
    const hitOwner = !sopFilterOwner || s.ownerPolicy === sopFilterOwner;
    return hitQ && hitRisk && hitOwner;
  });

  // ---- 调度页派生数据 ----
  const schedOf = (s: SopRow) => data?.schedules.find((x) => x.sopId === s.id);
  const schedModeOf = (s: SopRow) => schedOf(s)?.mode ?? "none";
  const singleSop = (data?.sops ?? []).find((s) => s.id === selCanvasSop) ?? (data?.sops ?? [])[0] ?? null;
  const schedQueryLower = schedQuery.trim().toLowerCase();
  const filteredScheduleSops = (data?.sops ?? []).filter((s) => {
    const hitQ = !schedQueryLower || [s.name, s.description].some((v) => (v ?? "").toLowerCase().includes(schedQueryLower));
    const hitType = !schedType || schedModeOf(s) === schedType;
    return hitQ && hitType;
  });

  // ---- 运营看板派生数据：日期范围 → 有调度方案的 SOP / 计数 / 当前视图内容 ----
  const datedRuns = boardRuns.filter((r) => runInRange(r, dateFrom, dateTo));
  const scheduledIds = new Set((data?.schedules ?? []).filter((sc) => {
    const d = scheduleEffectiveDate(sc);
    return Boolean(d) && (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo);
  }).map((sc) => sc.sopId));
  const pickerSops = (data?.sops ?? []).filter((s) => scheduledIds.has(s.id));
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

  // 单/多视图共用的「一条 SOP 的调度设置」。
  const renderScheduleSettings = (s: SopRow) => {
    const sched = data?.schedules.find((x) => x.sopId === s.id);
    const expr = cronDraft[s.id] ?? sched?.cronExpr ?? "";
    const onceVal = onceDraft[s.id] ?? (sched?.mode === "once" && sched.runAt ? localDateTimeInput(sched.runAt) : "");
    const dateVal = dateDraft[s.id] ?? sched?.recordDate ?? "";
    const activeInterval = sched?.mode === "interval" ? String(sched.intervalSecs) : "";
    return (
      <li key={s.id} data-sop-id={s.id}>
        <div className="row">
          <strong>{s.name}</strong><span className="ver">v{s.version}</span>
          <span className={`pill ${sched ? "on" : "off"}`} data-sched-label="1">{scheduleHint(sched)}</span>
        </div>
        <div className="row actions sched">
          <button className="run-primary" data-testid="sched-run-now" disabled={!!busy}
            onClick={() => void runAndOpen(() => runStart(s.id, stageOf(s.id)))}>{L("立即运行")}</button>
          {INTERVAL_OPTIONS.filter((o) => o.value !== "0").map((o) => (
            <button key={o.value} className={`sched-preset${activeInterval === o.value ? " active" : ""}`} disabled={!!busy}
              onClick={() => void act(L("设自动"), () => scheduleSet(s.id, true, Number(o.value), null))}>{L(o.label)}</button>
          ))}
          <label>{L("cron（分 时 日 月 周）")}
            <input className="cron-input" placeholder="0 9 * * *" value={expr} disabled={!!busy}
              onChange={(e) => setCronDraft((d) => ({ ...d, [s.id]: e.target.value }))} />
          </label>
          <button disabled={!!busy || !expr.trim()} onClick={() => void act(L("设置 cron"), () => scheduleSet(s.id, true, 0, expr.trim()))}>{L("用 cron")}</button>
          <label>{L("目标时间")}
            <input type="datetime-local" data-testid="sched-once" value={onceVal} disabled={!!busy}
              onChange={(e) => setOnceDraft((d) => ({ ...d, [s.id]: e.target.value }))} />
          </label>
          <button disabled={!!busy || !onceVal} onClick={() => void act(L("设为一次"), () =>
            scheduleSet(s.id, true, 0, null, { mode: "once", runAt: Math.floor(new Date(onceVal).getTime() / 1000) }))}>{L("设为一次")}</button>
          <label>{L("记录日期")}
            <input type="date" data-testid="sched-date" value={dateVal} disabled={!!busy}
              onChange={(e) => setDateDraft((d) => ({ ...d, [s.id]: e.target.value }))} />
          </label>
          <button disabled={!!busy || !dateVal} onClick={() => void act(L("仅记日期"), () =>
            scheduleSet(s.id, true, 0, null, { mode: "date", recordDate: dateVal }))}>{L("仅记日期")}</button>
          {sched && <button disabled={!!busy} onClick={() => void act(L("停自动"), () => scheduleSet(s.id, false, 0, null))}>{L("停自动")}</button>}
        </div>
        {sched && <div className="row sub-row">{scheduleHint(sched)}{sched.lastRunAt ? ` · ${L("上次")} ${formatTime(sched.lastRunAt)}` : ""}</div>}
      </li>
    );
  };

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
                  onClick={() => { setTab(item.key); setSopDialog(""); }}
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
            <nav className="toolbox sop-toolbox" data-testid="sop-toolbox" aria-label={L("工具箱")}>
              {SOP_MODES.map((m) => {
                const Icon = m.icon;
                const on = canvasMode === m.key;
                return (
                  <button key={m.key} data-testid={`sop-mode-${m.key}`} data-active={on}
                    aria-pressed={on} onClick={() => switchCanvasMode(m.key)}>
                    <span className="tb-icon"><Icon size={20} strokeWidth={2} /></span>
                    <span className="tb-label">{L(m.label)}</span>
                  </button>
                );
              })}
            </nav>
            {sopDialog === "create" && canvasMode === "list" && (
              <section className="sop-dialog" data-testid="create-dialog">
                <h2>{L("新建 SOP")}</h2>
                <div className="sop-form-grid">
                  <label className="stack">{L("SOP 名称")}<input value={sopNameDraft} onChange={(e) => setSopNameDraft(e.target.value)} placeholder={L("例如：每日异常巡检")} /></label>
                  <label className="stack">{L("说明")}<input value={sopDescDraft} onChange={(e) => setSopDescDraft(e.target.value)} placeholder={L("这个 SOP 能做什么")} /></label>
                  <label className="stack">{L("风险")}
                    <ComboSelect options={RISK_OPTIONS} value={sopRiskDraft} onChange={setSopRiskDraft} testId="sop-create-risk" triggerClassName="combo-trigger form" />
                  </label>
                  <label className="stack">{L("归属策略")}
                    <ComboSelect options={OWNER_OPTIONS} value={sopOwnerDraft} onChange={setSopOwnerDraft} testId="sop-create-owner" triggerClassName="combo-trigger form" />
                  </label>
                </div>
                <div className="row actions">
                  <button onClick={createSop} disabled={!sopNameDraft.trim() || !!busy}>{busy === "create-sop" ? L("创建中…") : L("创建")}</button>
                  <button onClick={() => setSopDialog("")}>{L("取消")}</button>
                </div>
              </section>
            )}
            {sopDialog === "delete" && canvasMode === "list" && (
              <section className="sop-dialog danger" data-testid="delete-dialog">
                <p>{L("删除不可恢复。请输入 SOP 名称")} <strong>{data?.sops.find((s) => s.id === selCanvasSop)?.name}</strong>{L("确认：")}</p>
                <label className="row">{L("确认名称")}<input value={sopConfirmDraft} onChange={(e) => setSopConfirmDraft(e.target.value)} /></label>
                <div className="row actions">
                  <button className="danger" onClick={deleteSop} disabled={sopConfirmDraft !== data?.sops.find((s) => s.id === selCanvasSop)?.name || !!busy}>{busy === "delete-sop" ? L("删除中…") : L("确认删除")}</button>
                  <button onClick={() => setSopDialog("")}>{L("取消")}</button>
                </div>
              </section>
            )}
            {canvasMode === "list" ? (
              <section className="card sop-list-panel" data-testid="sop-list">
                <div className="row actions sop-list-head">
                  <h2>{L("已生成 SOP")} <span className="count">{filteredSops.length}/{data.sops.length}</span></h2>
                  <span className="toolbar-spacer" />
                  <button data-testid="sop-create" onClick={() => { setSopDialog("create"); setSopNameDraft(""); setSopDescDraft(""); setErr(""); }}><FilePlus2 size={15} /> {L("新建 SOP")}</button>
                  <button data-testid="sop-delete" className="danger" disabled={!selCanvasSop} onClick={() => { setSopDialog("delete"); setSopConfirmDraft(""); setErr(""); }}><Trash2 size={15} /> {L("删除 SOP")}</button>
                </div>
                <p className="sub-row">{L("点选一条 SOP，再用上方「编辑 / 只读 / 泳道 / 调度」查看。")}</p>
                <div className="tool-filters">
                  <input data-testid="sop-search" value={sopSearch} onChange={(e) => setSopSearch(e.target.value)} placeholder={L("搜索 名称 / 说明…")} />
                  <ComboSelect options={RISK_FILTER_OPTIONS} value={sopFilterRisk} onChange={setSopFilterRisk} testId="sop-filter-risk" triggerClassName="combo-trigger form" menuWidth={160} />
                  <ComboSelect options={OWNER_FILTER_OPTIONS} value={sopFilterOwner} onChange={setSopFilterOwner} testId="sop-filter-owner" triggerClassName="combo-trigger form" menuWidth={160} />
                </div>
                <div className="sop-list-grid">
                  {filteredSops.map((s) => (
                    <div key={s.id} data-testid="sop-card" className={`sop-card${selCanvasSop === s.id ? " selected" : ""}`}
                      onClick={() => { setSelCanvasSop(s.id); }}>
                      <div className="sop-card-head"><strong>{s.name}</strong><span className="ver">v{s.version}</span></div>
                      <p className="sop-card-desc">{s.description || L("暂无说明")}</p>
                      <div className="sop-card-meta"><span className="pill">{L(RISK_LABEL[s.risk] ?? s.risk)}</span><span className="ver">{L(OWNER_LABEL[s.ownerPolicy] ?? s.ownerPolicy)}</span></div>
                    </div>
                  ))}
                  {data.sops.length === 0 && <p className="empty">{L("还没有 SOP，点「新建 SOP」创建一条。")}</p>}
                  {data.sops.length > 0 && filteredSops.length === 0 && <p className="empty">{L("没有匹配的 SOP。")}</p>}
                </div>
              </section>
            ) : canvasMode === "schedule" ? (
              <section className="card" data-testid="sop-schedule">
                <div className="row sched-head">
                  <h2>{L("SOP 调度")}</h2>
                  <span className="toolbar-spacer" />
                  <div className="sched-view-switch" role="group" aria-label={L("显示模式")}>
                    <button data-testid="sched-view-single" title={L("单个")} aria-pressed={schedView === "single"}
                      className={schedView === "single" ? "on" : ""} onClick={() => setSchedView("single")}><Square size={15} /></button>
                    <button data-testid="sched-view-multiple" title={L("多个")} aria-pressed={schedView === "multiple"}
                      className={schedView === "multiple" ? "on" : ""} onClick={() => setSchedView("multiple")}><LayoutGrid size={15} /></button>
                  </div>
                </div>
                <p className="sub-row">{L("可设固定间隔、cron、定时一次或仅记日期；定时一次触发后自动清除。")}</p>
                {schedView === "single" ? (
                  singleSop ? <ul className="list">{renderScheduleSettings(singleSop)}</ul>
                    : <p className="empty">{L("请先到「已生成 SOP」选一条。")}</p>
                ) : (
                  <>
                    <div className="tool-filters">
                      <input data-testid="sched-search" value={schedQuery} onChange={(e) => setSchedQuery(e.target.value)}
                        placeholder={L("搜索 名称 / 说明…")} />
                      <ComboSelect options={SCHED_TYPE_FILTER_OPTIONS} value={schedType} onChange={setSchedType}
                        testId="sched-filter-type" triggerClassName="combo-trigger form" menuWidth={160} />
                    </div>
                    <ul className="list">
                      {filteredScheduleSops.map(renderScheduleSettings)}
                      {data.sops.length > 0 && filteredScheduleSops.length === 0 && <p className="empty">{L("没有匹配的 SOP。")}</p>}
                      {data.sops.length === 0 && <p className="empty">{L("还没有 SOP，点「新建 SOP」创建一条。")}</p>}
                    </ul>
                  </>
                )}
              </section>
            ) : selCanvasSop ? (
              (() => {
                const sop = data.sops.find((s) => s.id === selCanvasSop);
                if (!sop) return <p className="empty">{L("SOP 不存在，请到「已生成 SOP」重选。")}</p>;
                return canvasMode === "edit"
                  ? <SopEditor sop={sop} lang={lang} onSaved={refresh} />
                  : canvasMode === "lane"
                    ? <SopLaneCanvas sop={sop} steps={ganttDetail?.run.sopId === sop.id ? ganttDetail.steps : []}
                        onSelectStep={(s) => selectStep(s.id)} />
                    : <SopCanvas sop={sop} lang={lang} />;
              })()
            ) : (
              <p className="empty">{L("请先到「已生成 SOP」选一条。")}</p>
            )}
          </>
        )
      ) : tab === "tools" ? (
        <ToolsPanel onError={setErr} role={currentUser?.role ?? "agent"} canManage={canManage} />
      ) : tab === "user" ? (
        <UserPanel onError={setErr} onUserChange={setCurrentUser} />
      ) : tab === "custom" ? (
        <CustomToolsPanel onError={setErr} />
      ) : tab === "experience" && EXPERIENCE_ENABLED ? (
        <ExperiencePanel onError={setErr} />
      ) : tab === "llm" ? (
        <LlmPanel onError={setErr} onSaved={refresh} />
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
                    <p className="empty">{L("该日期范围内没有已设调度的 SOP")}</p>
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
                            <span className="sched-hint" data-testid="sched-hint">{scheduleHint(sched)}</span>
                            <span className="stage-select-wrap" onClick={(e) => e.stopPropagation()}>
                              <StageSelect
                                value={stageOf(s.id)}
                                testId="sop-stage"
                                onChange={(v) => setSopStages((prev) => ({ ...prev, [s.id]: v }))}
                              />
                            </span>
                            <div className="row actions sop-picker-actions">
                              <button className="run-primary" disabled={!!busy} onClick={(e) => { e.stopPropagation(); void runAndOpen(() => runStart(s.id, stageOf(s.id))); }}>{L("手动运行")}</button>
                              <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void runAndOpen(() => runAsAgent(s.id, stageOf(s.id))); }}>{L("以 agent 跑")}</button>
                              <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void act(L("启停"), () => sopSetEnabled(s.id, !s.enabled)); }}>
                                {s.enabled ? L("停用") : L("启用")}
                              </button>
                              {sched ? (
                                <button disabled={!!busy} onClick={(e) => { e.stopPropagation(); void act(L("停自动"), () => scheduleSet(s.id, false, 0, null)); }}>{L("停自动")}</button>
                              ) : (
                                <ComboSelect
                                  options={INTERVAL_OPTIONS}
                                  value="0"
                                  disabled={!!busy}
                                  onChange={(v) => { if (v !== "0") void act(L("设自动"), () => scheduleSet(s.id, true, Number(v), null)); }}
                                  triggerClassName="combo-trigger compact"
                                  menuWidth={160}
                                />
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
                        <span className="stage-select-wrap" onClick={(e) => e.stopPropagation()}>
                          <StageBadge value={r.mode} />
                        </span>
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
                  {ganttDetail.run.note?.includes(ERROR_NOTE_MARK) && (
                    <p className="err" data-testid="run-error">{ganttDetail.run.note}</p>
                  )}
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
                          <span className="step-brief">{stepBrief(s)}</span>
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
                        {ganttDetail.steps.some((s) => s.nodeType === "acceptance" && s.status !== "done") && (
                          <button data-testid="skip-acceptance" disabled={!!busy}
                            onClick={() => act(L("跳过验收"), async () => { await runControl(ganttDetail.run.id, "skip_step", undefined, arbNote || undefined); setGanttDetail(await runGet(ganttDetail.run.id)); })}>{L("跳过验收")}</button>
                        )}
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
                acceptance={ganttDetail?.acceptance ?? []}
                gates={ganttDetail?.gates ?? []}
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
              <label>{L("起")} <input type="date" value={historyFrom} onChange={(e) => { setHistoryFrom(e.target.value); setHistoryRange("custom"); }} /></label>
              <label>{L("止")} <input type="date" value={historyTo} onChange={(e) => { setHistoryTo(e.target.value); setHistoryRange("custom"); }} /></label>
              <label>{L("时间范围")}
                <ComboSelect options={HISTORY_RANGE_OPTIONS} value={historyRange}
                  onChange={(v) => chooseHistoryRange(v as HistoryRangePreset)} testId="history-range"
                  triggerClassName="combo-trigger compact" menuWidth={140} />
              </label>
              <label>SOP
                <ComboSelect
                  options={[{ value: "", label: ALL_LABEL }, ...data.sops.map((s) => ({ value: s.id, label: s.name, translate: false as const }))]}
                  value={historySop} onChange={setHistorySop} testId="history-sop"
                  triggerClassName="combo-trigger compact" menuWidth={220} />
              </label>
              <label>{L("状态")}
                <ComboSelect
                  options={[{ value: "", label: ALL_LABEL }, ...Object.keys(STATUS_ZH).map((k) => ({ value: k, label: statusLabel(k), translate: false as const }))]}
                  value={historyStatus} onChange={setHistoryStatus} testId="history-status"
                  triggerClassName="combo-trigger compact" menuWidth={160} />
              </label>
            </div>
            <p className="sub-row">{L("共")} {historyRuns.length} {L("条记录（按开始日期）")}</p>
            {historyRuns.length === 0 ? (
              <p className="empty">{L("没有符合条件的记录。")}</p>
            ) : (
              <ul className="list">
                {historyRuns.map((r) => (
                  <li key={r.id} data-testid="history-run" className="history-run-row">
                    <strong>{statusLabel(r.status)}</strong>
                    <span className="ver">{r.sopId}</span>
                    <span>{dayStr(r.startedAt ?? 0)}</span>
                    <button onClick={() => focusRun(r.id)}>{L("查看甘特图")}</button>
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
