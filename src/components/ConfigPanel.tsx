import { L } from "../lib/i18n";
// 应用配置 + MCP server 配置（§3.1 补齐 IPC）。
// 配置不含密钥值；改 LLM 配置后需重启才生效（AppLlm 在 setup 构建一次）。
// MCP server 配置会被执行器真连：stdio 可透传 env 变量名，值由用户自填 secrets.env。

import { useEffect, useState } from "react";
import {
  configGet, configSet, mcpServerList, mcpServerAdd, mcpServerRemove, secretsEnvPath,
  builtinToolsInstall, mcpDiscover, mcpImportTools,
  presetList, presetConnect, m2ImportPreset, m2Import,
  errMessage,
  type McpServerInfo, type DiscoveredTool, type PlatformPreset,
} from "../lib/ipc";
import { currentTheme, saveTheme, type Theme } from "../lib/theme";
import { applyLang, saveLang, t as tr, type Dict, type Lang } from "../lib/i18n";
import zhDict from "../i18n/zh.json";
import enDict from "../i18n/en.json";

export default function ConfigPanel({ onError, lang, onLangChange }: { onError: (s: string) => void; lang: Lang; onLangChange: (l: Lang) => void }) {
  const [cfg, setCfg] = useState<Record<string, string>>({});
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [newSrv, setNewSrv] = useState<McpServerInfo>({ id: "", command: "", args: [], note: "", transport: "stdio", url: "", env: [] });
  const [secretsPath, setSecretsPath] = useState("");
  const [busy, setBusy] = useState("");
  const [theme, setTheme] = useState<Theme>(currentTheme());
  const dict: Dict = lang === "en" ? (enDict as Dict) : (zhDict as Dict);
  const t = (k: string, fallback: string) => tr(dict, k, fallback);
  // MCP 工具发现：每个 server 独立展开；selected 存勾选的工具名集合。
  const [discoverFor, setDiscoverFor] = useState("");
  const [discovered, setDiscovered] = useState<DiscoveredTool[]>([]);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  // 平台预设（2026-11-30）：选平台 → 填凭据 → 连接（MCP 热生效 / REST 桥生成工具）
  const [presets, setPresets] = useState<PlatformPreset[]>([]);
  const [activePreset, setActivePreset] = useState("");
  const [presetCreds, setPresetCreds] = useState<Record<string, string>>({});
  const [customManifest, setCustomManifest] = useState("");

  const discover = async (serverId: string) => {
    setBusy(`discover:${serverId}`);
    try {
      const tools = await mcpDiscover(serverId);
      setDiscovered(tools);
      setSelectedTools(tools.map((t) => t.name)); // 默认全选，用户可取消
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

  const switchTheme = async (t: Theme) => {
    if (t === theme) return;
    setTheme(t);
    try { await saveTheme(t, configSet); onError(""); }
    catch (e) { onError(errMessage(e)); }  // DOM 已切、本地已存；后端写失败只提示
  };

  const switchLang = async (l: Lang) => {
    if (l === lang) return;
    onLangChange(l); // 语言状态归 App 所有：App 重渲染后全部 tr()/L() 文案跟着切
    applyLang(l);
    try { await saveLang(l, configSet); onError(""); }
    catch (e) { onError(errMessage(e)); }  // DOM 已切、本地已存；后端写失败只提示
  };

  const load = async () => {
    try {
      const [c, s, sp, ps] = await Promise.all([configGet(), mcpServerList(), secretsEnvPath(), presetList()]);
      setCfg(c); setDraft({ ...c }); setServers(s); setSecretsPath(sp); setPresets(ps);
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line */ }, []);

  const saveCfg = async () => {
    setBusy("save-cfg");
    try {
      // 只写有变化的非密钥项（后端也会拒绝密钥类键名）。
      for (const [k, v] of Object.entries(draft)) {
        if (cfg[k] !== v) await configSet(k, v);
      }
      await load();
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const addSrv = async () => {
    if (!newSrv.id.trim() || !newSrv.command.trim()) { onError(L("id 与 command 必填")); return; }
    setBusy("add-srv");
    try {
      setServers(await mcpServerAdd({ ...newSrv, args: newSrv.args.filter(Boolean), env: (newSrv.env ?? []).filter(Boolean) }));
      setNewSrv({ id: "", command: "", args: [], note: "", transport: "stdio", url: "", env: [] });
      onError("");
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const removeSrv = async (id: string) => {
    setBusy(`rm-${id}`);
    try { setServers(await mcpServerRemove(id)); onError(""); }
    catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const installBuiltin = async () => {
    setBusy("install-builtin");
    try {
      const ids = await builtinToolsInstall();
      onError(L("已安装") + " " + ids.length + " " + L("个内置工具：") + ids.join("、"));
    } catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const llmKeys = ["llm.provider", "llm.host", "llm.model"];

  return (
    <div className="stack" data-testid="config-panel">
      <section className="card">
        <h2>{t("config.language", L("界面语言"))}</h2>
        <p className="sub-row">{t("config.language_note", L("切换立即生效并记住选择（重启后保持）。"))}</p>
        <div className="row actions" data-testid="lang-switch">
          <button data-active={lang === "zh"} onClick={() => switchLang("zh")}>{L("中文")}</button>
          <button data-active={lang === "en"} onClick={() => switchLang("en")}>English</button>
        </div>
      </section>

      <section className="card">
        <h2>{t("config.theme", L("外观主题"))}</h2>
        <p className="sub-row">{t("config.theme_note", L("默认浅色。切换立即生效并记住选择（重启后保持）。"))}</p>
        <div className="row actions" data-testid="theme-switch">
          <button data-active={theme === "light"} onClick={() => switchTheme("light")}>{L("☀ 浅色")}</button>
          <button data-active={theme === "dark"} onClick={() => switchTheme("dark")}>{L("☾ 深色")}</button>
        </div>
      </section>

      <section className="card">
        <h2>{L("应用配置")}</h2>
        <p className="sub-row">{L("非敏感配置；密钥只进密钥链/llm.env，不在此显示或保存。LLM 配置改后需重启生效；云 API 的 ABI_LLM_API_KEY 只写到 llm.env。")}</p>
        {llmKeys.map((k) => (
          <label className="stack" key={k}>{k}
            <input
              value={draft[k] ?? ""}
              placeholder={k === "llm.host" ? L("http://127.0.0.1:11434 或 https://open.bigmodel.cn/api/paas/v4") : k === "llm.model" ? L("qwen2.5:3b 或 glm-4.7-flash") : L("ollama / openai-compatible / 留空=Mock")}
              onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
            />
          </label>
        ))}
        <div className="row actions">
          <button disabled={!!busy} onClick={saveCfg}>{busy === "save-cfg" ? L("保存中…") : L("保存配置")}</button>
        </div>
      </section>

      {/* 平台预设（2026-11-30）：选平台 → 贴凭据 → 连接；凭据即时生效，无需重启 */}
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
            placeholder='{"id":"my-api","base_url":"https://api.example.com/v1","auth":{"kind":"bearer","cred_ref":"MY_TOKEN"},"endpoints":[...]}' />
          <div className="row actions"><button data-testid="m2-import" disabled={!!busy} onClick={() => void importCustom()}>{L("生成工具")}</button></div>
        </details>
      </section>

      <section className="card">
        <h2>{L("MCP server 配置")} <span className="count">{servers.length}</span></h2>
        <div className="row actions">
          <button data-testid="builtin-tools-install" disabled={!!busy} onClick={installBuiltin}>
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
                <button disabled={!!busy} onClick={() => removeSrv(s.id)}>{L("删除")}</button>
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
            <select value={newSrv.transport ?? "stdio"} onChange={(e) => setNewSrv({ ...newSrv, transport: e.target.value })}>
              <option value="stdio">{L("stdio（command+args 启子进程）")}</option>
              <option value="http">{L("http（POST 到 url）")}</option>
            </select>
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
          <div className="row actions"><button disabled={!!busy} onClick={addSrv}>{L("添加")}</button></div>
        </div>
      </section>
    </div>
  );
}
