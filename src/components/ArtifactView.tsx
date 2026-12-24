import { useEffect, useState } from "react";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { L } from "../lib/i18n";
import type { ArtifactContent } from "../lib/ipc";

// 产物视图：Markdown（默认）/ HTML（消毒） / 图片 / CSV / JSON。
// 文本走 React 转义；HTML 仅渲染本地工具报表，先剥离 script/iframe/事件属性再显示。

function sanitizeHtml(html: string): string {
  return html
    .replace(/<\s*(script|iframe|object|embed|style)[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*(script|iframe|object|embed)[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "");
}

function renderInline(text: string) {
  // 极简行内：加粗与行内代码，其余由 React 转义
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((p, i) => {
    if (p.startsWith("**") && p.endsWith("**")) return <strong key={i}>{p.slice(2, -2)}</strong>;
    if (p.startsWith("`") && p.endsWith("`")) return <code key={i}>{p.slice(1, -1)}</code>;
    return <span key={i}>{p}</span>;
  });
}

function MarkdownView({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: React.ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) { code.push(lines[i]); i++; }
      i++;
      out.push(<pre key={i} className="art-code">{code.join("\n")}</pre>);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const Tag = (`h${Math.min(h[1].length + 1, 5)}`) as "h2" | "h3" | "h4" | "h5";
      out.push(<Tag key={i}>{renderInline(h[2])}</Tag>);
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, "")); i++;
      }
      out.push(<ul key={i}>{items.map((t, k) => <li key={k}>{renderInline(t)}</li>)}</ul>);
      continue;
    }
    if (line.includes("|") && /^\s*\|?[\s:-]+\|/.test(lines[i + 1] ?? "")) {
      const cells = (s: string) => s.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|")) { rows.push(cells(lines[i])); i++; }
      out.push(
        <table key={i} className="art-table">
          <thead><tr>{head.map((c, k) => <th key={k}>{renderInline(c)}</th>)}</tr></thead>
          <tbody>{rows.map((r, k) => <tr key={k}>{r.map((c, j) => <td key={j}>{renderInline(c)}</td>)}</tr>)}</tbody>
        </table>
      );
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*[-*]\s)/.test(lines[i])) {
      para.push(lines[i]); i++;
    }
    out.push(<p key={i}>{renderInline(para.join(" "))}</p>);
  }
  return <div className="art-markdown">{out}</div>;
}

function TableView({ text, mime }: { text: string; mime: string }) {
  if (mime.includes("json")) {
    try {
      const v = JSON.parse(text);
      const rows = Array.isArray(v) ? v : [v];
      const keys = [...new Set(rows.flatMap((r) => r && typeof r === "object" ? Object.keys(r) : ["value"]))];
      return (
        <table className="art-table">
          <thead><tr>{keys.map((k) => <th key={k}>{k}</th>)}</tr></thead>
          <tbody>{rows.slice(0, 100).map((r, i) => (
            <tr key={i}>{keys.map((k) => (
              <td key={k}>{r && typeof r === "object" ? String(r[k] ?? "") : String(r)}</td>
            ))}</tr>
          ))}</tbody>
        </table>
      );
    } catch { /* 非标准 JSON 退化成原文 */ }
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim()).slice(0, 101);
  const cells = (s: string) => s.split(",").map((c) => c.trim());
  const head = cells(lines[0] ?? "");
  return (
    <table className="art-table">
      <thead><tr>{head.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{lines.slice(1).map((l, i) => <tr key={i}>{cells(l).map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
    </table>
  );
}

// large=true 用于逐项审阅模式：图片直接大图呈现，无需「先点小图、再点放大」两步。
export default function ArtifactView({ content, large = false }: { content: ArtifactContent; large?: boolean }) {
  const [zoom, setZoom] = useState(false);
  const { row, text, base64 } = content;
  const isImage = row.kind === "image" || row.mime.startsWith("image/");
  // Tauri 环境走 asset:// 直读原文件（不经 base64 IPC），浏览器预览回退 data URL。
  const absPath = row.sourcePath || row.absPath;
  const dataUrl = isImage
    ? (isTauri() && absPath ? convertFileSrc(absPath)
      : (base64 ? `data:${row.mime};base64,${base64}` : null))
    : null;
  // 双缓冲：新图解码完成前保留上一张，避免切项时白屏闪烁（像「页面重开」）。
  const [shownSrc, setShownSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!dataUrl) { setShownSrc(null); return; }
    let alive = true;
    const img = new window.Image();
    img.onload = () => { if (alive) setShownSrc(dataUrl); };
    img.onerror = () => { if (alive) setShownSrc(dataUrl); };
    img.src = dataUrl;
    return () => { alive = false; };
  }, [dataUrl]);

  return (
    <div className={`art-view${large ? " art-large" : ""}`} data-testid="artifact-view" data-artifact-id={row.id}>
      <div className="srp-section-head">
        <span>{row.title} <span className="ver">· {row.mime} · {Math.round(row.sizeBytes / 1024)}KB</span></span>
        {!large && isImage && dataUrl && <button onClick={() => setZoom(true)}>{L("放大预览")}</button>}
      </div>
      {isImage && dataUrl ? (
        <div className="art-image-wrap"><img src={shownSrc || dataUrl} alt={row.title} className="art-image" /></div>
      ) : text !== null ? (
        row.mime.includes("html") ? (
          <div className="art-html" dangerouslySetInnerHTML={{ __html: sanitizeHtml(text) }} />
        ) : row.kind === "report" || row.mime.includes("markdown") ? (
          <MarkdownView text={text} />
        ) : row.kind === "dataset" || row.mime.includes("csv") || row.mime.includes("json") ? (
          <TableView text={text} mime={row.mime} />
        ) : (
          <pre className="art-code">{text}</pre>
        )
      ) : (
        <p className="srp-empty">{L("该产物暂无可预览内容")}</p>
      )}
      {zoom && dataUrl && (
        <div className="art-zoom" onClick={() => setZoom(false)} data-testid="artifact-zoom">
          <img src={dataUrl} alt={row.title} />
          <button onClick={() => setZoom(false)}>{L("关闭")}</button>
        </div>
      )}
    </div>
  );
}
