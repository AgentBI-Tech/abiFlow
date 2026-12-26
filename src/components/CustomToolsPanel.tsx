import { L } from "../lib/i18n";
import { useEffect, useState } from "react";
import { Braces, Store, ListChecks, KeyRound, type LucideIcon } from "lucide-react";
import {
  builtinToolInstall,
  builtinToolRemove,
  builtinToolsInstall,
  builtinToolsUninstallAll,
  credentialList,
  credentialPeek,
  credentialRemove,
  credentialSet,
  errMessage,
  m2Import,
  m2ImportPreset,
  mcpDiscover,
  mcpImportTools,
  mcpServerAdd,
  mcpServerList,
  mcpServerRemove,
  presetConnect,
  presetList,
  secretsEnvPath,
  secretsPresent,
  toolGet,
  toolGrantSet,
  toolList,
  toolRemove,
  toolUpsert,
  type CredentialRef,
  type DiscoveredTool,
  type McpServerInfo,
  type PlatformPreset,
  type ToolRow,
} from "../lib/ipc";
import ComboSelect, { type ComboOption } from "./ComboSelect";

const DEFAULT_SCOPE = `{
  "kind": "http",
  "method": "GET",
  "url": "https://api.example.com/v1/items",
  "query": {},
  "headers": {},
  "plane": "public"
}`;

// http-sse 模板：CodeBuddy serve 的异步任务 + SSE 结果（引擎自动派生 stream_url）。
// token 不写这里，填到「密钥引用」面板的 cb_token，通过 {{cred:cb_token}} 引用。
const CODEBUDDY_SSE_SCOPE = `{
  "kind": "http-sse",
  "url": "http://127.0.0.1:8899/api/v1/runs",
  "headers": {
    "x-codebuddy-request": "1",
    "Authorization": "Bearer {{cred:cb_token}}"
  },
  "body": {
    "id": "{{arg:task_id}}",
    "type": "message",
    "payload": { "text": "{{arg:prompt}}" }
  },
  "timeout_s": 120,
  "plane": "public"
}`;

const scopePresetOptions = (): ComboOption[] => [
  { value: "http", label: L("http（单次请求-响应）") },
  { value: "http-sse", label: L("http-sse（CodeBuddy 异步任务+SSE）") },
];

const PLANE_LABEL: Record<string, string> = { public: "公开权限", content: "内容权限", cost: "进价权限", ops: "运营权限", finance: "财务权限" };
const planeLabel = (p: string) => L(PLANE_LABEL[p] ?? p);
const RISK_OPTIONS: ComboOption[] = ["low", "medium", "high"].map((v) => ({ value: v, label: v, translate: false }));
const RISK_FILTER_OPTIONS: ComboOption[] = [{ value: "", label: "全部风险" }, ...RISK_OPTIONS];
const PLANE_FILTER_OPTIONS: ComboOption[] = [{ value: "", label: "全部权限" }, ...Object.keys(PLANE_LABEL).map((p) => ({ value: p, label: PLANE_LABEL[p] }))];
const TRANSPORT_OPTIONS: ComboOption[] = [
  { value: "stdio", label: "stdio（command+args 启子进程）" },
  { value: "http", label: "http（POST 到 url）" },
];

// 顶部工具箱：五种定义工具的方式，点击切换只显示当前一页。
// 功能开关：自定义平台（粘贴 manifest 批量生成工具）暂不开放，等有真实需求时改成 true 即可恢复，无需改其它代码。
const CUSTOM_PLATFORM_ENABLED = false;

const TOOLBOX: { key: string; label: string; desc: string; icon: LucideIcon }[] = [
  { key: "http", label: "HTTP 工具", desc: "手填 scope JSON", icon: Braces },
  { key: "connect", label: "连接平台", desc: "预设 / MCP / 自动导入授权", icon: Store },
  { key: "registered", label: "已注册工具", desc: "查看与删除", icon: ListChecks },
  { key: "secret", label: "密钥引用", desc: "keystore 凭据", icon: KeyRound },
];

export default function CustomToolsPanel({ onError }: { onError: (s: string) => void }) {
  const [activeTab, setActiveTab] = useState("http");
  const [busy, setBusy] = useState("");
  // 连接流程的就地成功提示（错误仍走顶部 onError 红条）：带明确下一步与跳转按钮。
  const [notice, setNotice] = useState("");
  // 手填 HTTP 工具
  const [tools, setTools] = useState<ToolRow[]>([]);
  const [id, setId] = useState("my:tool");
  const [title, setTitle] = useState(L("我的 HTTP 工具"));
  const [description, setDescription] = useState("");
  const [outputText, setOutputText] = useState("");
  const [risk, setRisk] = useState("low");
  const [scopeText, setScopeText] = useState(DEFAULT_SCOPE);
  const [scopePreset, setScopePreset] = useState("http");
  const [editingId, setEditingId] = useState(""); // 非空=编辑模式：保存走原 id 覆盖
  // 已注册页：搜索 + 面/风险筛选
  const [toolSearch, setToolSearch] = useState("");
  const [filterPlane, setFilterPlane] = useState("");
  const [filterRisk, setFilterRisk] = useState("");
  // 密钥重填：当前正在重填的 ref_id + 新值
  const [refillRef, setRefillRef] = useState("");
  const [refillValue, setRefillValue] = useState("");
  // 待删除确认的工具（非空=弹出确认对话框）
  const [pendingDelete, setPendingDelete] = useState<ToolRow | null>(null);
  // MCP server + 工具发现
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [newSrv, setNewSrv] = useState<McpServerInfo>({ id: "", command: "", args: [], note: "", transport: "stdio", url: "", env: [] });
  const [secretsPath, setSecretsPath] = useState("");
  const [discoverFor, setDiscoverFor] = useState("");
  const [discovered, setDiscovered] = useState<DiscoveredTool[]>([]);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  // 平台预设 + REST 桥
  const [presets, setPresets] = useState<PlatformPreset[]>([]);
  // 连接平台：6 个并列入口共用一个当前态（preset id / "builtin" / "custom" / "manual"）
  const [activeEntry, setActiveEntry] = useState("manual");
  // 发现面板：描述折叠、非密钥配置回显
  const [expandedTool, setExpandedTool] = useState("");
  const [peeked, setPeeked] = useState<Record<string, string>>({});
  const [secretPresent, setSecretPresent] = useState<string[]>([]);
  // 右栏两类内容切换：已连接的 server / 重新连接的配置；默认看已连接
  const [detailTab, setDetailTab] = useState<"connected" | "config">("config");
  const [justImported, setJustImported] = useState<string[]>([]);
  const [toolPage, setToolPage] = useState(1);
  const [presetCreds, setPresetCreds] = useState<Record<string, string>>({});
  const [customManifest, setCustomManifest] = useState("");
  // 密钥引用（值只进 keystore，不落库）
  const [creds, setCreds] = useState<CredentialRef[]>([]);
  const [newRef, setNewRef] = useState("");
  const [newProvider, setNewProvider] = useState("");
  const [newValue, setNewValue] = useState("");

  const load = async () => {
    try {
      const [t, s, sp, ps, c] = await Promise.all([
        toolList("agent", "build"), mcpServerList(), secretsEnvPath(), presetList(), credentialList(),
      ]);
      setTools(t); setServers(s); setSecretsPath(sp); setPresets(ps); setCreds(c);
      // 只回显非密钥配置（店铺域名/URL），secret 永不读取到前端
      const nonSecret = ps.flatMap((p) => p.credentials.filter((c) => c.type !== "secret").map((c) => c.name));
      const pv = nonSecret.length ? await credentialPeek(nonSecret) : [];
      setPeeked(Object.fromEntries(pv.map((x) => [x.refId, x.value])));
      // 密钥只查「是否已存」，不取值；预设凭据写进 secrets.env，不在 keystore
      const envNames = [...new Set(s.flatMap((srv) => srv.env ?? []))];
      setSecretPresent(envNames.length ? await secretsPresent(envNames) : []);
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line */ }, []);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try { await fn(); await load(); } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  // 新建或编辑工具：同 id 再 upsert 即覆盖；保存后默认给三阶段对应 plane 授权。
  const saveTool = () => act(editingId ? L("保存修改") : L("保存工具"), async () => {
    setNotice(""); onError("");
    const scope = JSON.parse(scopeText);
    scope.output_fields = outputText.split("\n").map((s) => s.trim()).filter(Boolean).map((line) => {
      const i = line.indexOf(":");
      return i < 0
        ? { path: line, note: "" }
        : { path: line.slice(0, i).trim(), note: line.slice(i + 1).trim() };
    }).filter((f: { path: string }) => f.path);
    await toolUpsert({
      id, title, risk, description,
      server: scope.kind === "http" || scope.kind === "http-sse" ? "http" : "builtin",
      command: scope.method ?? "GET",
      scope, enabled: true,
    });
    for (const m of ["plan", "build", "review"]) {
      await toolGrantSet(id, m, true, [scope.plane ?? "public"]);
    }
    setEditingId("");
    setNotice(L("已保存工具 {id}，并已授权三阶段（public 面），现在即可在 SOP 中调用。").replace("{id}", id));
  });

  // 点「修改」读回完整定义回填表单，并切到 HTTP 页。
  const startEdit = async (toolId: string) => {
    try {
      const d = await toolGet(toolId);
      setEditingId(d.id);
      setId(d.id); setTitle(d.title); setRisk(d.risk); setDescription(d.description);
      const fields = (Array.isArray(d.scope.output_fields) ? d.scope.output_fields : []) as { path?: string; note?: string }[];
      setOutputText(fields.map((f) => f.path ? `${f.path}${f.note ? ": " + f.note : ""}` : "").filter(Boolean).join("\n"));
      setScopeText(JSON.stringify(d.scope, null, 2));
      setActiveTab("http");
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  const cancelEdit = () => {
    setEditingId(""); setId("my:tool"); setTitle(L("我的 HTTP 工具"));
    setDescription(""); setOutputText(""); setRisk("low"); setScopeText(DEFAULT_SCOPE);
  };

  // 密钥重填：同 ref_id 再 set 即覆盖值（原 provider 保留，传空串沿用）。
  const refillSecret = () => act(L("重填"), async () => {
    if (!refillValue) { onError(L("请输入新值")); return; }
    await credentialSet(refillRef, "", null, refillValue);
    setRefillRef(""); setRefillValue("");
  });

  // 已注册页过滤：按 id/标题/说明 搜索 + 面/风险精确筛选。
  const filteredTools = tools.filter((t) => {
    const q = toolSearch.trim().toLowerCase();
    const hitQ = !q || [t.id, t.title, t.description].some((v) => (v ?? "").toLowerCase().includes(q));
    const hitPlane = !filterPlane || t.plane === filterPlane;
    const hitRisk = !filterRisk || t.risk === filterRisk;
    return hitQ && hitPlane && hitRisk;
  });

  // 导入即三阶段全授权（public 面，与手工 HTTP 工具一致）；用户可在授权页自行收紧。
  const grantAll = async (ids: string[]) => {
    for (const tid of ids) {
      for (const m of ["plan", "build", "review"]) {
        await toolGrantSet(tid, m, true, ["public"]);
      }
    }
  };

  // 手动连接入口的 server 列表 = 非预设 server；与当前选中入口无关，
  // 保证入口状态点与「已连接」tab 内容始终一致（切换入口不会跳动）。
  const visibleServers = servers.filter((s) => !presets.some((p) => p.id === s.id));

  // 凭据展示：非密钥项回显真值，密钥项只显示 *******（值不读进前端）
  const secretRefs = new Set(presets.flatMap((p) => p.credentials.filter((c) => c.type === "secret").map((c) => c.name)));
  const credLabel = (name: string) =>
    presets.flatMap((p) => p.credentials).find((c) => c.name === name)?.label || name;

  // 左栏入口的一句话说明（静态键，便于 i18n 检查）
  const entryNote = (p: PlatformPreset) => {
    switch (p.category) {
      case "ecommerce": return L("电商独立站");
      case "analytics": return L("数据分析");
      case "local": return L("本地工具");
      default: return L("其他");
    }
  };
  // 入口第三行：彩色圆点 + 状态文字（on 为绿色）
  const statusLine = (on: boolean, onText: string, offText: string) => (
    <span className={"entry-status" + (on ? " on" : "")}><i />{on ? onText : offText}</span>
  );

  // 入口是否已配置：内置工具看是否已装 builtin:*；MCP 类看 server 配置；REST 桥看是否已生成工具。
  const presetConnected = (p: PlatformPreset) => {
    if (p.kind === "builtin-bundle") return tools.some((t) => t.id.startsWith("builtin:"));
    return servers.some((s) => s.id === p.id) ||
      (p.kind === "rest-bridge" && tools.some((t) => t.id.startsWith(p.id + "::")));
  };

  // 平台预设：连接 → 自动发现/生成 → 导入即用。成功消息走面板内 notice，错误仍走顶部红条。
  const connectPreset = async (p: PlatformPreset) => {
    // 空值交给后端沿用已存凭据（并校验是否真的存过），前端只传用户输入
    const creds = p.credentials.map((c) => ({ name: c.name, value: (presetCreds[c.name] ?? "").trim() }));
    setBusy(`preset:${p.id}`); setNotice(""); onError("");
    try {
      if (p.kind === "rest-bridge" && p.manifest) {
        const ids = await m2ImportPreset(p.manifest as Record<string, unknown>, creds);
        await grantAll(ids);
        setNotice(L("已连接") + " " + p.name + L("，生成 ") + ids.length + L(" 个工具并默认授权。下一步：在 SOP 里调用，或到授权页调整权限。"));
      } else {
        const sid = await presetConnect({
          id: p.id, command: p.command ?? "", args: p.args ?? [], note: p.notes,
          transport: p.transport ?? "stdio", url: "", env: p.credentials.map((c) => c.name),
        }, creds);
        setServers(await mcpServerList());
        // 连接后自动发现，省掉用户手动点「发现/刷新工具」这一步
        const ts = await mcpDiscover(sid);
        setDiscovered(ts);
        setSelectedTools([]);
        setToolPage(1);
        setNotice(p.name + L("：凭据已生效。发现 ") + ts.length + L(" 个工具，可在「已连接」点「工具列表」查看并勾选导入。"));
      }
      // 连好后回到该入口的「已连接」视图（工具列表默认收起，用户点「工具列表」再看）
      setActiveEntry(p.id); setDetailTab("connected"); setPresetCreds({});
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  // 自定义平台：直接粘贴完整 manifest 批量生成工具。
  const importCustom = async () => {
    let manifest: Record<string, unknown>;
    try { manifest = JSON.parse(customManifest); }
    catch { onError(L("manifest JSON 解析失败")); return; }
    setBusy("m2-custom");
    try {
      const ids = await m2Import(manifest);
      onError(L("已生成") + " " + ids.length + " " + L("个工具（默认不授权）"));
      setCustomManifest("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  // 内置工具：一键安装 filesystem / shell / browser。
  const installBuiltin = async () => {
    setBusy("install-builtin");
    try {
      const ids = await builtinToolsInstall();
      await load(); // 刷新工具列表，让磁贴标记与单项状态立即生效
      setNotice(L("已安装") + " " + ids.length + " " + L("个内置工具：") + ids.join("、"));
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  // 内置工具：单项安装/卸载、全部卸载
  const toggleBuiltin = async (id: string, on: boolean) => {
    setBusy(`builtin:${id}`);
    try {
      if (on) await builtinToolRemove(id); else await builtinToolInstall(id);
      await load();
      setNotice((on ? L("已卸载") : L("已安装")) + " " + id);
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const uninstallAllBuiltin = async () => {
    setBusy("builtin-uninstall-all");
    try {
      const n = await builtinToolsUninstallAll();
      await load();
      setNotice(L("已卸载") + " " + n + " " + L("个内置工具"));
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  // 发现工具：单条渲染（只读/写入分组共用）
  const renderDiscoveredTool = (t: DiscoveredTool, s: McpServerInfo) => {
    const key = s.id + "::" + t.name;
    const open = expandedTool === key;
    const imported = tools.some((x) => x.id === key);
    return (
      <li key={t.name} data-testid="mcp-discovered-tool" className="stack">
        <label className="row tool-check" style={{ cursor: "pointer" }}>
          <input type="checkbox" checked={selectedTools.includes(t.name)}
            onChange={(e) => setSelectedTools(e.target.checked
              ? [...selectedTools, t.name]
              : selectedTools.filter((n) => n !== t.name))} />
          <strong>{t.name}</strong>
          {t.readOnly && <span className="pill">{L("只读")}</span>}
          {imported && <span className="pill on">{L("已导入")}</span>}
        </label>
        {t.description && (
          <>
            <p className={"sub-row" + (open ? "" : " tool-desc-clamp")}>{t.description}</p>
            {(t.description.length > 60 || t.schemaHint) && (
              <button type="button" className="tool-expand" disabled={!!busy}
                onClick={() => setExpandedTool(open ? "" : key)}>{open ? L("收起") : L("展开")}</button>
            )}
          </>
        )}
        {open && t.schemaHint && <p className="sub-row"><code>{t.schemaHint}</code></p>}
      </li>
    );
  };

  // 重新连接的凭据表单（右栏「连接配置」tab / 未连接预设直接用）
  const renderPresetForm = (p: PlatformPreset) => (
    <div className="stack connect-card" data-testid="preset-form">
      {p.trust === "community" && <p className="sub-row" style={{ color: "#b8860b" }}>{L("社区模板未做代码审计，请自行确认来源后再连接。")}</p>}
      {p.command && <p className="sub-row">{L("启动命令：")}<code>npx -y {p.args.filter((a) => a !== "-y").join(" ")}</code></p>}
      {p.credentials.map((c) => {
        const saved = !!creds.find((x) => x.refId === c.name)?.loaded || secretPresent.includes(c.name) || !!peeked[c.name];
        return (
          <label key={c.name} className="stack">
            {c.label}
            <input data-testid="preset-cred" type={c.type === "secret" ? "password" : "text"}
              value={presetCreds[c.name] ?? ""}
              placeholder={saved ? L("已保存，留空沿用") : L("请填写")}
              onChange={(e) => setPresetCreds({ ...presetCreds, [c.name]: e.target.value })} />
            <small>{c.help}{saved && " · " + L("已保存，留空沿用")}</small>
          </label>
        );
      })}
      <div className="row actions">
        <button data-testid="preset-connect" disabled={!!busy} onClick={() => void connectPreset(p)}>
          {busy === `preset:${p.id}` ? L("连接中…") : L("连接并导入工具")}
        </button>
        <button onClick={() => { setActiveEntry("manual"); setPresetCreds({}); }}>{L("取消")}</button>
      </div>
    </div>
  );

  // 已连接的 server 卡（右栏「已连接」tab / 手动入口底部列表共用）
  const renderServerCard = (s: McpServerInfo) => {
    const readTools = discovered.filter((t) => t.readOnly);
    const writeTools = discovered.filter((t) => !t.readOnly);
    const PAGE_SIZE = 8;
    const pages = Math.max(1, Math.ceil(readTools.length / PAGE_SIZE));
    const page = Math.min(toolPage, pages);
    const pageTools = readTools.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    return (
      <li key={s.id} data-testid="mcp-server-item" className={activeEntry === s.id ? "active" : ""}>
        <div className="row"><strong>{s.id}</strong><span className="ver">{s.transport === "http" ? s.url : `${s.command} ${s.args.join(" ")}`}</span><span className="pill">{s.transport ?? "stdio"}</span></div>
        {(s.env ?? []).length > 0 && (
          <div className="stack" style={{ gap: 3 }}>
            <p className="sub-row">{L("已存配置：")}</p>
            {s.env.map((name) => {
              const saved = !!creds.find((c) => c.refId === name)?.loaded || secretPresent.includes(name);
              const shown = secretRefs.has(name)
                ? (saved ? "*******" : L("未配置"))
                : (peeked[name] ?? (saved ? "*******" : L("未配置")));
              const display = name.includes("CLIENT_ID") && shown.length > 12 ? shown.slice(0, 8) + "…" : shown;
              return <p className="sub-row" key={name}>{credLabel(name)}: <code title={shown}>{display}</code></p>;
            })}
          </div>
        )}
        <div className="row actions">
          <button data-testid="mcp-discover" disabled={!!busy}
            onClick={() => {
              if (discoverFor === s.id) { setDiscoverFor(""); setDiscovered([]); setSelectedTools([]); setJustImported([]); setToolPage(1); }
              else { setToolPage(1); void discover(s.id); }
            }}>
            {busy === `discover:${s.id}` ? L("发现中…") : discoverFor === s.id ? L("收起工具列表") : L("工具列表")}
          </button>
          <button disabled={!!busy} onClick={() => void removeSrv(s.id)}>{L("删除")}</button>
        </div>
        {discoverFor === s.id && (
          <div className="stack" data-testid="mcp-discover-panel">
            {justImported.length > 0 && (
              <p className="sub-row" style={{ color: "var(--ok)" }}>{L("本次已导入")} {justImported.length} {L("个工具，列表中已标注「已导入」。")}</p>
            )}
            {discovered.length === 0 ? <p className="empty">{L("该 server 未声明任何工具。")}</p> : (
              <>
                <ul className="tool-grid-list">
                  {pageTools.map((t) => renderDiscoveredTool(t, s))}
                </ul>
                {pages > 1 && (
                  <div className="pager">
                    <button disabled={page <= 1} onClick={() => setToolPage(page - 1)}>{L("上一页")}</button>
                    <span>{page} / {pages}</span>
                    <button disabled={page >= pages} onClick={() => setToolPage(page + 1)}>{L("下一页")}</button>
                  </div>
                )}
                {writeTools.length > 0 && (
                  <details className="tool-write-group">
                    <summary>{L("写入工具")}（{writeTools.length}）· {L("需谨慎勾选")}</summary>
                    <ul className="tool-grid-list">
                      {writeTools.map((t) => renderDiscoveredTool(t, s))}
                    </ul>
                  </details>
                )}
              </>
            )}
            <div className="discover-actions">
              <button disabled={!!busy} onClick={() => setSelectedTools(discovered.filter((t) => t.readOnly).map((t) => t.name))}>{L("全选只读")}</button>
              <button disabled={!!busy} onClick={() => setSelectedTools([])}>{L("全不选")}</button>
              <button data-testid="mcp-import" disabled={!!busy} onClick={() => void importSelected(s.id)}>
                {busy === `import:${s.id}` ? L("导入中…") : L("导入选中") + `（${selectedTools.length}）`}
              </button>
              <button disabled={!!busy} onClick={() => { setDiscoverFor(""); setDiscovered([]); setSelectedTools([]); setJustImported([]); setToolPage(1); }}>{L("取消")}</button>
            </div>
          </div>
        )}
      </li>
    );
  };

  // 内置工具的安装/卸载面板（右栏「安装配置」tab）
  const renderBuiltinForm = (p: PlatformPreset) => (
    <div className="stack connect-card" data-testid="builtin-panel">
      <p className="sub-row">{L("用法：在 SOP 的「工具调用」节点选 builtin:* 工具，参数 JSON 填对应入参；filesystem 限 sandbox 目录，shell 走只读白名单。")}</p>
      <ul className="list">
        {(Array.isArray(p.manifest?.tools) ? p.manifest.tools : [] as { id: string; title: string }[]).map((t: { id: string; title: string }) => {
          const on = tools.some((x) => x.id === t.id);
          return (
            <li key={t.id}>
              <div className="row">
                <strong>{t.title}</strong> <code>{t.id}</code>
                <span className="pill">{on ? L("已安装") : L("未安装")}</span>
                <button disabled={!!busy} onClick={() => void toggleBuiltin(t.id, on)}>{on ? L("卸载") : L("安装")}</button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="row actions">
        <button data-testid="builtin-install" disabled={!!busy} onClick={() => void installBuiltin()}>
          {busy === "install-builtin" ? L("安装中…") : L("安装全部")}
        </button>
        <button data-testid="builtin-uninstall-all" disabled={!!busy} onClick={() => void uninstallAllBuiltin()}>{L("卸载全部")}</button>
      </div>
    </div>
  );

  // 右栏「已连接/已安装」tab：有 server 显示 server 卡，否则列已生成/已安装的工具
  const renderConnectedView = (p: PlatformPreset) => {
    const srv = servers.find((s) => s.id === p.id);
    if (srv) return <ul className="list">{renderServerCard(srv)}</ul>;
    if (p.kind === "builtin-bundle") {
      const installed = (p.manifest?.tools as { id: string; title: string }[] | undefined)?.filter((t) => tools.some((x) => x.id === t.id)) ?? [];
      if (!installed.length) return <p className="empty">{L("尚未安装内置工具。")}</p>;
      return (
        <ul className="list">
          {installed.map((t) => (
            <li key={t.id}>
              <div className="row"><strong>{t.title}</strong><code>{t.id}</code>
                <button disabled={!!busy} onClick={() => void toggleBuiltin(t.id, true)}>{L("卸载")}</button>
              </div>
            </li>
          ))}
        </ul>
      );
    }
    const own = tools.filter((t) => t.id.startsWith(p.id + "::"));
    if (!own.length) return <p className="empty">{L("暂无已导入的工具。")}</p>;
    return (
      <ul className="list">
        {own.map((t) => (
          <li key={t.id}>
            <div className="row"><strong>{t.title || t.id}</strong><code>{t.id}</code><span className="pill on">{L("已导入")}</span></div>
          </li>
        ))}
      </ul>
    );
  };

  const discover = async (serverId: string) => {
    setBusy(`discover:${serverId}`);
    try {
      const ts = await mcpDiscover(serverId);
      setDiscovered(ts);
      setSelectedTools([]); // 默认全不选，提供「全选只读」快捷按钮（安全优先）
      setDiscoverFor(serverId);
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };
  const importSelected = async (serverId: string) => {
    const picked = discovered.filter((t) => selectedTools.includes(t.name));
    if (!picked.length) { onError(L("请先勾选要导入的工具")); return; }
    setBusy(`import:${serverId}`);
    try {
      const ids = await mcpImportTools(serverId, picked);
      // 流程内导入即三阶段全授权（public 面，与手工 HTTP 工具一致）；用户可在授权页自行收紧。
      for (const tid of ids) {
        for (const m of ["plan", "build", "review"]) {
          await toolGrantSet(tid, m, true, ["public"]);
        }
      }
      await load(); // 刷新工具列表，让「已导入」标记立即生效
      setSelectedTools([]);
      setJustImported(ids); // 面板不关，列表上直接标出「已导入」
      setNotice(L("已导入") + " " + ids.length + " " + L("个工具，已默认授权（公开面）。要收紧或关闭，请到授权页调整；现在就能在 SOP 里用。"));
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };
  const addSrv = async () => {
    if (!newSrv.id.trim() || !newSrv.command.trim() && newSrv.transport !== "http") {
      onError(L("id 与 command 必填")); return;
    }
    setBusy("add-srv");
    try {
      setServers(await mcpServerAdd({ ...newSrv, args: newSrv.args.filter(Boolean), env: (newSrv.env ?? []).filter(Boolean) }));
      setNewSrv({ id: "", command: "", args: [], note: "", transport: "stdio", url: "", env: [] });
      setNotice(L("已添加 server。下一步：在上方列表点「发现/刷新工具」导入工具。"));
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };
  const removeSrv = async (sid: string) => {
    setBusy(`rm-${sid}`);
    try { setServers(await mcpServerRemove(sid)); onError(""); }
    catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  return (
    <div className="stack" data-testid="custom-tools-panel">
      <nav className="toolbox sop-toolbox" data-testid="toolbox" aria-label={L("工具箱")}>
        {TOOLBOX.map((t) => {
          const Icon = t.icon;
          const on = activeTab === t.key;
          return (
            <button key={t.key} data-testid={`toolbox-${t.key}`} data-active={on}
              aria-pressed={on} onClick={() => setActiveTab(t.key)} title={L(t.desc)}>
              <span className="tb-icon"><Icon size={20} strokeWidth={2} /></span>
              <span className="tb-label">{L(t.label)}</span>
            </button>
          );
        })}
      </nav>

      {activeTab === "http" && (
      <section className="card" data-testid="pane-http">
        <h2>{editingId ? L("修改工具") : L("自定义 HTTP 工具（工具即数据）")}</h2>
        {notice && <div className="notice" data-testid="http-save-notice">{notice}<button onClick={() => setActiveTab("registered")}>{L("去已注册工具")}</button></div>}
        {editingId && <p className="sub-row" style={{ color: "var(--brand-deep)" }}>{L("正在修改：")}<code>{editingId}</code></p>}
        <p className="sub-row">
          {L("改 scope 里的 url/method/query 即可指向任何服务；鉴权用")} <code>{"{{cred:ref_id}}"}</code>{L("，")}
          {L("参数用")} <code>{"{{arg:name}}"}</code>{L("。密钥只从 keystore 取，不落库不进日志。")}
        </p>
        <div className="row">
          <label>id<input value={id} disabled={!!editingId} onChange={(e) => setId(e.target.value)} /></label>
          <label>{L("名称")}<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <label>{L("风险")}
            <ComboSelect options={RISK_OPTIONS} value={risk} onChange={setRisk} triggerClassName="combo-trigger form" menuWidth={140} />
          </label>
        </div>
        <label className="stack">{L("说明（工具作用，展示用）")}
          <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={L("这个工具能做什么")} />
        </label>
        <label className="stack">{L("输出字段说明（每行一条，供 AI 生成 SOP 时引用）")}
          <textarea rows={3} value={outputText} onChange={(e) => setOutputText(e.target.value)}
            placeholder={L("形如 body.exists: bool，batch 数据是否存在")} />
        </label>
        <label className="stack">{L("scope 模板")}
          <ComboSelect options={scopePresetOptions()} value={scopePreset}
            onChange={(v) => {
              setScopePreset(v);
              setScopeText(v === "http-sse" ? CODEBUDDY_SSE_SCOPE : DEFAULT_SCOPE);
            }} triggerClassName="combo-trigger form" menuWidth={300} />
        </label>
        <label className="stack">{L("scope（JSON，含 kind/method/url/query/headers/body/plane）")}
          <textarea rows={10} value={scopeText} onChange={(e) => setScopeText(e.target.value)} />
        </label>
        {scopePreset === "http-sse" && (
          <p className="sub-row">
            {L("codebuddy serve 启动：")}<code>codebuddy --serve --port 8899 --host 127.0.0.1 --auth password --no-session-persistence</code>
            {L("；token 填到「密钥引用」面板的 cb_token（值只进 keystore），scope 里用 {{cred:cb_token}} 引用。SOP 用 mcp_tool 节点调它，后继接 human_gate 人工审核。")}
          </p>
        )}
        <div className="row actions">
          <button disabled={!!busy} onClick={saveTool}>{editingId ? L("保存修改") : L("保存工具")}</button>
          {editingId && <button disabled={!!busy} onClick={cancelEdit}>{L("取消修改")}</button>}
        </div>
      </section>
      )}

      {activeTab === "connect" && (
      <section className="card connect-section" data-testid="platform-presets">
        <h2>{L("连接平台")} <span className="count">{presets.length + 1 + (CUSTOM_PLATFORM_ENABLED ? 1 : 0)}</span></h2>
        <p className="sub-row">
          {L("选一个入口添加工具：MCP 类会连接 → 发现 → 勾选导入，内置/桥接类直接生成工具（默认公开面）。要调整权限请到授权页。")}
        </p>
        <hr className="connect-divider" />
        {notice && <div className="notice" data-testid="connect-notice">{notice}<button onClick={() => setActiveTab("registered")}>{L("去已注册工具")}</button></div>}
        <div className="connect-cols">
          <aside className="connect-entries">
            <div className="connect-entries-title">{L("入口")}</div>
            <button data-testid="manual-mcp-tile" className={"connect-entry" + (activeEntry === "manual" ? " active" : "")} disabled={!!busy}
              onClick={() => { setActiveEntry("manual"); setDetailTab("config"); setDiscoverFor(""); setDiscovered([]); setSelectedTools([]); setJustImported([]); setNotice(""); onError(""); }}>
                <strong title={L("手动连接 MCP server")}>{L("手动连接 MCP server")}</strong>
                <small title={L("自定义 stdio / HTTP server")}>{L("自定义 stdio / HTTP server")}</small>
              {statusLine(visibleServers.length > 0, L("已连接"), L("未连接"))}
            </button>
            {presets.map((p) => (
              <button key={p.id} data-testid="preset-tile" className={"connect-entry" + (activeEntry === p.id ? " active" : "")} disabled={!!busy}
                onClick={() => {
                  setNotice(""); onError("");
                  setActiveEntry(p.id); setPresetCreds({}); setDetailTab("connected");
                  setDiscoverFor(""); setDiscovered([]); setSelectedTools([]); setExpandedTool(""); setJustImported([]);
                }}>
                <strong title={p.name}>{p.name}</strong>
                <small title={entryNote(p)}>{entryNote(p)}</small>
                {statusLine(presetConnected(p),
                  p.kind === "builtin-bundle" ? L("已安装") : L("已连接"),
                  p.kind === "builtin-bundle" ? L("未安装") : L("未连接"))}
              </button>
            ))}
            {CUSTOM_PLATFORM_ENABLED && (
              <button data-testid="custom-platform-tile" className={"connect-entry" + (activeEntry === "custom" ? " active" : "")} disabled={!!busy}
                onClick={() => { setActiveEntry("custom"); setDetailTab("config"); setDiscoverFor(""); setDiscovered([]); setSelectedTools([]); setJustImported([]); setNotice(""); onError(""); }}>
                <strong title={L("自定义平台")}>{L("自定义平台")}</strong>
                <small title={L("粘贴 manifest 生成 HTTP 工具")}>{L("粘贴 manifest 生成 HTTP 工具")}</small>
                {statusLine(!!customManifest.trim(), L("已配置"), L("未配置"))}
              </button>
            )}
          </aside>
          <div className="connect-detail">
            {!activeEntry && <p className="sub-row">{L("请从左侧选一个入口开始，或点「发现/刷新工具」查看已连接 server 的工具。")}</p>}
        {presets.filter((p) => p.id === activeEntry && p.kind !== "builtin-bundle").map((p) => {
          const connected = presetConnected(p);
          return (
            <div key={p.id} className="stack">
              <div className="detail-tabs" role="tablist">
                <button type="button" className={detailTab === "connected" ? "on" : ""}
                  onClick={() => setDetailTab("connected")}>{L("已连接")}</button>
                <button type="button" className={detailTab === "config" ? "on" : ""}
                  onClick={() => setDetailTab("config")}>{L("连接配置")}</button>
              </div>
              {detailTab === "connected"
                ? (connected ? renderConnectedView(p) : <p className="empty">{L("尚未连接该平台，请到「连接配置」填写凭据。")}</p>)
                : renderPresetForm(p)}
            </div>
          );
        })}
        {activeEntry === "builtin" && presets.filter((p) => p.kind === "builtin-bundle").map((p) => (
          <div key={p.id}>{renderBuiltinForm(p)}</div>
        ))}
        {activeEntry === "custom" && CUSTOM_PLATFORM_ENABLED && (
          <div className="stack connect-card" data-testid="custom-platform-form">
            <p className="sub-row">{L("直接粘贴端点清单 JSON，生成 kind:http 工具。")}</p>
            <textarea data-testid="m2-manifest" value={customManifest} rows={6}
              onChange={(e) => setCustomManifest(e.target.value)}
              placeholder={'{"id":"my-api","base_url":"https://api.example.com/v1","auth":{"kind":"bearer","cred_ref":"MY_TOKEN"},"endpoints":[...]}'} />
            <div className="row actions"><button data-testid="m2-import" disabled={!!busy} onClick={() => void importCustom()}>{L("生成工具")}</button></div>
          </div>
        )}
        {activeEntry === "manual" && (
          <div className="stack">
            <div className="detail-tabs" role="tablist">
              <button type="button" className={detailTab === "connected" ? "on" : ""}
                onClick={() => setDetailTab("connected")}>{L("已连接")}</button>
              <button type="button" className={detailTab === "config" ? "on" : ""}
                onClick={() => setDetailTab("config")}>{L("连接配置")}</button>
            </div>
            {detailTab === "connected" ? (
              <div className="stack connect-servers" data-testid="mcp-servers">
                <ul className="list">
                  {visibleServers.map((s) => renderServerCard(s))}
                  {visibleServers.length === 0 && <li className="empty">{L("当前入口未连接 MCP server。")}</li>}
                </ul>
              </div>
            ) : (
              <div className="stack connect-card" data-testid="manual-mcp-form">
                <label className="stack">id <input value={newSrv.id} onChange={(e) => setNewSrv({ ...newSrv, id: e.target.value })} /></label>
                <label className="stack">{L("传输方式")}
                  <ComboSelect options={TRANSPORT_OPTIONS} value={newSrv.transport ?? "stdio"}
                    onChange={(v) => setNewSrv({ ...newSrv, transport: v })} triggerClassName="combo-trigger form" menuWidth={260} />
                </label>
                {newSrv.transport === "http" ? (
                  <label className="stack">url <input value={newSrv.url ?? ""} onChange={(e) => setNewSrv({ ...newSrv, url: e.target.value })} placeholder="http://127.0.0.1:8891/" /></label>
                ) : (
                  <>
                    <label className="stack">command <input value={newSrv.command} onChange={(e) => setNewSrv({ ...newSrv, command: e.target.value })} placeholder="npx / uvx / python3" /></label>
                    <label className="stack">{L("args（空格分隔）")} <input value={newSrv.args.join(" ")} onChange={(e) => setNewSrv({ ...newSrv, args: e.target.value.split(/\s+/).filter(Boolean) })} /></label>
                    <label className="stack">{L("透传 env 变量名（逗号分隔，只填名字不填值）")}
                      <input value={(newSrv.env ?? []).join(",")} onChange={(e) => setNewSrv({ ...newSrv, env: e.target.value.split(/[,，\s]+/).filter(Boolean) })} placeholder="SHOPIFY_STORE_DOMAIN,SHOPIFY_ACCESS_TOKEN" />
                    </label>
                  </>
                )}
                <label className="stack">{L("说明")} <input value={newSrv.note} onChange={(e) => setNewSrv({ ...newSrv, note: e.target.value })} /></label>
                <p className="sub-row">
                  {L("执行器会按此配置真连 MCP server（写 mcp_servers.json）。stdio 可填要透传的")}<strong>{L("环境变量名")}</strong>；
                  {L("值请自己写进 secrets.env：")}<code>{secretsPath || L("（启动后可见）")}</code>{L("（600 权限，不进配置/日志/git）。")}
                </p>
                <div className="row actions"><button disabled={!!busy} onClick={() => void addSrv()}>{L("添加")}</button></div>
              </div>
            )}
          </div>
        )}
        </div>
        </div>
      </section>
      )}

      {activeTab === "registered" && (
      <section className="card" data-testid="pane-registered">
        <h2>{L("已注册工具")} <span className="count">{filteredTools.length}/{tools.length}</span></h2>
        <div className="tool-filters">
          <input data-testid="tool-search" value={toolSearch} onChange={(e) => setToolSearch(e.target.value)}
            placeholder={L("搜索 id / 名称 / 说明…")} />
          <ComboSelect options={PLANE_FILTER_OPTIONS} value={filterPlane} onChange={setFilterPlane} testId="filter-plane" triggerClassName="combo-trigger form" menuWidth={180} />
          <ComboSelect options={RISK_FILTER_OPTIONS} value={filterRisk} onChange={setFilterRisk} testId="filter-risk" triggerClassName="combo-trigger form" menuWidth={160} />
        </div>
        <div className="tool-grid">
          {filteredTools.map((t) => (
            <div key={t.id} data-testid="custom-tool-item" className="tool-card">
              <div className="tool-card-head">
                <strong>{t.title || t.id}</strong>
                <span className={`pill ${t.risk === "high" ? "off" : ""}`}>{t.risk}</span>
              </div>
              <code className="tool-card-id">{t.id}</code>
              <p className="tool-card-desc">{t.description || L("暂无说明，点修改补充")}</p>
              <div className="tool-card-meta">
                <span className="ver">{planeLabel(t.plane)}</span>
                <span className="ver">{t.server}</span>
                {t.readOnly && <span className="pill">{L("只读")}</span>}
                {t.irreversible && <span className="pill off">{L("不可逆")}</span>}
              </div>
              <div className="row actions tool-card-actions">
                <button data-testid="tool-edit" disabled={!!busy} onClick={() => void startEdit(t.id)}>{L("修改")}</button>
                <button data-testid="tool-delete" disabled={!!busy} onClick={() => setPendingDelete(t)}>{L("删除")}</button>
              </div>
            </div>
          ))}
          {filteredTools.length === 0 && <li className="empty">{tools.length === 0 ? L("暂无工具，先自定义一个。") : L("没有匹配的工具。")}</li>}
        </div>
      </section>
      )}

      {activeTab === "secret" && (
      <section className="card" data-testid="pane-secret">
        <h2>{L("密钥引用（值只在 keystore，不落库）")}</h2>
        <p className="sub-row">{L("值只进进程内存 keystore，重启后清空；库里只存引用。")}</p>
        <div className="row">
          <input placeholder="ref_id" value={newRef} onChange={(e) => setNewRef(e.target.value)} />
          <input placeholder="provider" value={newProvider} onChange={(e) => setNewProvider(e.target.value)} />
          <input placeholder="value" type="password" value={newValue} onChange={(e) => setNewValue(e.target.value)} />
          <button disabled={!!busy} onClick={() => act(L("保存"), async () => {
            await credentialSet(newRef, newProvider || "custom", null, newValue);
            setNewRef(""); setNewProvider(""); setNewValue("");
          })}>{L("保存密钥")}</button>
        </div>
        <ul className="list">
          {creds.map((c) => (
            <li key={c.refId}>
              <div className="row">
                <strong>{c.refId}</strong><span className="ver">{c.provider}</span>
                {!c.loaded && <span className="pill off" title={L("进程重启后密钥值只在内存、已清空，需重新填入")}>{L("值未加载·需重填")}</span>}
                <button data-testid="secret-refill" disabled={!!busy} onClick={() => { setRefillRef(c.refId); setRefillValue(""); }}>
                  {L("重填")}
                </button>
                <button disabled={!!busy} onClick={() => act(L("删除"), () => credentialRemove(c.refId))}>{L("删除")}</button>
              </div>
              <div className="row sub-row"><span>storage_key: {c.storageKey}</span></div>
              {refillRef === c.refId && (
                <div className="row secret-refill" data-testid="secret-refill-form">
                  <input type="password" data-testid="secret-refill-value" value={refillValue}
                    onChange={(e) => setRefillValue(e.target.value)} placeholder={L("输入新值（覆盖原值）")}
                    onKeyDown={(e) => { if (e.key === "Enter") void refillSecret(); }} />
                  <button disabled={!!busy} onClick={() => void refillSecret()}>{L("确认重填")}</button>
                  <button disabled={!!busy} onClick={() => { setRefillRef(""); setRefillValue(""); }}>{L("取消")}</button>
                </div>
              )}
            </li>
          ))}
          {creds.length === 0 && <li className="empty">{L("暂无密钥引用。")}</li>}
        </ul>
      </section>
      )}

      {pendingDelete && (
        <div className="confirm-overlay" data-testid="delete-confirm-overlay" onClick={() => setPendingDelete(null)}>
          <div className="confirm-dialog danger" data-testid="delete-confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h2>{L("删除工具")}</h2>
            <p>{L("删除后不可恢复。确定要删除这个工具吗？")}</p>
            <p className="confirm-target"><code>{pendingDelete.id}</code> — {pendingDelete.title || pendingDelete.description || L("无说明")}</p>
            <div className="row actions">
              <button className="danger" data-testid="confirm-delete" disabled={!!busy} onClick={() => {
                const id = pendingDelete.id;
                setPendingDelete(null);
                void act(L("删除"), () => toolRemove(id));
              }}>{busy ? L("删除中…") : L("确认删除")}</button>
              <button data-testid="cancel-delete" onClick={() => setPendingDelete(null)}>{L("取消")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
