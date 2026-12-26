import { invoke } from "@tauri-apps/api/core";

// 前端唯一 IPC 入口（实现设计 §3.1）。所有命令走这里，错误以 {code,message} 抛出。

export type SopRow = {
  id: string;
  name: string;
  version: number;
  triggerJson: string;
  risk: string;
  ownerPolicy: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  definition: string;
  description: string;
};

export type RunRow = {
  id: string;
  sopId: string;
  sopVersion: number;
  status: string;
  mode: string;
  triggerBy: string;
  startedAt: number | null;
  finishedAt: number | null;
  verdict: string | null;
  note: string | null;
  definitionSnapshot: string | null;
  currentNode: string | null;
  outputsJson: string;
  branchSkipped: string;
  rejectCount: number;
};

export type StepRow = {
  id: string;
  runId: string;
  seq: number;
  nodeType: string;
  owner: string;
  toolRef: string | null;
  nodeId: string | null;
  status: string;
  inputJson: string | null;
  outputJson: string | null;
  startedAt: number | null;
  finishedAt: number | null;
};

export type GateRow = {
  id: string;
  runId: string;
  stepId: string;
  reason: string;
  prompt: string;
  payloadJson: string | null;
  requestedAt: number;
  decidedAt: number | null;
  decision: string | null;
  note: string | null;
  archivedAt?: number | null;
};

export type AcceptanceRow = {
  id: number;
  runId: string;
  criterion: string;
  passed: boolean;
  checkedBy: string;
  note: string | null;
  checkedAt: number | null;
};

export type RunDetail = {
  run: RunRow;
  steps: StepRow[];
  gates: GateRow[];
  acceptance: AcceptanceRow[];
};

export type ScheduleInfo = {
  sopId: string;
  sopName: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  status: string;
  intervalSecs: number;
  cronExpr: string | null;
  /** interval / cron / once / date */
  mode: string;
  /** once 模式的目标时刻（秒），与 nextRunAt 同值 */
  runAt: number | null;
  /** date 模式记录的 yyyy-mm-dd */
  recordDate: string | null;
};

export type BoardPeriodStats = {
  label: string;
  total: number;
  done: number;
  running: number;
  waitHuman: number;
  rejected: number;
  failed: number;
  cancelled: number;
};

export type GroupStat = {
  key: string;
  label: string;
  total: number;
  done: number;
  waitHuman: number;
  failed: number;
};

export type BoardSummary = {
  day: BoardPeriodStats;
  week: BoardPeriodStats;
  bySop: GroupStat[];
  byRisk: GroupStat[];
  scopeNote: string;
};

export type DashboardData = {
  sops: SopRow[];
  runs: RunRow[];
  pendingGates: GateRow[];
  schedules: ScheduleInfo[];
  toolCount: number;
  board: BoardSummary;
};

export type SchedulerTickResult = {
  started: string[];
  errors: string[];
};

export type ToolRow = {
  id: string;
  title: string;
  server: string;
  risk: string;
  plane: string;
  requiresApproval: boolean;
  irreversible: boolean;
  readOnly: boolean;
  visible: boolean;
  description: string;
  argHints?: string[];
};

export type ToolGrantRow = {
  toolId: string;
  mode: string;
  allowed: boolean;
  planes: string[];
};

export type CredentialRef = {
  refId: string;
  storageKey: string;
  provider: string;
  label: string | null;
  loaded: boolean;
};

export type TemplateRow = {
  id: string;
  name: string;
  sopSnapshot: string;
  trajectoryJson: string;
  correctionsJson: string;
  sourceShop: string | null;
  validated: boolean;
  createdAt: number;
};

export type CorrectionRow = {
  id: number;
  stepId: string;
  runId: string;
  nodeType: string;
  originalJson: string;
  correctedJson: string;
  note: string | null;
  author: string;
  createdAt: number;
};

export type UpgradeCandidate = {
  sopId: string;
  nodeType: string;
  nodeId: string;
  correctionCount: number;
  threshold: number;
  eligible: boolean;
  reason: string;
};

export type OwnerDecisionRow = {
  id: number;
  sopId: string;
  nodeId: string;
  nodeType: string;
  fromOwner: string;
  toOwner: string;
  decision: string;
  correctionCount: number;
  note: string | null;
  decidedBy: string;
  createdAt: number;
};

export type EfficiencyReport = {
  totalRuns: number;
  completedRuns: number;
  totalSteps: number;
  agentDoneSteps: number;
  automationRate: number;
  humanInterventions: number;
  avgAcceptanceRounds: number;
  savedStepsNote: string;
};

export type AppError = { code: string; message: string };

export function dashboardGet(): Promise<DashboardData> {
  return invoke("dashboard_get");
}
export function runGet(runId: string): Promise<RunDetail> {
  return invoke("run_get", { runId });
}
export function runStart(sopId: string, mode: string, input?: unknown): Promise<{ runId: string }> {
  return invoke("run_start", { payload: { sopId, mode, input: input ?? {} } });
}

/** 切换全局运行模式（plan / build / review）。 */
export function modeSet(mode: string): Promise<string> {
  return invoke("mode_set", { mode });
}

/** 当前用户能否管理工具授权（后端真边界）。 */
export function canManageGrants(): Promise<boolean> {
  return invoke("can_manage_grants");
}
export function runList(sopId?: string, status?: string, limit?: number): Promise<RunRow[]> {
  return invoke("run_list", { sopId: sopId ?? null, status: status ?? null, limit: limit ?? 30 });
}
/** 人工干预：pause/resume/takeover/cancel/change_path。changePath 时 value=目标节点 id。 */
export function runControl(runId: string, action: string, value?: string, note?: string): Promise<string> {
  return invoke("run_control", { payload: { runId, action, value: value ?? null, note: note ?? null } });
}
/** 第 1 轮打回后重试。 */
export function runRetry(runId: string): Promise<string> {
  return invoke("run_retry", { payload: { runId, action: "retry" } });
}
/** 人工仲裁（review 状态）：decision = resume | fail。 */
export function runArbitrate(runId: string, decision: string, note?: string): Promise<string> {
  return invoke("run_arbitrate", { payload: { runId, decision, note: note ?? null } });
}
export function gateDecide(gateId: string, decision: string, note?: string): Promise<void> {
  return invoke("gate_decide", { payload: { gateId, decision, note: note ?? null } });
}
/** 归档历史待办门（保留审计行，不改 run 状态）；0 表示归档全部未裁决门。 */
export function gateArchiveStale(olderThanSecs?: number): Promise<number> {
  return invoke("gate_archive_stale", { olderThanSecs: olderThanSecs ?? null });
}
export function schedulerTick(): Promise<SchedulerTickResult> {
  return invoke("scheduler_tick");
}
/// 注入假事件（事件订阅触发的演示入口）；下一次 scheduler tick 消费。
export function emitEvent(eventType: string, payloadJson?: string): Promise<void> {
  return invoke("emit_event", { eventType, payloadJson: payloadJson ?? null });
}
export function scheduleSet(
  sopId: string,
  enabled: boolean,
  intervalSecs: number,
  cronExpr?: string | null,
  extra?: { mode?: string; runAt?: number | null; recordDate?: string | null },
): Promise<void> {
  return invoke("schedule_set", {
    payload: {
      sopId, enabled, intervalSecs, cronExpr: cronExpr ?? null,
      mode: extra?.mode ?? null, runAt: extra?.runAt ?? null, recordDate: extra?.recordDate ?? null,
    },
  });
}
export function runAsAgent(sopId: string, mode: string): Promise<{ runId: string }> {
  return invoke("run_as_agent", { sopId, mode });
}
export function demoInstall(): Promise<string> {
  return invoke("demo_install");
}
export function sopSetEnabled(id: string, enabled: boolean): Promise<void> {
  return invoke("sop_set_enabled", { id, enabled });
}
export function sopUpsert(p: {
  id?: string;
  name: string;
  triggerJson: string;
  risk: string;
  ownerPolicy: string;
  definition: Record<string, unknown>;
  expectVersion?: number;
  description?: string;
}): Promise<{ id: string; version: number }> {
  return invoke("sop_upsert", { payload: p });
}
/** 硬删除 SOP（不可逆）；后端会检查 run 引用，有引用则拒绝。 */
export function sopDelete(id: string): Promise<number> {
  return invoke("sop_delete", { id });
}
/** 幂等安装内置 MCP server 工具组（filesystem / shell / browser）。 */
export function builtinToolsInstall(): Promise<string[]> {
  return invoke("builtin_tools_install", {});
}
/** 单独安装一个内置工具（幂等）。 */
export function builtinToolInstall(id: string): Promise<void> {
  return invoke("builtin_tool_install", { id });
}
/** 单独卸载一个内置工具（只允许内置白名单 id）。 */
export function builtinToolRemove(id: string): Promise<void> {
  return invoke("builtin_tool_remove", { id });
}
/** 卸载全部内置工具，返回实际移除数。 */
export function builtinToolsUninstallAll(): Promise<number> {
  return invoke("builtin_tools_uninstall_all", {});
}
export function toolList(role: string, mode: string): Promise<ToolRow[]> {
  return invoke("tool_list", { role, mode });
}
export function toolGrantList(): Promise<ToolGrantRow[]> {
  return invoke("tool_grant_list");
}
export function toolGrantSet(toolId: string, mode: string, allowed: boolean, planes: string[]): Promise<void> {
  return invoke("tool_grant_set", { payload: { toolId, mode, allowed, planes } });
}
export function credentialList(): Promise<CredentialRef[]> {
  return invoke("credential_list");
}
// 只读取值，供 UI 显示非密钥配置（店铺域名等）；secret 由 UI 固定显示 *******。
export type CredentialPeek = { refId: string; value: string };
export function credentialPeek(refIds: string[]): Promise<CredentialPeek[]> {
  return invoke("credential_peek", { refIds });
}
/** 只回已存的 key 名（不回值），供密钥项显示 *******。 */
export function secretsPresent(keys: string[]): Promise<string[]> {
  return invoke("secrets_present", { keys });
}
export function credentialSet(refId: string, provider: string, label: string | null, value: string): Promise<void> {
  return invoke("credential_set", { payload: { refId, provider, label, value } });
}
export function credentialRemove(refId: string): Promise<void> {
  return invoke("credential_remove", { refId });
}

export function templateCreate(runId: string, name: string, sourceShop: string | null): Promise<string> {
  return invoke("template_create", { payload: { runId, name, sourceShop } });
}
export function templateList(): Promise<TemplateRow[]> {
  return invoke("template_list");
}
export function templateExport(id: string): Promise<number[]> {
  return invoke("template_export", { id });
}
export function templateImport(bytes: number[]): Promise<string> {
  return invoke("template_import", { bytes });
}
/** 取模板定义里声明的可换参数 {{param:*}}。 */
export function templateParams(templateId: string): Promise<string[]> {
  return invoke("template_params", { templateId });
}
/** 换参复用：从 validated 模板 + 参数生成一条新 SOP。 */
export function templateReuse(templateId: string, name: string, params: Record<string, string | number | boolean>): Promise<{ id: string; version: number }> {
  return invoke("template_reuse", { payload: { templateId, name, params } });
}
export function correctionList(stepId: string | null): Promise<CorrectionRow[]> {
  return invoke("correction_list", { stepId });
}
export function correctionAdd(stepId: string, originalJson: string, correctedJson: string, note: string | null): Promise<number> {
  return invoke("correction_add", { input: { stepId, originalJson, correctedJson, note } });
}
export function upgradeCandidateList(): Promise<UpgradeCandidate[]> {
  return invoke("upgrade_candidate_list");
}
export function upgradeApprove(sopId: string, nodeId: string, approve: boolean): Promise<void> {
  return invoke("upgrade_approve", { payload: { sopId, nodeId, approve } });
}
export function ownerDecisionList(sopId?: string): Promise<OwnerDecisionRow[]> {
  return invoke("owner_decision_list", { sopId: sopId ?? null });
}
export function reportGet(): Promise<EfficiencyReport> {
  return invoke("report_get");
}

export type ToolDefPayload = {
  id: string;
  title: string;
  risk: string;
  server: string;
  command: string;
  scope: Record<string, unknown>;
  enabled: boolean;
  description?: string | null;
};
export type ToolDetail = {
  id: string;
  title: string;
  risk: string;
  server: string;
  command: string;
  scope: Record<string, unknown>;
  enabled: boolean;
  description: string;
};
export function toolUpsert(p: ToolDefPayload): Promise<void> {
  return invoke("tool_upsert", { payload: p });
}
export function toolGet(id: string): Promise<ToolDetail> {
  return invoke("tool_get", { id });
}
export function toolRemove(id: string): Promise<void> {
  return invoke("tool_remove", { id });
}
export function exampleToolsInstall(): Promise<string[]> {
  return invoke("example_tools_install");
}
export function maintenanceSopInstall(): Promise<string> {
  return invoke("maintenance_sop_install");
}
export function delegationDemoInstall(): Promise<string> {
  return invoke("delegation_demo_install");
}
export function llmStatus(): Promise<{ name: string; mock: boolean }> {
  return invoke("llm_status");
}

// ---- 补齐 IPC（§3.1）：sop_get / config / mcp_server ----
export type SopVersionInfo = { version: number; definition: Record<string, unknown>; ranAt: number | null };
export type SopDetail = { sop: SopRow; versions: SopVersionInfo[] };
export function sopGet(id: string): Promise<SopDetail> {
  return invoke("sop_get", { id });
}
export function configGet(): Promise<Record<string, string>> {
  return invoke("config_get");
}
export function configSet(key: string, value: string): Promise<void> {
  return invoke("config_set", { payload: { key, value } });
}

// LLM 配置直写 llm.env：apiKey=null 保留原值、"" 清除、字符串写入。
// get 响应只含 hasApiKey 布尔，不含 key 明文。
export type LlmConfig = { provider: string; host: string; model: string; apiKey: string | null };
export type LlmConfigInfo = { provider: string; host: string; model: string; hasApiKey: boolean; codebuddyHost: string };
export function llmConfigGet(): Promise<LlmConfigInfo> {
  return invoke("llm_config_get");
}
export function llmConfigSet(cfg: LlmConfig): Promise<string[]> {
  return invoke("llm_config_set", { payload: cfg });
}
// 只切 provider / 只改 codebuddy host——各 provider 参数互不覆盖，立即生效。
export function llmSetProvider(provider: string): Promise<string[]> {
  return invoke("llm_set_provider", { provider });
}
export function llmCodebuddyHostSet(host: string): Promise<string[]> {
  return invoke("llm_codebuddy_host_set", { host });
}
export type McpServerInfo = { id: string; command: string; args: string[]; note: string; transport: string; url: string; env: string[] };
export function mcpServerList(): Promise<McpServerInfo[]> {
  return invoke("mcp_server_list");
}
export function mcpServerAdd(s: McpServerInfo): Promise<McpServerInfo[]> {
  return invoke("mcp_server_add", { payload: s });
}
export function mcpServerRemove(id: string): Promise<McpServerInfo[]> {
  return invoke("mcp_server_remove", { id });
}
/// 发现一个 MCP server 的工具（只 initialize + tools/list，不调任何工具）。
export type DiscoveredTool = {
  name: string; description: string; schemaHint: string; readOnly: boolean;
};
export function mcpDiscover(serverId: string): Promise<DiscoveredTool[]> {
  return invoke("mcp_discover", { serverId });
}
/// 把发现的工具导入成本地工具（幂等，id=server::tool，不建 grant）。
export function mcpImportTools(serverId: string, tools: DiscoveredTool[]): Promise<string[]> {
  return invoke("mcp_import_tools", { serverId, tools });
}
/// secrets.env 路径（仅路径、不含值）：凭据由用户自己写进这个文件。
export function secretsEnvPath(): Promise<string> {
  return invoke("secrets_env_path");
}

// ---- 平台预设 + REST 桥（2026-11-30）----
export type PresetCredential = {
  name: string; label: string; type: string; required: boolean; help: string;
};
export type PlatformPreset = {
  id: string; name: string; category: string; homepage: string; trust: string;
  version_pinned: string; transport?: string; command?: string; args: string[];
  credentials: PresetCredential[]; discovery?: string; default_grant: string; notes: string;
  kind?: string; manifest?: Record<string, unknown>;
};
export function presetList(): Promise<PlatformPreset[]> {
  return invoke("preset_list");
}
/// MCP 预设：写凭据（secrets.env + 热生效）+ 保存 server；返回 server id。
export function presetConnect(server: {
  id: string; command: string; args: string[]; note: string;
  transport: string; url: string; env: string[];
}, credentials: { name: string; value: string }[]): Promise<string> {
  return invoke("preset_connect", { server, credentials });
}
/// REST 桥：贴 key → 生成 kind:http 工具（值进 keystore）。
export function m2ImportPreset(manifest: Record<string, unknown>, credentials: { name: string; value: string }[]): Promise<string[]> {
  return invoke("m2_import_preset", { manifest, credentials });
}
/// 自定义平台：直接粘贴完整 manifest。
export function m2Import(manifest: Record<string, unknown>): Promise<string[]> {
  return invoke("m2_import", { manifest });
}
export function sopParseText(text: string): Promise<{
  draft: Record<string, unknown>;
  warnings: string[];
}> {
  return invoke("sop_parse_text", { text });
}

// ---- 用户管理与权限（2026-11-24）----
export type UserRow = {
  id: string;
  username: string;
  displayName: string;
  role: string;
  createdAt: number;
};
export type CurrentUser = {
  id: string;
  username: string;
  displayName: string;
  role: string;
};
export function userList(): Promise<UserRow[]> {
  return invoke("user_list");
}
export function userCurrent(): Promise<CurrentUser | null> {
  return invoke("user_current");
}
// 这几个后端命令是平铺参数（非 payload 结构体）：Tauri v2 用 camelCase 传，
// display_name → displayName、user_id → userId。包成 payload 会报 missing required key。
export function userAdd(username: string, displayName: string, role: string, password: string): Promise<UserRow> {
  return invoke("user_add", { username, displayName, role, password });
}
export function userLogin(username: string, password: string): Promise<CurrentUser> {
  return invoke("user_login", { username, password });
}
export function userLogout(): Promise<void> {
  return invoke("user_logout");
}
export function userSetRole(userId: string, role: string): Promise<UserRow> {
  return invoke("user_set_role", { userId, role });
}
export function userRemove(userId: string): Promise<void> {
  return invoke("user_remove", { userId });
}
export function userUpdate(userId: string, displayName: string, role: string): Promise<UserRow> {
  return invoke("user_update", { userId, displayName, role });
}
export function userResetPassword(userId: string, newPassword: string): Promise<void> {
  return invoke("user_reset_password", { userId, newPassword });
}

// ---- 产物（报表 / 图片 / 数据）2026-12-23 ----
export type ArtifactRow = {
  id: string;
  runId: string;
  stepId: string;
  kind: string;
  mime: string;
  title: string;
  relPath: string;
  sourcePath: string | null;
  absPath: string;
  sizeBytes: number;
  summary: string | null;
  createdAt: number;
};
export type ArtifactContent = {
  row: ArtifactRow;
  text: string | null;
  base64: string | null;
};
export function artifactList(runId?: string, stepId?: string): Promise<ArtifactRow[]> {
  return invoke("artifact_list", { params: { runId: runId || null, stepId: stepId || null } });
}
export function artifactRead(id: string, wantBase64 = true): Promise<ArtifactContent> {
  return invoke("artifact_read", { params: { id, wantBase64 } });
}
export function artifactExportDir(ids: string[], dir: string): Promise<string[]> {
  return invoke("artifact_export_dir_cmd", { params: { ids, dir } });
}
export function artifactRootGet(): Promise<string> {
  return invoke("artifact_root_get");
}
export function artifactRootSet(path: string): Promise<string> {
  return invoke("artifact_root_set", { params: { path } });
}
export function artifactExportDirGet(): Promise<string | null> {
  return invoke("artifact_export_dir_get");
}
export function artifactExportDirSet(path: string): Promise<string> {
  return invoke("artifact_export_dir_set", { params: { path } });
}

export function errMessage(e: unknown): string {
  if (typeof e === "object" && e !== null && "message" in e) {
    const err = e as AppError;
    return `${err.code}: ${err.message}`;
  }
  return String(e);
}
