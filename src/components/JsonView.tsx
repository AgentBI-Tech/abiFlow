import { useMemo, useState } from "react";
import { L } from "../lib/i18n";

type Mode = "auto" | "table" | "tree" | "raw";

const PAGE_SIZE = 25;
const MAX_KEYS = 16;
const MAX_TREE_ITEMS = 100;
const CELL_LIMIT = 120;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function compact(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const s = JSON.stringify(v);
    return s.length > CELL_LIMIT ? s.slice(0, CELL_LIMIT - 1) + "…" : s;
  }
  return String(v);
}

function kindOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return `array[${v.length}]`;
  if (typeof v === "object") return `object{${Object.keys(v).length}}`;
  return typeof v;
}

/** 自动识别最适合表格展示的数组：顶层数组对象，或对象里单个对象数组字段。 */
function tableRows(parsed: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.some(isPlainObject)) {
    return parsed.map((r) => (isPlainObject(r) ? r : { value: r }));
  }
  if (isPlainObject(parsed)) {
    for (const key of ["rows", "items", "data", "results", "sites", "products", "orders"]) {
      const v = parsed[key];
      if (Array.isArray(v) && v.length > 0 && v.some(isPlainObject)) {
        return v.map((r) => (isPlainObject(r) ? r : { value: r }));
      }
    }
    // 没有对象数组时（如 HTTP 工具返回 {status, body}），退化为字段/值两列表，表格仍可用。
    const entries = Object.entries(parsed);
    if (entries.length > 0) return entries.map(([field, value]) => ({ field, value }));
  }
  return null;
}

function TreeRow({ name, value, depth }: { name: string; value: unknown; depth: number }) {
  const branch = Array.isArray(value) || isPlainObject(value);
  if (!branch) {
    return (
      <div className="json-tree-row" style={{ paddingLeft: depth * 14 }}>
        <span className="json-tree-key">{name}</span>
        <span className="json-tree-val">{compact(value)}</span>
        <span className="json-tree-kind">{kindOf(value)}</span>
      </div>
    );
  }
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.slice(0, MAX_TREE_ITEMS).map((v, i) => [String(i), v])
    : Object.entries(value as Record<string, unknown>);
  const hidden = Array.isArray(value) ? Math.max(0, value.length - MAX_TREE_ITEMS) : 0;
  return (
    <details className="json-tree-branch" open={depth < 2} style={{ paddingLeft: depth * 14 }}>
      <summary>
        <span className="json-tree-key">{name}</span>
        <span className="json-tree-kind">{kindOf(value)}</span>
      </summary>
      <div className="json-tree-children">
        {entries.map(([k, v]) => <TreeRow key={k} name={k} value={v} depth={depth + 1} />)}
        {hidden > 0 && <div className="json-tree-more">…{L("其余 {n} 项已省略").replace("{n}", String(hidden))}</div>}
      </div>
    </details>
  );
}

/** JSON 可读视图：表格 / 树形折叠 / 原文切换；内容区独立滚动，切视图不带动外层面板。 */
export default function JsonView({ text, defaultMode = "auto" }: { text: string; defaultMode?: Mode }) {
  const [mode, setMode] = useState<Mode>(defaultMode);
  const [page, setPage] = useState(1);
  const parsed = useMemo(() => {
    try { return JSON.parse(text); } catch { return null; }
  }, [text]);
  const rows = useMemo(() => (parsed === null ? null : tableRows(parsed)), [parsed]);
  const effective: Exclude<Mode, "auto"> = mode === "auto" ? (rows ? "table" : "tree") : mode;
  const keys = useMemo(() => {
    if (!rows) return [];
    return [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, MAX_KEYS);
  }, [rows]);
  const totalPages = rows ? Math.max(1, Math.ceil(rows.length / PAGE_SIZE)) : 1;
  const curPage = Math.min(page, totalPages);
  const pretty = useMemo(() => (parsed !== null ? JSON.stringify(parsed, null, 2) : text), [parsed, text]);

  const switchMode = (m: Exclude<Mode, "auto">) => { setMode(m); setPage(1); };

  return (
    <div className="json-view" data-testid="json-view" data-mode={effective}>
      <div className="json-view-bar">
        <div className="json-view-tabs">
          <button type="button" data-testid="json-view-table" className={effective === "table" ? "on" : ""}
            onClick={() => switchMode("table")} disabled={!rows}>{L("表格")}</button>
          <button type="button" data-testid="json-view-tree" className={effective === "tree" ? "on" : ""}
            onClick={() => switchMode("tree")} disabled={parsed === null}>{L("树形")}</button>
          <button type="button" data-testid="json-view-raw" className={effective === "raw" ? "on" : ""}
            onClick={() => switchMode("raw")}>{L("原文")}</button>
        </div>
        {effective === "table" && rows && (
          <span className="ver">{rows.length} {L("条")}{totalPages > 1 ? ` · ${curPage}/${totalPages}` : ""}</span>
        )}
      </div>
      <div className="json-view-scroll">
        {effective === "table" && rows ? (
          <>
            <table className="art-table json-table">
              <thead><tr>{keys.map((k) => <th key={k} title={k}>{k}</th>)}</tr></thead>
              <tbody>
                {rows.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE).map((r, i) => (
                  <tr key={i}>{keys.map((k) => {
                    const v = r[k];
                    const s = compact(v);
                    return <td key={k} title={typeof v === "object" ? JSON.stringify(v) : s}>{s}</td>;
                  })}</tr>
                ))}
              </tbody>
            </table>
            {totalPages > 1 && (
              <div className="json-view-pager">
                <button type="button" disabled={curPage <= 1} onClick={() => setPage(curPage - 1)}>{L("上一页")}</button>
                <button type="button" disabled={curPage >= totalPages} onClick={() => setPage(curPage + 1)}>{L("下一页")}</button>
              </div>
            )}
          </>
        ) : effective === "tree" && parsed !== null ? (
          <div className="json-tree"><TreeRow name="root" value={parsed} depth={0} /></div>
        ) : (
          <pre className="art-code">{pretty}</pre>
        )}
      </div>
    </div>
  );
}
