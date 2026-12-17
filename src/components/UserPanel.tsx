import { L } from "../lib/i18n";
// 用户管理与登录（2026-11-24）：左下角登录入口的完整面板。
// 本地多用户 + 角色 + 密码：角色决定可见数据面（content/ops/admin/agent）。
// 当前登录用户由后端进程内存维护，重启需重新登录；左下角展示登录态。
// 管理权限：仅 admin 可建/改/删/改角色/重置密码；users 表为空时首个用户可自定角色。
// 后端 user.rs::require_admin 是真正边界，前端隐藏只是体验。

import { useEffect, useState } from "react";
import {
  userList, userCurrent, userAdd, userLogin, userLogout, userRemove,
  userUpdate, userResetPassword, errMessage,
  type UserRow, type CurrentUser,
} from "../lib/ipc";
import ComboSelect, { type ComboOption } from "./ComboSelect";

const ROLE_ZH: Record<string, string> = {
  content: "内容", ops: "运营", admin: "管理员", agent: "Agent",
};
const roleLabel = (r: string) => L(ROLE_ZH[r] ?? r);
const ROLES = ["content", "ops", "admin", "agent"];
const ROLE_OPTIONS: ComboOption[] = ROLES.map((r) => ({ value: r, label: ROLE_ZH[r] }));
const ADMIN_ONLY_OPTIONS: ComboOption[] = [{ value: "admin", label: ROLE_ZH.admin }];
const NO_USERS_LABEL = "（暂无用户，请先新建）";

export default function UserPanel({
  onError,
  onUserChange,
}: {
  onError: (s: string) => void;
  onUserChange: (u: CurrentUser | null) => void;
}) {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [current, setCurrent] = useState<CurrentUser | null>(null);
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState(false);
  // 登录后不直接展开用户明细：先给「已登录 + 用户权限管理」提示，点按钮才进管理页。
  const [showManage, setShowManage] = useState(false);
  const [loginUser, setLoginUser] = useState("");
  const [loginPw, setLoginPw] = useState("");
  const [nu, setNu] = useState({ username: "", displayName: "", role: "content", password: "" });
  const [editing, setEditing] = useState<string | null>(null);
  const [eu, setEu] = useState({ displayName: "", role: "content", newPassword: "" });

  // 是否允许管理：admin 登录，或当前无任何用户（首个用户可自定角色）。
  const canManage = current?.role === "admin" || users.length === 0;

  const load = async () => {
    try {
      const [list, cur] = await Promise.all([userList(), userCurrent()]);
      setUsers(list);
      setCurrent(cur);
      onUserChange(cur);
      if (!loginUser && list.length) setLoginUser(list[0].username);
      // 首个用户强制管理员：表空时把新建角色固定为 admin。
      if (list.length === 0) setNu((v) => ({ ...v, role: "admin" }));
      onError("");
    } catch (e) { onError(errMessage(e)); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line */ }, []);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try { await fn(); await load(); onError(""); }
    catch (e) { onError(errMessage(e)); }
    finally { setBusy(""); }
  };

  const doLogin = () => act("login", async () => {
    if (!loginUser || !loginPw) { onError(L("请选择用户并输入密码")); return; }
    const cur = await userLogin(loginUser, loginPw);
    setCurrent(cur);
    onUserChange(cur);
    setLoginPw("");
    // 登录成功后收起登录表单：先只显示「已登录 + 用户权限管理」提示，不展开明细。
    setOpen(false);
    setShowManage(false);
  });

  const doLogout = () => act("logout", async () => {
    await userLogout();
    setCurrent(null);
    onUserChange(null);
    setShowManage(false);
  });

  const doAdd = () => act("add", async () => {
    if (!nu.username.trim() || !nu.password) { onError(L("用户名与密码必填")); return; }
    await userAdd(nu.username.trim(), nu.displayName.trim() || nu.username.trim(), nu.role, nu.password);
    setNu({ username: "", displayName: "", role: "content", password: "" });
  });

  const startEdit = (u: UserRow) => {
    setEditing(u.id);
    setEu({ displayName: u.displayName, role: u.role, newPassword: "" });
  };

  const doUpdate = (u: UserRow) => act("update", async () => {
    if (!eu.displayName.trim()) { onError(L("显示名不能为空")); return; }
    await userUpdate(u.id, eu.displayName.trim(), eu.role);
    if (eu.newPassword) await userResetPassword(u.id, eu.newPassword);
    setEditing(null);
    setEu({ displayName: "", role: "content", newPassword: "" });
  });

  return (
    <div className="card" data-user-panel="1">
      <div className="row">
        <strong>{L("用户与权限")}</strong>
        <span className="count">{users.length} {L("个本地用户")}</span>
        {current && showManage && <span className="pill">{L("当前：")}{current.displayName}（{roleLabel(current.role)}）</span>}
      </div>
      <p className="sub-row">
        {L("角色决定可见数据权限：内容角色看不到进价（cost 权限），运营看不到财务权限；资金/不可逆动作永远人工审核。")}
        {L("仅管理员可建/改/删用户。")}
      </p>

      {/* 当前登录态：登录后先只给提示 + 管理入口，点按钮才展开权限明细 */}
      <div className="row" data-current-user="1">
        {current ? (
          <>
            {showManage ? (
              <>
                <span className="pill">{current.displayName}（@{current.username}）</span>
                <span className="pill">{roleLabel(current.role)}</span>
                <button disabled={!!busy} onClick={() => setShowManage(false)}>{L("收起管理")}</button>
              </>
            ) : (
              <span className="pill" data-user-login-notice="1">{current.displayName}{L("用户已登录")}</span>
            )}
            {!showManage && (
              <button disabled={!!busy} onClick={() => setShowManage(true)} data-user-manage-btn="1">{L("用户权限管理")}</button>
            )}
            <button disabled={!!busy} onClick={() => void doLogout()}>{L("登出")}</button>
          </>
        ) : (
          <>
            <span className="sub-row">{L("未登录 · run 暂按 Agent 角色运行")}</span>
            <button disabled={!!busy} onClick={() => setOpen((v) => !v)}>{open ? L("收起") : L("登录 / 管理")}</button>
          </>
        )}
      </div>

      {/* 明细区：未登录时保留登录入口与首个用户新建；登录后须点「用户权限管理」才展开。 */}
      {(showManage || !current) && (
      <div className="stack" style={{ marginTop: 14 }}>
        {open && (
          <>
          {/* 登录：选本地用户 + 密码 */}
          <div className="stack" data-login-form="1">
            <strong>{L("登录")}</strong>
            <label className="stack">{L("用户（本地账号）")}
              <ComboSelect
                options={users.length === 0
                  ? [{ value: "", label: NO_USERS_LABEL }]
                  : users.map((u) => ({ value: u.username, label: `${u.displayName}（@${u.username}）`, translate: false as const }))}
                value={loginUser}
                onChange={setLoginUser}
                triggerClassName="combo-trigger form"
                menuWidth={260}
              />
            </label>
            <label className="stack">{L("密码")}
              <input type="password" value={loginPw} onChange={(e) => setLoginPw(e.target.value)} placeholder={L("登录密码")} />
            </label>
            <button disabled={!!busy || users.length === 0} onClick={() => void doLogin()}>
              {busy === "login" ? L("登录中…") : L("登录")}
            </button>
          </div>
          </>
        )}

        {!canManage && (
            <p className="sub-row" data-manage-denied="1">{L("你不是管理员，仅能查看用户列表；建/改/删需管理员登录后操作。")}</p>
          )}

          {/* 用户列表 + 编辑 / 删除（仅 admin） */}
          <div className="stack" data-user-list="1" style={{ marginTop: 10 }}>
            <strong>{L("本地用户（")}{users.length}）</strong>
            {users.length === 0 ? <p className="empty">{L("暂无用户，先在下方新建第一个管理员。")}</p> : users.map((u) => (
              <div className="stack" key={u.id} data-user-row={u.id} style={{ gap: 6 }}>
                <div className="row">
                  <span style={{ flex: "1 1 auto" }}>{u.displayName}（@{u.username}）· {roleLabel(u.role)}</span>
                  {canManage && (
                    <>
                      <button disabled={!!busy} onClick={() => startEdit(u)}>{L("编辑")}</button>
                      <button disabled={!!busy || current?.id === u.id} onClick={() => void act("remove", () => userRemove(u.id))}>{L("删除")}</button>
                    </>
                  )}
                </div>
                {editing === u.id && (
                  <div className="stack" style={{ marginLeft: 12 }} data-edit-form={u.id}>
                    <label className="stack">{L("显示名")}
                      <input value={eu.displayName} onChange={(e) => setEu({ ...eu, displayName: e.target.value })} />
                    </label>
                    <label className="stack">{L("角色")}{u.role === "admin" && users.filter((x) => x.role === "admin").length <= 1 ? L("（唯一管理员不可降级）") : ""}
                      <ComboSelect
                        options={ROLE_OPTIONS}
                        value={eu.role}
                        disabled={u.role === "admin" && users.filter((x) => x.role === "admin").length <= 1}
                        onChange={(v) => setEu({ ...eu, role: v })}
                        triggerClassName="combo-trigger form"
                        menuWidth={160}
                      />
                    </label>
                    <label className="stack">{L("重置密码（留空不改）")}
                      <input type="password" value={eu.newPassword} onChange={(e) => setEu({ ...eu, newPassword: e.target.value })} placeholder={L("留空则不改密码")} />
                    </label>
                    <div className="row">
                      <button disabled={!!busy} onClick={() => void doUpdate(u)}>{busy === "update" ? L("保存中…") : L("保存")}</button>
                      <button disabled={!!busy} onClick={() => setEditing(null)}>{L("取消")}</button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 新建用户（仅 admin） */}
          {canManage && (
            <div className="stack" data-user-add="1" style={{ marginTop: 10 }}>
              <strong>{L("新建用户")}</strong>
              <label className="stack">{L("用户名（唯一）")}
                <input value={nu.username} onChange={(e) => setNu({ ...nu, username: e.target.value })} placeholder="username" />
              </label>
              <label className="stack">{L("显示名")}
                <input value={nu.displayName} onChange={(e) => setNu({ ...nu, displayName: e.target.value })} placeholder={L("选填，默认同用户名")} />
              </label>
              <label className="stack">{L("角色")}{users.length === 0 ? L("（首个用户强制管理员）") : ""}
                <ComboSelect
                  options={users.length === 0 ? ADMIN_ONLY_OPTIONS : ROLE_OPTIONS}
                  value={users.length === 0 ? "admin" : nu.role}
                  disabled={users.length === 0}
                  onChange={(v) => setNu({ ...nu, role: v })}
                  triggerClassName="combo-trigger form"
                  menuWidth={160}
                />
              </label>
              <label className="stack">{L("密码")}
                <input type="password" value={nu.password} onChange={(e) => setNu({ ...nu, password: e.target.value })} placeholder={L("登录密码")} />
              </label>
              <button disabled={!!busy} onClick={() => void doAdd()}>{busy === "add" ? L("新建中…") : L("新建用户")}</button>
            </div>
          )}
      </div>
      )}
    </div>
  );
}
