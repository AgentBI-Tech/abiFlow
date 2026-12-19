import { L } from "../lib/i18n";
import { useEffect, useState } from "react";
import { Braces, Store, Server, ListChecks, KeyRound, type LucideIcon } from "lucide-react";
import {
  builtinToolsInstall,
  credentialList,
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
const TOOLBOX: { key: string; label: string; desc: string; icon: LucideIcon }[] = [
  { key: "http", label: "HTTP 工具", desc: "手填 scope JSON", icon: Braces },
  { key: "preset", label: "平台预设", desc: "选平台一键连接", icon: Store },
  { key: "mcp", label: "MCP 服务", desc: "server 发现与导入", icon: Server },
  { key: "registered", label: "已注册工具", desc: "查看与删除", icon: ListChecks },
  { key: "secret", label: "密钥引用", desc: "keystore 凭据", icon: KeyRound },
];

export default function CustomToolsPanel({ onError }: { onError: (s: string) => void }) {
  const [activeTab, setActiveTab] = useState("http");
  const [busy, setBusy] = useState("");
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
  const [activePreset, setActivePreset] = useState("");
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

  // 平台预设：MCP 预设写凭据并热生效；rest-bridge 预设生成 kind:http 工具（值进 keystore）。
  const connectPreset = async (p: PlatformPreset) => {
    const creds = p.credentials.map((c) => ({ name: c.name, value: (presetCreds[c.name] ?? "").trim() }));
    const missing = creds.filter((c) => !c.value);
    if (missing.length) { onError(L("请填写：") + missing.map((c) => c.name).join(", ")); return; }
    setBusy(`preset:${p.id}`);
    try {
      if (p.kind === "rest-bridge" && p.manifest) {
        const ids = await m2ImportPreset(p.manifest as Record<string, unknown>, creds);
        onError(L("已为") + " " + p.name + " " + L("生成") + " " + ids.length + " " + L("个工具（默认不授权，请到工具面板逐条授权；凭据已即时生效）"));
      } else {
        const sid = await presetConnect({
          id: p.id, command: p.command ?? "", args: p.args ?? [], note: p.notes,
          transport: p.transport ?? "stdio", url: "", env: p.credentials.map((c) => c.name),
        }, creds);
        setServers(await mcpServerList());
        onError(L("已连接") + " " + p.name + "（server " + sid + "，" + L("凭据已即时生效、无需重启") + "）");
      }
      setActivePreset(""); setPresetCreds({});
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
      onError(L("已安装") + " " + ids.length + " " + L("个内置工具：") + ids.join("、"));
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const discover = async (serverId: string) => {
    setBusy(`discover:${serverId}`);
    try {
      const ts = await mcpDiscover(serverId);
      setDiscovered(ts);
      setSelectedTools(ts.map((t) => t.name)); // 默认全选，用户可取消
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
      setDiscoverFor(""); setDiscovered([]); setSelectedTools([]);
      onError(L("已导入") + " " + ids.length + " " + L("个工具（默认不授权，请到工具面板逐条授权）"));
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
      <nav className="toolbox" data-testid="toolbox" aria-label={L("工具箱")}>
        {TOOLBOX.map((t) => {
          const Icon = t.icon;
          const on = activeTab === t.key;
          return (
            <button key={t.key} data-testid={`toolbox-${t.key}`} data-active={on}
              aria-pressed={on} onClick={() => setActiveTab(t.key)}>
              <span className="tb-icon"><Icon size={20} strokeWidth={2} /></span>
              <span className="tb-label">{L(t.label)}</span>
              <span className="tb-desc">{L(t.desc)}</span>
            </button>
          );
        })}
      </nav>

      {activeTab === "http" && (
      <section className="card" data-testid="pane-http">
        <h2>{editingId ? L("修改工具") : L("自定义 HTTP 工具（工具即数据）")}</h2>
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

      {activeTab === "preset" && (
      <section className="card" data-testid="platform-presets">
        <h2>{L("平台预设")} <span className="count">{presets.length}</span></h2>
        <p className="sub-row">
          {L("选平台 → 填凭据 → 连接。凭据写入 secrets.env 并")}<strong>{L("即时生效（无需重启）")}</strong>{L("；导入工具默认不授权，请到工具面板逐条开。")}
        </p>
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          {presets.map((p) => (
            <button key={p.id} data-testid="preset-tile" disabled={!!busy}
              onClick={() => { setActivePreset(p.id); setPresetCreds({}); onError(""); }}>
              {p.name} <small>[{p.trust === "official" ? L("官方") : p.trust === "community" ? L("社区·未审计") : L("自建")}]</small>
            </button>
          ))}
        </div>
        {presets.filter((p) => p.id === activePreset).map((p) => (
          <div key={p.id} className="stack" data-testid="preset-form" style={{ marginTop: 12, border: "1px solid var(--border, #ccc)", padding: 12 }}>
            <p className="sub-row">{p.notes} {p.homepage && <a href={p.homepage} target="_blank" rel="noreferrer">{L("来源")}</a>}</p>
            {p.trust === "community" && <p className="sub-row" style={{ color: "#b8860b" }}>{L("社区模板未做代码审计，请自行确认来源后再连接。")}</p>}
            {p.command && <p className="sub-row">{L("启动命令：")}<code>npx -y {p.args.filter((a) => a !== "-y").join(" ")}</code></p>}
            {p.credentials.map((c) => (
              <label key={c.name} className="stack">
                {c.label}
                <input data-testid="preset-cred" type={c.type === "secret" ? "password" : "text"}
                  value={presetCreds[c.name] ?? ""}
                  placeholder={c.name}
                  onChange={(e) => setPresetCreds({ ...presetCreds, [c.name]: e.target.value })} />
                <small>{c.help}</small>
              </label>
            ))}
            <div className="row actions">
              <button data-testid="preset-connect" disabled={!!busy} onClick={() => void connectPreset(p)}>
                {busy === `preset:${p.id}` ? L("连接中…") : L("连接并导入工具")}
              </button>
              <button onClick={() => { setActivePreset(""); setPresetCreds({}); }}>{L("取消")}</button>
            </div>
          </div>
        ))}
        <details style={{ marginTop: 12 }} data-testid="m2-custom">
          <summary>{L("自定义平台：直接粘贴端点清单 JSON（高级）")}</summary>
          <textarea data-testid="m2-manifest" value={customManifest} rows={6}
            onChange={(e) => setCustomManifest(e.target.value)}
            placeholder={'{"id":"my-api","base_url":"https://api.example.com/v1","auth":{"kind":"bearer","cred_ref":"MY_TOKEN"},"endpoints":[...]}'} />
          <div className="row actions"><button data-testid="m2-import" disabled={!!busy} onClick={() => void importCustom()}>{L("生成工具")}</button></div>
        </details>
      </section>
      )}

      {activeTab === "mcp" && (
      <section className="card" data-testid="mcp-servers">
        <h2>{L("MCP server 配置")} <span className="count">{servers.length}</span></h2>
        <div className="row actions">
          <button data-testid="builtin-tools-install" disabled={!!busy} onClick={() => void installBuiltin()}>
            {busy === "install-builtin" ? L("安装中…") : L("安装内置工具（filesystem / shell / browser）")}
          </button>
        </div>
        <p className="sub-row">
          {L("内置 server 无需手工配置 mcp_servers.json；filesystem 限 sandbox 目录、shell 走只读白名单，")}
          {L("browser 遇登录/验证码插人工门转人工（不绕过）。")}
        </p>
        <p className="sub-row">
          {L("执行器会按此配置真连 MCP server（写 mcp_servers.json）。stdio 可填要透传的")}<strong>{L("环境变量名")}</strong>；
          {L("值请自己写进 secrets.env：")}<code>{secretsPath || L("（启动后可见）")}</code>{L("（600 权限，不进配置/日志/git）。")}
        </p>
        <ul className="list">
          {servers.map((s) => (
            <li key={s.id} data-testid="mcp-server-item">
              <div className="row"><strong>{s.id}</strong><span className="ver">{s.transport === "http" ? s.url : `${s.command} ${s.args.join(" ")}`}</span><span className="pill">{s.transport ?? "stdio"}</span></div>
              {(s.env ?? []).length > 0 && <p className="sub-row">{L("透传 env 名：")}{s.env.join("、")}</p>}
              {s.note && <p className="sub-row">{s.note}</p>}
              <div className="row actions">
                <button data-testid="mcp-discover" disabled={!!busy} onClick={() => void discover(s.id)}>
                  {busy === `discover:${s.id}` ? L("发现中…") : L("发现/刷新工具")}
                </button>
                <button disabled={!!busy} onClick={() => void removeSrv(s.id)}>{L("删除")}</button>
              </div>
              {discoverFor === s.id && (
                <div className="stack" data-testid="mcp-discover-panel">
                  <p className="sub-row">
                    {L("发现")} {discovered.length} {L("个工具（只读取工具清单，不调用）。导入后 id 为")} <code>{s.id}::{L("工具名")}</code>{L("，")}
                    {L("默认低风险、启用但不授权，请到工具面板逐条授权。再次发现并导入同 id 工具即刷新其描述/配置。")}
                  </p>
                  {discovered.length === 0 ? <p className="empty">{L("该 server 未声明任何工具。")}</p> : (
                    <ul className="list">
                      {discovered.map((t) => (
                        <li key={t.name} data-testid="mcp-discovered-tool">
                          <label className="stack">
                            <span className="row">
                              <input type="checkbox" checked={selectedTools.includes(t.name)}
                                onChange={(e) => setSelectedTools(e.target.checked
                                  ? [...selectedTools, t.name]
                                  : selectedTools.filter((n) => n !== t.name))} />
                              <strong>{t.name}</strong>
                              {t.readOnly && <span className="pill">{L("只读")}</span>}
                            </span>
                            {t.description && <p className="sub-row">{t.description}</p>}
                            {t.schemaHint && <p className="sub-row"><code>{t.schemaHint}</code></p>}
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="row actions">
                    <button data-testid="mcp-import" disabled={!!busy} onClick={() => void importSelected(s.id)}>
                      {busy === `import:${s.id}` ? L("导入中…") : L("导入选中") + `（${selectedTools.length}）`}
                    </button>
                    <button disabled={!!busy} onClick={() => { setDiscoverFor(""); setDiscovered([]); setSelectedTools([]); }}>{L("取消")}</button>
                  </div>
                </div>
              )}
            </li>
          ))}
          {servers.length === 0 && <li className="empty">{L("暂无 MCP server 配置。")}</li>}
        </ul>
        <div className="stack">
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
          <div className="row actions"><button disabled={!!busy} onClick={() => void addSrv()}>{L("添加")}</button></div>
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
