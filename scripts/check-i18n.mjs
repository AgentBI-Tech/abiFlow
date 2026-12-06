// 多语言一致性检查（只读）：zh/en 键集合一致、组件 L() 键都在字典中、
// 组件无残留硬编码中文（tr()/L() 的中文 fallback 与注释除外）、无硬编码 zh-CN 格式化。
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const I18N = path.join(ROOT, "src/i18n");
const zh = JSON.parse(fs.readFileSync(path.join(I18N, "zh.json"), "utf8"));
const en = JSON.parse(fs.readFileSync(path.join(I18N, "en.json"), "utf8"));
let fail = 0;
const check = (ok, label, detail = "") => {
  if (!ok) fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`);
};

const zk = Object.keys(zh).sort();
const ek = Object.keys(en).sort();
check(JSON.stringify(zk) === JSON.stringify(ek), "zh/en 键集合一致", `${zk.length}/${ek.length}`);
if (fail === 0) check(zk.length >= 270, "字典键数 >= 270", String(zk.length));

// 范围：src/components 下所有组件 + App.tsx（2026-12-06 纳入，防核心界面层出现硬编码中文）。
const files = fs.readdirSync(path.join(ROOT, "src/components")).filter((f) => f.endsWith(".tsx"));
const uniq = [
  ...files.map((f) => path.join(ROOT, "src/components", f)),
  path.join(ROOT, "src/App.tsx"),
];
// 数据字段而非界面文案：新建 SOP 演示定义的 goal 会落库，不能随界面语言变。
const DATA_LITERALS = new Set(["汇总上游并给出建议"]);
const used = new Set();
const leftovers = [];
const badLocale = [];

for (const f of uniq) {
  const lines = fs.readFileSync(f, "utf8").split("\n");
  // 组件顶部的常量是字典源串（zh 原文），在渲染期经 L() 翻译；只检查组件函数体里的硬编码。
  const bodyStart = lines.findIndex((l) => l.startsWith("export default function"));
  lines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("{/*")) return;
    for (const m of line.matchAll(/L\("((?:[^"\\]|\\.)*)"\)/g)) used.add(m[1]);
    if (/toLocale(?:String|TimeString)\("zh-CN"/.test(line)) badLocale.push(`${path.basename(f)}:${i + 1}`);
    if (bodyStart >= 0 && i < bodyStart) return;
    // 去掉 L()/tr() 的中文 fallback 与英文 key 后再查残留中文
    let rest = line.replace(/L\("((?:[^"\\]|\\.)*)"\)/g, "");
    rest = rest.replace(/tr\("[^"]+",\s*"((?:[^"\\]|\\.)*)"\)/g, "");
    rest = rest.replace(/\/\/[^\n]*$/, "").replace(/\/\*.*?\*\//g, "");
    if (/[\u4e00-\u9fff]/.test(rest) && ![...DATA_LITERALS].some((s) => rest.includes(s))) {
      leftovers.push(`${path.basename(f)}:${i + 1} ${rest.trim().slice(0, 80)}`);
    }
  });
}

const missing = [...used].filter((k) => !(k in en) || !(k in zh));
check(missing.length === 0, "组件 L() 键都在字典中", missing.length ? missing.slice(0, 5).join(" | ") : `${used.size} keys`);
check(leftovers.length === 0, "组件无残留硬编码中文", leftovers.length ? leftovers.slice(0, 8).join(" | ") : "none");
check(badLocale.length === 0, "无硬编码 zh-CN 时间格式化", badLocale.length ? badLocale.join(" | ") : "none");

console.log(`\n${fail === 0 ? "ALL PASS" : fail + " FAILED"}`);
process.exit(fail === 0 ? 0 : 1);
