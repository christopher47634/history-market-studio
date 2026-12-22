#!/usr/bin/env node
// 从自托管的江山时序数据里去掉「州郡」图层（CHGIS / Hartwell 派生，仅限学术非商用）。
// 走势图背景本来就关着这一层（public/atlas/embed.js 的 HIDDEN_LAYERS），去掉后画面不变，还少下载一截。
// 只在更新 public/atlas/js/atlas_*.js 之后跑一次；重复跑没有影响。
// 用法：node scripts/strip-atlas-prefectures.mjs
import { readFileSync, writeFileSync } from "node:fs";

const PREFIX = "  const D = ";
for (const name of ["atlas_boot.js", "atlas_snapshots.js"]) {
  const file = new URL(`../public/atlas/js/${name}`, import.meta.url);
  const src = readFileSync(file, "utf8");
  const lines = src.split("\n");
  const at = lines.findIndex((l) => l.startsWith(PREFIX));
  if (at < 0) throw new Error(`${name}：找不到数据行，上游格式变了`);
  const D = JSON.parse(lines[at].slice(PREFIX.length).replace(/;\s*$/, ""));

  let removed = 0;
  for (const snap of Object.values(D.d)) {
    if (Array.isArray(snap)) continue;
    removed += snap.prefectures?.length ?? 0;
    if (snap.prefectures) snap.prefectures = [];
    delete snap.prefRef;
  }

  // 只留还在用的要素和边界环，重新编号。
  const feats = new Map(), rings = new Map();
  const useRing = (i) => { if (!rings.has(i)) rings.set(i, rings.size); return rings.get(i); };
  const useFeat = (i) => { if (!feats.has(i)) feats.set(i, feats.size); return feats.get(i); };
  const d = Object.fromEntries(Object.entries(D.d).map(([k, v]) => {
    if (Array.isArray(v)) return [k, v.map(useFeat)];
    return [k, Object.fromEntries(Object.entries(v).map(([sk, sv]) =>
      [sk, (sk === "polities" || sk === "regions") && Array.isArray(sv) ? sv.map(useFeat) : sv]))];
  }));
  const f = [...feats.keys()].map((i) => {
    const raw = D.f[i], sh = raw.shape;
    if (!sh) return raw;
    return { ...raw, shape: sh._p ? { ...sh, _p: sh._p.map(useRing) } : sh._m ? { ...sh, _m: sh._m.map((p) => p.map(useRing)) } : sh };
  });
  const r = [...rings.keys()].map((i) => D.r[i]);

  lines[at] = `${PREFIX}${JSON.stringify({ r, f, d })};`;
  const out = lines.join("\n").replace(/^ \* [\d,]+ unique rings shared across .*$/m, ` * ${r.length} unique rings, ${f.length} features, ${Object.keys(d).length} snapshots (prefecture layer removed).`);
  writeFileSync(file, out);
  console.log(`${name}：去掉 ${removed} 处州郡引用，要素 ${D.f.length} → ${f.length}，边界环 ${D.r.length} → ${r.length}，${(src.length / 1024).toFixed(0)} → ${(out.length / 1024).toFixed(0)} KB`);
}
