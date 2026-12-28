/**
 * 回归测试：节点树类型解码正确性守卫。
 *
 * 目标：火车票文件（公开，legacy 格式）的节点类型解码不退化。
 * 基线：随仓库入库的真值 train_ticket_truth.json（829 条，字段名 type），
 *       parsePageTree 逐 PAGE 根扫描全部节点，断言命中率达标、0 错判。
 *
 * 注意（/data 特性）：
 *   - 火车票文件 isPublic:true，**匿名即可下载**，CI 也能跑（无需 Cookie）。
 *   - /data 响应**不可字节复现**且**忽略 Range**，因此回归必须按「结构/类型」比对，
 *     不能 md5 / 整文件 diff。
 *
 * 运行：
 *   npm run test:regress
 *
 * 可选：本地已有快照时通过环境变量 MG_REGRESS_SRC 指向它，避免重复下载 47MB：
 *   MG_REGRESS_SRC="C:\\Users\\Reaper\\AppData\\Local\\Temp\\Trae\\tools\\mg_src.bin" npm run test:regress
 */
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import axios from "axios";
import {
  findPageIdForNode,
  parsePageTree,
  listLocalPaintStyles,
  listLocalTextStyles,
} from "../src/node-tree.ts";

// ---- 文件常量（火车票，公开）----
const FILE_KEY = "890c5c78-a533-4751-91ef-06e3fbb70d5e";
const BASE_URL = "https://mastergo.com";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 命中率阈值：低于此值失败（当前基线 828/828 = 100%，加个小裕量防未来退化影响置信） */
const HIT_RATIO_THRESHOLD = 0.99;
/** 允许的错判数硬上限：当前 0，任何新增错判都应被当成回归失败 */
const MAX_MISS = 0;

interface TruthNode {
  id: string;
  // ad_truth.json 用 t，mng_alltruth.json 用 type，统一兼容
  type?: string;
  t?: string;
  [k: string]: unknown;
}

/** 加载真值：返回 { id -> type }，以及全部 PAGE 根 id */
function loadTruth(): { pageRoots: string[]; typeOf: Map<string, string> } {
  const fp = path.join(__dirname, "..", "test", "fixtures", "train_ticket_truth.json");
  const raw = JSON.parse(readFileSync(fp, "utf8")) as { nodes: TruthNode[] };
  const pageRoots = new Set<string>();
  const typeOf = new Map<string, string>();
  for (const n of raw.nodes) {
    const t = n.type ?? n.t;
    if (!t) continue;
    typeOf.set(n.id, t);
    if (t === "PAGE") pageRoots.add(n.id);
  }
  return { pageRoots: [...pageRoots], typeOf };
}

/** 获取 /data 二进制：优先本地快照（MG_REGRESS_SRC），否则实时下载 */
async function fetchDataBinary(): Promise<Buffer> {
  const snapshot = process.env.MG_REGRESS_SRC;
  if (snapshot) {
    if (!existsSync(snapshot)) throw new Error(`MG_REGRESS_SRC 指向的文件不存在：${snapshot}`);
    return readFileSync(snapshot);
  }
  console.log(`[regress] 实时下载 /data/${FILE_KEY}（~47MB，首次较慢）...`);
  const res = await axios.get(`${BASE_URL}/data/${FILE_KEY}`, {
    params: { wv: "v3.2.1" },
    responseType: "arraybuffer",
    timeout: 120_000,
  });
  const buf = Buffer.from(res.data as ArrayBuffer);
  // 可选：缓存一份到本机，便于下次用 MG_REGRESS_SRC 复用
  const cache = process.env.MG_REGRESS_CACHE;
  if (cache) {
    writeFileSync(cache, buf);
    console.log(`[regress] 已缓存二进制到 ${cache}`);
  }
  return buf;
}

/** 断言类型命中返回 { hit, miss, missingTruth, checked }，不直接断言，交给 main */
function evaluate(buf: Buffer) {
  const { pageRoots, typeOf } = loadTruth();
  let checked = 0;
  let hit = 0;
  let miss = 0;
  let missingTruth = 0;
  const missExamples: string[] = [];

  for (const pageId of pageRoots) {
    const tree = parsePageTree(buf, pageId);
    for (const node of tree.nodes) {
      if (node.id === pageId) continue; // 页面根自身不做类型判别
      const want = typeOf.get(node.id);
      if (want === undefined) { missingTruth++; continue; }
      checked++;
      if (node.type === want) hit++;
      else {
        miss++;
        if (missExamples.length < 15) missExamples.push(`${node.id} want=${want} got=${node.type}`);
      }
    }
  }
  return { checked, hit, miss, missingTruth, missExamples };
}

async function main() {
  const buf = await fetchDataBinary();
  const r = evaluate(buf);
  const ratio = r.checked ? r.hit / r.checked : 1;

  console.log(`[regress] 节点类型解码回归`);
  console.log(`  checked   = ${r.checked}`);
  console.log(`  hit       = ${r.hit}`);
  console.log(`  miss      = ${r.miss}`);
  console.log(`  missingTruth(闲置) = ${r.missingTruth}`);
  console.log(`  命中率    = ${(ratio * 100).toFixed(2)}%  (阈值 ${HIT_RATIO_THRESHOLD * 100}%)`);
  if (r.miss && r.missExamples.length) {
    console.log("  错判示例：");
    for (const ex of r.missExamples) console.log("    " + ex);
  }

  const ok = r.miss <= MAX_MISS && ratio >= HIT_RATIO_THRESHOLD;
  console.log(ok ? "  ✅ PASS" : "  ❌ FAIL");

  const stylesOk = checkStyles(buf);
  const gradOk = checkNodeGradFills(buf);
  const fidelityOk = checkFidelityGuards(buf);
  if (!ok || !stylesOk || !gradOk || !fidelityOk) process.exit(1);
}

/**
 * 样式解码守卫：火车票（legacy 编码）的颜色/文字样式。
 *
 * 基线：本文件**自建** 4 个 paint 样式（浏览器 `getLocalPaintStyles()` 真值一致）、0 个文字样式；
 * 另有 86 个 paint / 4 个文字样式来自其订阅的团队库（ukey 前缀是别人的 fileId），
 * 2026-09 起这些库引用样式**也一并返回**（用 `isExternal`/`sourceFileId` 区分），故总数进基线。
 *
 * 这条守卫的意义：legacy 与 modern 是**两套 ukey 编码**，只测其中一个极易改坏另一个 ——
 * 历史上的 `list_styles` 漏检 bug 正是「在新编码上返回 0 条、在旧编码上看起来完全正常」。
 */
const EXPECTED_STYLES: Array<{ id: string; name: string; kind: string; hex?: string }> = [
  { id: "5377:50013", name: "渐变", kind: "GRADIENT" },
  // ⚠️ 样式名不等于色值（"f1f4fb" 这条实测存 f5f6f9，另一条名为 "1" 的才是 f1f4fb）；
  // 这里钉的是**解码值**，用于守 a,r,g,b 通道序与「0 值单字节」读取不退化。
  { id: "5481:060489", name: "f1f4fb", kind: "SOLID", hex: "f5f6f9" },
  { id: "5481:060533", name: "1", kind: "SOLID", hex: "f1f4fb" },
  { id: "5481:060542", name: "2", kind: "SOLID", hex: "f2faf9" },
];
/** 含库引用的总条数下限基线（外部订阅库会随时间增减，故仅设下限；本地自建仍严格精确断言） */
const MIN_PAINT_TOTAL = 90;
/**
 * 文字样式总数下限（2026-09-22 基线为 10，实时下载样本随外部订阅库增长可 >=10）。
 * 本文件自建仍严格断言为 0；外部库记录要求 name/fontSize/fontPostScriptName 齐全，
 * 其中至少 10 条带显式像素行高（部分外部库样式二进制省略 `05` 行高字段，属于 auto/null）。
 */
const MIN_TEXT_TOTAL = 10;

function checkStyles(buf: Buffer): boolean {
  const fileId = "115278536821990";
  const allPaint = listLocalPaintStyles(buf, fileId);
  const allText = listLocalTextStyles(buf, fileId);
  const styles = allPaint.filter((s) => !s.isExternal);
  const texts = allText.filter((s) => !s.isExternal);

  console.log(`[regress] 样式解码回归（legacy 编码）`);
  console.log(
    `  paint 样式 = ${styles.length} 本地 + ${allPaint.length - styles.length} 库引用` +
      `（基线 ${EXPECTED_STYLES.length} 本地 / ≥${MIN_PAINT_TOTAL} 总）`
  );
  console.log(
    `  文字样式   = ${texts.length} 本地 + ${allText.length - texts.length} 库引用` +
      `（基线 0 本地 / ≥${MIN_TEXT_TOTAL} 总）`
  );

  let ok =
    styles.length === EXPECTED_STYLES.length &&
    texts.length === 0 &&
    allPaint.length >= MIN_PAINT_TOTAL &&
    allText.length >= MIN_TEXT_TOTAL;

  // 来源标注必须自洽：sourceFileId 取自 ukey 前缀，isExternal 由它与 fileId 比较得出
  for (const s of [...allPaint, ...allText]) {
    if (s.sourceFileId !== s.ukey.split("+")[0]) {
      console.log(`  ❌ ${s.id} sourceFileId=${s.sourceFileId} 与 ukey 前缀不一致 (${s.ukey})`);
      ok = false;
    }
    if (s.isExternal !== (s.sourceFileId !== fileId)) {
      console.log(`  ❌ ${s.id} isExternal=${s.isExternal} 与 sourceFileId=${s.sourceFileId} 矛盾`);
      ok = false;
    }
  }

  // 文字样式条目必须核心字段齐全（锚点放宽后的注水防线）；二进制省略 05（auto 行高）时允许 lineHeight=null
  let textWithLh = 0;
  for (const t of allText) {
    if (t.lineHeight !== null) textWithLh++;
    if (!t.name || t.fontSize === null || !t.fontPostScriptName) {
      console.log(
        `  ❌ 文字样式 ${t.id} ${t.name} 字段不全: fs=${t.fontSize} lh=${t.lineHeight ? t.lineHeight.value : null} ps=${t.fontPostScriptName}`
      );
      ok = false;
    }
  }
  if (textWithLh < MIN_TEXT_TOTAL) {
    console.log(`  ❌ 带显式行高的文字样式不足：${textWithLh} < ${MIN_TEXT_TOTAL}`);
    ok = false;
  }

  for (const want of EXPECTED_STYLES) {
    const got = styles.find((s) => s.id === want.id);
    if (!got) {
      console.log(`  ❌ 缺少样式 ${want.id} ${want.name}`);
      ok = false;
      continue;
    }
    if (got.name !== want.name) {
      console.log(`  ❌ ${want.id} name: got=${JSON.stringify(got.name)} want=${JSON.stringify(want.name)}`);
      ok = false;
    }
    if (got.paints[0]?.kind !== want.kind) {
      console.log(`  ❌ ${want.id} kind: got=${got.paints[0]?.kind} want=${want.kind}`);
      ok = false;
    }
    if (want.hex) {
      const c = got.paints[0]?.color;
      const h = c ? [c.r, c.g, c.b].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("") : null;
      if (h !== want.hex) {
        console.log(`  ❌ ${want.id} 色值: got=${h}（${JSON.stringify(c)}）want=${want.hex}`);
        ok = false;
      }
      if (c && c.a !== 1) {
        console.log(`  ❌ ${want.id} alpha: got=${c.a} want=1（首通道即颜色 alpha）`);
        ok = false;
      }
    }
    // legacy 编码的 ukey 必须带 fileId 前缀，且被判定为本文件（未被误当外部引用）
    if (!got.ukey.startsWith(fileId + "+")) {
      console.log(`  ❌ ${want.id} ukey 前缀异常: ${got.ukey}`);
      ok = false;
    }
  }
  console.log(ok ? "  ✅ PASS" : "  ❌ FAIL");
  return ok;
}

/**
 * 节点级渐变 fill 守卫（2026-09）。
 *
 * 背景：节点记录里 `15 <refId>`（图元 fill）若 refId 命中渐变 paint 表，应直接复用渐变解码，
 * 输出 type/gradientStops/gradientHandlePositions，而不是退回 paintMap 得到 UNKNOWN/null。
 *
 * 基线（火车票公开文件「定稿5：首页火车票卡片」页面 1984:13313）：20 个渐变 fill 节点；
 * 抽查 3914:24830（RECTANGLE）的 fill 为 GRADIENT_LINEAR 双 stop、含手柄。
 */
function checkNodeGradFills(buf: Buffer): boolean {
  const pageId = "1984:13313";
  const tree = parsePageTree(buf, pageId);
  let gradNodes = 0;
  let unknownFills = 0;
  let ok = true;

  for (const n of tree.nodes) {
    const fills = n.geometry?.fills ?? [];
    for (const p of fills) {
      if (p.kind === "GRADIENT") gradNodes++;
      else if (p.kind === "UNKNOWN") unknownFills++;
    }
  }

  console.log(`[regress] 节点渐变 fill 解码回归`);
  console.log(`  gradient fill 项 = ${gradNodes}（基线 ≥ 150）`);
  console.log(`  UNKNOWN fill 项  = ${unknownFills}`);

  if (gradNodes < 150) {
    console.log(`  ❌ gradient fill 项过少（${gradNodes}）`);
    ok = false;
  }

  const probe = tree.nodes.find((n) => n.id === "3914:24830");
  const gp = probe?.geometry?.fills?.find((p) => p.kind === "GRADIENT");
  if (!gp || gp.type !== "GRADIENT_LINEAR" || !gp.gradientStops || gp.gradientStops.length < 2 || !gp.gradientHandlePositions) {
    console.log(`  ❌ 抽查节点 3914:24830 渐变 fill 结构异常: ${JSON.stringify(gp?.type)}`);
    ok = false;
  }

  console.log(ok ? "  ✅ PASS" : "  ❌ FAIL");
  return ok;
}

/**
 * 新增 UI 还原字段与快速反查守卫（isMask / effects / 容器与混合圆角 / IMAGE / 文本行高与多色 runs / findPageIdForNode）。
 */
function checkFidelityGuards(buf: Buffer): boolean {
  let ok = true;
  const bad = (msg: string) => {
    console.log(`  ❌ ${msg}`);
    ok = false;
  };

  console.log(`[regress] UI 还原精度与缓存反查回归`);

  // 1. 对照 train_ticket_truth.json 守 isMask（9/9）、effects（68/68 含类型）、混合圆角与容器圆角
  const fp = path.join(__dirname, "..", "test", "fixtures", "train_ticket_truth.json");
  const raw = JSON.parse(readFileSync(fp, "utf8")) as { nodes: Array<Record<string, any>> };
  const pageRoots = raw.nodes.filter((n) => n.type === "PAGE").map((n) => n.id as string);
  const parsedById = new Map<string, any>();
  for (const pid of pageRoots) {
    for (const n of parsePageTree(buf, pid).nodes) parsedById.set(n.id, n);
  }

  let maskTP = 0, maskFP = 0, maskFN = 0;
  let effTP = 0, effFP = 0, effFN = 0, effTypeHit = 0;
  for (const tn of raw.nodes) {
    const pn = parsedById.get(tn.id);
    if (!pn || tn.type === "PAGE") continue;
    const wantMask = tn.isMask === true;
    const gotMask = pn.isMask === true;
    if (wantMask && gotMask) maskTP++;
    else if (!wantMask && gotMask) maskFP++;
    else if (wantMask && !gotMask) maskFN++;

    const wantEff = Array.isArray(tn.effects) && tn.effects.length > 0;
    const gotEff = (pn.geometry?.effects ?? []).length > 0;
    if (wantEff && gotEff) {
      effTP++;
      if (pn.geometry.effects[0].type === tn.effects[0].type) effTypeHit++;
    } else if (!wantEff && gotEff) effFP++;
    else if (wantEff && !gotEff) effFN++;
  }
  console.log(`  isMask  = TP:${maskTP} FP:${maskFP} FN:${maskFN}（基线 9/0/0）`);
  console.log(`  effects = TP:${effTP} FP:${effFP} FN:${effFN} 类型命中:${effTypeHit}/${effTP}（基线 68/0/0）`);
  if (maskTP !== 9 || maskFP !== 0 || maskFN !== 0) bad(`isMask 退化: TP=${maskTP} FP=${maskFP} FN=${maskFN}`);
  if (effTP !== 68 || effFP !== 0 || effFN !== 0 || effTypeHit !== 68) {
    bad(`effects 退化: TP=${effTP} FP=${effFP} FN=${effFN} typeHit=${effTypeHit}`);
  }

  // 2. 容器混合圆角与 RECTANGLE 混合圆角抽查
  const r1 = parsedById.get("10371:87814")?.geometry?.cornerRadius;
  const r2 = parsedById.get("10371:87815")?.geometry?.cornerRadius;
  const c1 = parsedById.get("10371:95196")?.geometry?.cornerRadius;
  if (JSON.stringify(r1) !== JSON.stringify([0, 2, 0, 0])) bad(`RECTANGLE 10371:87814 混合圆角异常: ${JSON.stringify(r1)}`);
  if (JSON.stringify(r2) !== JSON.stringify([0, 0, 2, 0])) bad(`RECTANGLE 10371:87815 混合圆角异常: ${JSON.stringify(r2)}`);
  if (JSON.stringify(c1) !== JSON.stringify([45, 10, 0, 45])) bad(`FRAME 10371:95196 容器圆角异常: ${JSON.stringify(c1)}`);

  // 3. TEXT 完整文案与 0e!=px 防回归 + IMAGE 填料 + findPageIdForNode
  const t1984 = parsePageTree(buf, "1984:13313");
  const txt = t1984.nodes.find((n) => n.id === "1984:14146");
  if (!txt?.text || txt.text.characters !== "9:41" || txt.text.fontSize !== 28 || txt.text.lineHeight !== null) {
    bad(`TEXT 1984:14146 解析异常（防 0e 误作 1px 行高）: ${JSON.stringify(txt?.text)}`);
  }
  const imgFills = t1984.nodes.flatMap((n) => n.geometry.fills).filter((f) => f.kind === "IMAGE");
  const imgWithRef = imgFills.filter((f) => typeof f.imageRef === "string" && f.imageRef.length >= 8);
  console.log(`  IMAGE 填料 = ${imgFills.length}（含 imageRef: ${imgWithRef.length}，基线 ≥ 50）`);
  if (imgFills.length < 50 || imgWithRef.length !== imgFills.length) {
    bad(`IMAGE 填料解码异常: total=${imgFills.length}, withRef=${imgWithRef.length}`);
  }
  const located = findPageIdForNode(buf, "3914:24830");
  if (located !== "1984:13313") bad(`findPageIdForNode(3914:24830) got=${located} want=1984:13313`);

  console.log(ok ? "  ✅ PASS" : "  ❌ FAIL");
  return ok;
}

main().catch((err) => {
  console.error("[regress] 运行失败：", err);
  process.exit(1);
});