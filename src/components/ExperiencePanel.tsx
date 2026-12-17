import { L } from "../lib/i18n";
import { useEffect, useState } from "react";
import { Camera, Layers, Pencil, TrendingUp, Scale, BarChart3, ArrowRight, type LucideIcon } from "lucide-react";
import {
  correctionAdd,
  delegationDemoInstall,
  errMessage,
  ownerDecisionList,
  reportGet,
  runGet,
  templateCreate,
  templateExport,
  templateImport,
  templateList,
  templateParams,
  templateReuse,
  upgradeApprove,
  upgradeCandidateList,
  runList,
  type EfficiencyReport,
  type OwnerDecisionRow,
  type RunDetail,
  type RunRow,
  type TemplateRow,
  type UpgradeCandidate,
} from "../lib/ipc";
import ComboSelect from "./ComboSelect";

const SELECT_DONE_RUN_LABEL = "选一条已完成的运行";
const SELECT_RUN_LABEL = "选一条运行";
const SELECT_STEP_LABEL = "选 human-owned 步骤";

function bytesToBase64(bytes: number[]): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function base64ToBytes(b64: string): number[] {
  const s = atob(b64.trim());
  return Array.from(s, (c) => c.charCodeAt(0));
}

// 经验沉淀主线：两条线、六个步骤，点步骤滚动定位到对应区块。中文进字典（动态 L 源串）。
type FlowStep = { id: string; label: string; icon: LucideIcon };
const FLOW_LINES: { key: string; label: string; color: string; steps: FlowStep[] }[] = [
  { key: "reuse", label: "经验复用", color: "#2563eb", steps: [
    { id: "xp-capture", label: "捕获模板", icon: Camera },
    { id: "xp-templates", label: "模板库·复用", icon: Layers },
  ] },
  { key: "delegate", label: "放权学习", color: "#0d9488", steps: [
    { id: "xp-correction", label: "记录修正", icon: Pencil },
    { id: "xp-candidates", label: "升级候选", icon: TrendingUp },
    { id: "xp-decisions", label: "放权决策", icon: Scale },
    { id: "xp-report", label: "效率报表", icon: BarChart3 },
  ] },
];

export default function ExperiencePanel({ onError }: { onError: (s: string) => void }) {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [candidates, setCandidates] = useState<UpgradeCandidate[]>([]);
  const [report, setReport] = useState<EfficiencyReport | null>(null);
  const [decisions, setDecisions] = useState<OwnerDecisionRow[]>([]);
  const [selRun, setSelRun] = useState("");
  const [tplName, setTplName] = useState("");
  const [importText, setImportText] = useState("");
  const [busy, setBusy] = useState("");
  // 人工修正录入：选运行 → 选 human-owned 的可放权步骤 → 填原输出/修正后 → 记录。
  const [corrRun, setCorrRun] = useState("");
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [corrStep, setCorrStep] = useState("");
  const [corrOriginal, setCorrOriginal] = useState("{}");
  const [corrCorrected, setCorrCorrected] = useState("{}");
  const [corrNote, setCorrNote] = useState("");
  // 模板换参复用：选中模板 → 拉它的 {{param:*}} → 填值 → 生成新 SOP。
  const [reuseTpl, setReuseTpl] = useState("");
  const [reuseNames, setReuseNames] = useState<string[]>([]);
  const [reuseValues, setReuseValues] = useState<Record<string, string>>({});
  const [reuseName, setReuseName] = useState("");
  const [activeFlow, setActiveFlow] = useState("");
  const gotoFlow = (id: string) => {
    setActiveFlow(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const load = async () => {
    try {
      const [t, r, c, p, d] = await Promise.all([
        templateList(), runList(undefined, undefined, 20),
        upgradeCandidateList(), reportGet(), ownerDecisionList(),
      ]);
      setTemplates(t); setRuns(r); setCandidates(c); setReport(p); setDecisions(d); onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line */ }, []);

  // 选中运行后拉取其步骤，供修正录入选择。
  useEffect(() => {
    if (!corrRun) { setDetail(null); setCorrStep(""); return; }
    let alive = true;
    void runGet(corrRun)
      .then((d) => { if (alive) { setDetail(d); setCorrStep(""); } })
      .catch((e) => onError(errMessage(e)));
    return () => { alive = false; };
    /* eslint-disable-next-line */
  }, [corrRun]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try { await fn(); await load(); } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  async function openReuse(id: string) {
    setBusy(L("取参数"));
    try {
      const names = await templateParams(id);
      setReuseTpl(id);
      setReuseNames(names);
      setReuseValues({});
      setReuseName("");
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  }

  const doneRuns = runs.filter((r) => r.status === "done");

  return (
    <div className="stack">
      <section className="card flow-bar" data-testid="flow-bar">
        <h2>{L("使用流程")}</h2>
        <p className="sub-row">{L("两条主线：把跑通的 SOP 沉淀为模板复用；把人的修正逐步变成 Agent 的自主能力。点步骤跳到对应区块。")}</p>
        {FLOW_LINES.map((line) => (
          <div className="flow-line" key={line.key} style={{ ["--flow-color" as string]: line.color }}>
            <span className="flow-line-label">{L(line.label)}</span>
            <div className="flow-steps">
              {line.steps.map((s, i) => {
                const Icon = s.icon;
                return (
                  <span className="flow-step-wrap" key={s.id}>
                    <button className={`flow-step${activeFlow === s.id ? " on" : ""}`} data-testid={`flow-step-${s.id}`}
                      onClick={() => gotoFlow(s.id)}>
                      <Icon size={16} strokeWidth={2} />{L(s.label)}
                    </button>
                    {i < line.steps.length - 1 && <ArrowRight size={16} className="flow-arrow" />}
                  </span>
                );
              })}
            </div>
          </div>
        ))}
      </section>

      <div className="flow-group" data-testid="group-reuse">
        <h2 className="flow-group-title" style={{ color: "#2563eb" }}>{L("经验复用")}</h2>
        <section className="card" id="xp-capture">
        <h2>{L("从运行捕获经验模板")}</h2>
        <p className="sub-row">{L("仅「实测通过（verdict=通过）」的运行捕获的模板 validated=1，才可导入复用。")}</p>
        <div className="row">
          <ComboSelect
            options={[{ value: "", label: SELECT_DONE_RUN_LABEL }, ...doneRuns.map((r) => ({ value: r.id, label: `${r.id} · ${r.verdict ?? "—"}`, translate: false as const }))]}
            value={selRun}
            onChange={setSelRun}
            triggerClassName="combo-trigger form"
            menuWidth={280}
          />
          <input placeholder={L("模板名")} value={tplName} onChange={(e) => setTplName(e.target.value)} />
          <button disabled={!!busy || !selRun || !tplName} onClick={() => act(L("捕获"), () =>
            templateCreate(selRun, tplName, null))}>{L("捕获为模板")}</button>
        </div>
      </section>

      <section className="card" id="xp-templates">
        <h2>{L("模板库")} <span className="count">{templates.length}</span></h2>
        <ul className="list">
          {templates.map((t) => (
            <li key={t.id} data-testid="template-item">
              <div className="row">
                <strong>{t.name}</strong>
                <span className={`pill ${t.validated ? "on" : "off"}`}>
                  {t.validated ? L("实测通过") : L("未验证")}
                </span>
                <span className="ver">{t.sourceShop ?? L("无来源店")}</span>
              </div>
              <div className="row actions">
                <button disabled={!!busy} onClick={() => act(L("导出"), async () => {
                  const bytes = await templateExport(t.id);
                  setImportText(bytesToBase64(bytes));
                })}>{L("导出(base64)")}</button>
                <button disabled={!!busy || !t.validated} onClick={() => openReuse(t.id)}>
                  {L("换参复用")}{t.validated ? "" : L("（未验证不可用）")}
                </button>
              </div>
            </li>
          ))}
          {templates.length === 0 && <li className="empty">{L("暂无模板。")}</li>}
        </ul>
        {reuseTpl && (
          <div className="reuse-form" data-testid="template-reuse-form">
            <p className="sub-row">{L("换参复用：只替换模板里的")} <code>{'{{param:name}}'}</code> {L("占位符，流程结构不变。新 SOP 的触发/风险/归属取默认值，请到看板复核。")}</p>
            <div className="row">
              <input className="wide" placeholder={L("新 SOP 名称")} value={reuseName} onChange={(e) => setReuseName(e.target.value)} />
            </div>
            {reuseNames.length === 0 ? (
              <p className="sub-row">{L("该模板没有可换参数（直接整流程复用）。")}</p>
            ) : reuseNames.map((name) => (
              <div className="row" key={name} style={{ marginTop: 6 }}>
                <label style={{ minWidth: 140 }}>{name}</label>
                <input className="wide" placeholder={L("输入") + " " + name} value={reuseValues[name] ?? ""}
                  onChange={(e) => setReuseValues((v) => ({ ...v, [name]: e.target.value }))} />
              </div>
            ))}
            <div className="row" style={{ marginTop: 10 }}>
              <button disabled={!!busy || !reuseName.trim() || reuseNames.some((n) => !(reuseValues[n] ?? "").trim())}
                onClick={() => act(L("复用"), async () => {
                  const params: Record<string, string> = {};
                  for (const n of reuseNames) params[n] = reuseValues[n] ?? "";
                  await templateReuse(reuseTpl, reuseName.trim(), params);
                  setReuseTpl(""); setReuseNames([]); setReuseValues({}); setReuseName("");
                })}>{L("生成新 SOP")}</button>
              <button disabled={!!busy} onClick={() => { setReuseTpl(""); setReuseNames([]); setReuseValues({}); setReuseName(""); }}>{L("取消")}</button>
            </div>
          </div>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <input className="wide" placeholder={L("粘贴 zip 的 base64 导入")} value={importText}
            onChange={(e) => setImportText(e.target.value)} />
          <button disabled={!!busy || !importText} onClick={() => act(L("导入"), () =>
            templateImport(base64ToBytes(importText)))}>{L("导入模板")}</button>
        </div>
      </section>

      </div>{/* /flow-group reuse */}

      <div className="flow-group" data-testid="group-delegate">
        <h2 className="flow-group-title" style={{ color: "#0d9488" }}>{L("放权学习")}</h2>
        <section className="card" id="xp-correction">
        <h2>{L("记录人工修正")}</h2>
        <p className="sub-row">{L("对 human-owned 的 Agent 步记录「原输出 vs 修正后」；累积到阈值才会出现升级候选。结构人工门不可放权。")}</p>
        <div className="row" style={{ marginBottom: 8 }}>
          <button disabled={!!busy} onClick={() => act(L("安装演示"), () => delegationDemoInstall())}>
            {L("安装放权演示 SOP（含 1 个 human-owned Agent 步，本地 Mock）")}
          </button>
        </div>
        <div className="row">
          <ComboSelect
            options={[{ value: "", label: SELECT_RUN_LABEL }, ...runs.map((r) => ({ value: r.id, label: `${r.id} · ${r.status}`, translate: false as const }))]}
            value={corrRun}
            onChange={setCorrRun}
            triggerClassName="combo-trigger form"
            menuWidth={280}
          />
          <ComboSelect
            options={[
              { value: "", label: SELECT_STEP_LABEL },
              ...(detail?.steps ?? [])
                .filter((s) => s.owner === "human" && ["agent_step", "mcp_tool"].includes(s.nodeType))
                .map((s) => ({ value: s.id, label: `${s.nodeType} · ${s.nodeId ?? s.id}`, translate: false as const })),
            ]}
            value={corrStep}
            onChange={setCorrStep}
            disabled={!detail}
            triggerClassName="combo-trigger form"
            menuWidth={280}
          />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input className="wide" placeholder={L("原输出 JSON")} value={corrOriginal} onChange={(e) => setCorrOriginal(e.target.value)} />
          <input className="wide" placeholder={L("修正后 JSON")} value={corrCorrected} onChange={(e) => setCorrCorrected(e.target.value)} />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input className="wide" placeholder={L("备注（可选）")} value={corrNote} onChange={(e) => setCorrNote(e.target.value)} />
          <button disabled={!!busy || !corrStep || !corrOriginal.trim() || !corrCorrected.trim()}
            onClick={() => act(L("记录"), () => correctionAdd(corrStep, corrOriginal, corrCorrected, corrNote.trim() || null))}>
            {L("记录修正")}
          </button>
        </div>
      </section>

        <section className="card" id="xp-candidates">
        <h2>{L("owner 升级候选")} <span className="count">{candidates.length}</span></h2>
        <p className="sub-row">{L("人工修正累积达阈值只产生候选；确认后真正把该节点的 owner 改为 agent（SOP 版本递增），后续运行不再停人工门。资金/不可逆动作永不升级。")}</p>
        <ul className="list">
          {candidates.map((c) => (
            <li key={`${c.sopId}:${c.nodeId}`} data-testid="upgrade-candidate">
              <div className="row">
                <strong>{c.nodeType}</strong>
                <span className="ver">{c.nodeId}</span>
                <span className="pill">{c.correctionCount}/{c.threshold}</span>
                <span className={`pill ${c.eligible ? "on" : "off"}`}>{c.eligible ? L("可确认") : L("禁止升级")}</span>
              </div>
              <div className="row sub-row"><span>SOP: {c.sopId} · {c.reason}</span></div>
              {c.eligible && (
                <div className="row actions">
                  <button disabled={!!busy} onClick={() => act(L("确认"), () => upgradeApprove(c.sopId, c.nodeId, true))}>{L("确认升级")}</button>
                  <button disabled={!!busy} onClick={() => act(L("驳回"), () => upgradeApprove(c.sopId, c.nodeId, false))}>{L("驳回")}</button>
                </div>
              )}
            </li>
          ))}
          {candidates.length === 0 && <li className="empty">{L("暂无候选（修正未达阈值，或只有结构人工门）。")}</li>}
        </ul>
      </section>

        <section className="card" id="xp-decisions">
        <h2>{L("放权决策记录")} <span className="count">{decisions.length}</span></h2>
        <ul className="list">
          {decisions.map((d) => (
            <li key={d.id} data-testid="owner-decision">
              <div className="row">
                <span className={`pill ${d.decision === "approve" ? "on" : "off"}`}>
                  {d.decision === "approve" ? L("已放权") : L("已驳回")}
                </span>
                <strong>{d.nodeType} · {d.nodeId}</strong>
                <span className="ver">{d.fromOwner} → {d.toOwner}</span>
                <span className="ver">{d.correctionCount} {L("条修正")}</span>
              </div>
              <div className="row sub-row"><span>SOP: {d.sopId} {L("· 由")} {d.decidedBy} {L("决定")}</span></div>
            </li>
          ))}
          {decisions.length === 0 && <li className="empty">{L("暂无放权决策。")}</li>}
        </ul>
      </section>

        <section className="card" id="xp-report">
        <h2>{L("效率报表")}</h2>
        {!report ? <p className="empty">{L("加载中…")}</p> : (
          <dl className="info">
            <div><dt>{L("运行")}</dt><dd>{report.completedRuns} / {report.totalRuns} {L("完成")}</dd></div>
            <div><dt>{L("步骤")}</dt><dd>{report.agentDoneSteps} / {report.totalSteps} {L("由 Agent 独立完成")}</dd></div>
            <div><dt>{L("自动化率")}</dt><dd>{(report.automationRate * 100).toFixed(0)}%</dd></div>
            <div><dt>{L("人工介入")}</dt><dd>{report.humanInterventions} {L("次")}</dd></div>
            <div><dt>{L("验收轮数")}</dt><dd>{L("平均")} {report.avgAcceptanceRounds.toFixed(1)} {L("轮/运行")}</dd></div>
            <div><dt>{L("口径")}</dt><dd>{report.savedStepsNote}</dd></div>
          </dl>
        )}
        </section>
      </div>{/* /flow-group delegate */}
    </div>
  );
}
