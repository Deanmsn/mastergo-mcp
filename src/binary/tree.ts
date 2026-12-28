/**
 * 节点索引图缓存、节点类型解码（legacy / modern 多阶段）、按需子树构建与组件扫描。
 *
 * 性能设计：
 *   - 同一 Buffer 的全量节点图（byId / geomEnd / format / typeOf / childrenByParent / anchoredTo）
 *     经 WeakMap 缓存一次，后续任意画板/页面查询跳过 50–106MB 线性扫描；
 *   - `parsePageTree` 仅对目标页面可达子树节点执行几何/文本/标志解码（不再对全文件 295k 节点逐个解码）；
 *   - `findPageIdForNode` 直接沿缓存的 parent/anchor O(深度) 反查所属页面（<0.1ms）。
 */

import { parsePageBlocks } from "../page-index.js";
import { ID_RE, isStrictNodeIdBytes, plausibleTag, readCstr } from "./codec.js";
import {
  parseAutoLayout,
  parseIndividualStrokeWeights,
  parseNodeFlags,
  parseNodeGeometry,
  parseTextNode,
} from "./geometry.js";
import { getAllTextStyleMap, getGradientTable, getNodeEffectTable, getPaintTable } from "./tables.js";
import type {
  LocalComponent,
  NodeAutoLayout,
  NodeFormat,
  PageTree,
  RawRec,
  TreeNode,
} from "./types.js";

const TYPE_1C: Record<number, string> = {
  0x08: "TEXT",
  0x04: "ELLIPSE",
  0x03: "RECTANGLE",
  0x0a: "SLICE",
  0x02: "LINE",
  0x01: "PEN",
};

function parseRawRecord(buf: Buffer, pos: number, pageIdSet: Set<string>, shortPageIds?: Set<string>): RawRec {
  const isNodeOrPageId = (s: string) => ID_RE.test(s) || (shortPageIds?.has(s) ?? false);
  const p0 = pos + 1;
  const c = readCstr(buf, p0);
  const id = c ? c.s : "";
  let p = c ? c.next : p0;
  let parent: string | null = null;
  let name = "";
  let typeRaw: string | null = null;
  let isGuide = false;

  for (let k = 0; k < 8; k++) {
    if (p >= buf.length) break;
    const key = buf[p];
    // 画板参考线（GUIDE）识别：`01 <id>\0 02 <artboardId>\0 03 <pageId>\0 04 <4B 紧凑浮点> [05 <0|1>] 06 01 00`
    if (key === 0x04 && typeRaw !== null && pageIdSet.has(typeRaw) && p + 7 <= buf.length && plausibleTag(buf[p + 1])) {
      let q = p + 5;
      if (q + 1 < buf.length && buf[q] === 0x05 && buf[q + 1] <= 0x02) q += 2;
      if (q + 2 < buf.length && buf[q] === 0x06 && buf[q + 1] === 0x01 && buf[q + 2] === 0x00) {
        isGuide = true;
        break;
      }
    }
    if (key === 0x02 || key === 0x03 || key === 0x04) {
      const v = readCstr(buf, p + 1);
      if (!v) break;
      if (key === 0x02) {
        if (v.s === "") parent = null;
        else if (isNodeOrPageId(v.s)) parent = v.s;
        else name = v.s;
      } else if (key === 0x03) typeRaw = v.s;
      else if (key === 0x04) name = v.s;
      p = v.next;
    } else break;
  }
  const geomPos = p;

  // 导出切图配置（exportSettings）识别：无 04 name，紧跟 `06 <4B 紧凑浮点 scale> [07 <1B>] 08 <后缀 C 串如 "@2x">\0`
  if (!isGuide && name === "" && parent !== null && p + 8 < buf.length && buf[p] === 0x06 && plausibleTag(buf[p + 1])) {
    let q = p + 5;
    if (q + 1 < buf.length && buf[q] === 0x07 && buf[q + 1] <= 0x05) q += 2;
    if (q + 2 < buf.length && buf[q] === 0x08) {
      const suf = readCstr(buf, q + 1);
      if (suf && suf.s.length <= 24 && suf.next < buf.length && (buf[suf.next] === 0x09 || buf[suf.next] === 0x00)) {
        isGuide = true; // 非视觉图层元数据，不挂入父子节点树
      }
    }
  }

  let anchor: string | null = null;
  if (!isGuide && parent === null) {
    const end = Math.min(buf.length, p + 400);
    for (let s = p; s < end; s++) {
      if (buf[s] === 0x1b && s + 1 < buf.length) {
        const a = readCstr(buf, s + 1);
        if (a && isNodeOrPageId(a.s)) { anchor = a.s; break; }
      }
    }
  }
  return { id, parent, name, typeRaw, pos, geomPos, anchor, ...(isGuide ? { isGuide: true } : {}) };
}

function findTypeBlock(buf: Buffer, geomPos: number, end: number): number {
  for (let p = geomPos; p + 4 < end; p++) if (buf[p] === 0x1c) return p;
  return -1;
}

function findContainerBlock(buf: Buffer, geomPos: number, end: number): number {
  for (let p = geomPos; p + 4 < end; p++) {
    if (buf[p] === 0x1c && buf[p + 1] === 0x07 && buf[p + 2] === 0x01) return p;
  }
  return -1;
}

function detectNodeFormat(
  buf: Buffer,
  segments: Array<{ geomPos: number; end: number }>,
): NodeFormat {
  let total = 0;
  let modern = 0;
  for (const s of segments) {
    const p = findTypeBlock(buf, s.geomPos, s.end);
    if (p < 0) continue;
    total++;
    if (buf[p + 1] === 0x07 && buf[p + 2] === 0x01 && buf[p + 3] === 0x01) modern++;
  }
  return total > 0 && modern / total > 0.1 ? "modern" : "legacy";
}

function hasSelfUkey(buf: Buffer, geomPos: number, end: number, selfId: string): boolean {
  if (end <= geomPos) return false;
  return buf.subarray(geomPos, end).indexOf(Buffer.from(`+${selfId}\0`)) >= 0;
}

function findComponentRef(buf: Buffer, geomPos: number, end: number): string | null {
  for (let p = geomPos; p + 1 < end; p++) {
    if (buf[p] !== 0x1a) continue;
    const s = readCstr(buf, p + 1);
    if (s && ID_RE.test(s.s)) return s.s;
  }
  return null;
}

function containerBody05(buf: Buffer, cp: number, end: number): number | null {
  for (let p = cp + 4; p + 1 < end; p++) {
    if (buf[p] === 0x05) return buf[p + 1];
  }
  return null;
}

function hasAny1c(buf: Buffer, geomPos: number, end: number): boolean {
  for (let p = geomPos; p < end; p++) if (buf[p] === 0x1c) return true;
  return false;
}

function decodeModernLeaf(buf: Buffer, geomPos: number, end: number): string | null {
  let complex: { p: number; t: string } | null = null;
  let last: string | null = null;
  for (let p = geomPos; p + 1 < end; p++) {
    if (buf[p] !== 0x1c) continue;
    const t = TYPE_1C[buf[p + 1]];
    if (!t) continue;
    if (p - geomPos > 150) continue;
    last = t;
    if (t === "PEN" || t === "TEXT" || t === "ELLIPSE" || t === "SLICE") {
      if (!complex || p < complex.p) complex = { p, t };
    }
  }
  if (complex) return complex.t;
  return last;
}

function decodeModernContainer(buf: Buffer, p: number, end: number): string | null {
  if (buf[p + 3] === 0x00) return "GROUP";
  if (containerBody05(buf, p, end) === 1) return "COMPONENT";
  return null;
}

function decodeNodeType(
  buf: Buffer,
  geomPos: number,
  end: number,
  selfId: string,
  format: NodeFormat,
): string | null {
  if (format === "modern") {
    const cp = findContainerBlock(buf, geomPos, end);
    if (cp >= 0 && cp - geomPos <= 150) return decodeModernContainer(buf, cp, end);
    return decodeModernLeaf(buf, geomPos, end);
  }

  for (let p = geomPos; p + 1 < end; p++) {
    if (buf[p] !== 0x1c) continue;
    const b = buf[p + 1];
    const leaf = TYPE_1C[b];
    if (leaf) return leaf;
    if (b === 0x07 && format === "legacy") {
      const c = buf[p + 2];
      if (c === 0x01 && hasSelfUkey(buf, geomPos, end, selfId)) return "COMPONENT";
      if (c === 0x06) return "INSTANCE";
      if (c === 0x03 || c === 0x09 || c === 0x0a) return "FRAME";
      if (c === 0x01 && buf[p + 3] === 0x00) {
        const e = buf[p + 4];
        if (e === 0x04 || e === 0x09 || e === 0x0a) return "GROUP";
        if (e === 0x02) return "BOOLEAN_OPERATION";
      }
    }
  }
  return null;
}

interface NodeGraph {
  pageIdSet: Set<string>;
  shortPageIds: Set<string>;
  byId: Map<string, RawRec>;
  byPos: RawRec[];
  geomEnd: Map<string, number>;
  format: NodeFormat;
  typeOf: Map<string, string | null>;
  /** 严格按 r.parent 归组（已按字节出现顺序排序） */
  childrenByParent: Map<string, string[]>;
  /** r.parent===null 时按 r.anchor 归组（已按字节出现顺序排序） */
  anchoredTo: Map<string, string[]>;
  /** 按需缓存的母版 autoLayout，供实例内部节点回填 */
  masterAutoLayoutCache: Map<string, NodeAutoLayout | null>;
  /** 按需缓存的母版单边描边，供实例内部节点回填 */
  masterStrokeWeightsCache: Map<string, [number, number, number, number] | null>;
}

const nodeGraphCache = new WeakMap<Buffer, NodeGraph>();

function buildNodeGraph(buf: Buffer, extraShortPageId?: string): NodeGraph {
  const byId = new Map<string, RawRec>();
  const pageIdSet = new Set(parsePageBlocks(buf).map((p) => p.id));
  if (extraShortPageId && /^[A-Za-z0-9]+$/.test(extraShortPageId)) {
    pageIdSet.add(extraShortPageId);
  }
  const shortPageIds = new Set([...pageIdSet].filter((id) => !ID_RE.test(id)));
  const hasShortPageIds = shortPageIds.size > 0;

  const bufLen = buf.length;
  for (let i = 0; i < bufLen; i++) {
    if (buf[i] !== 0x01) continue;
    let e = i + 1;
    const eLim = Math.min(bufLen, i + 66);
    while (e < eLim && buf[e] !== 0) e++;
    if (e >= eLim) continue;
    const len = e - (i + 1);
    if (len < 1 || len > 64) continue;
    // 先查紧跟字节必须是 02/03/04，再做零分配字节 ID 校验，挡掉 99.5% 噪声零 UTF-8 分配
    if (e + 1 >= bufLen) continue;
    const nx = buf[e + 1];
    if (nx !== 0x02 && nx !== 0x03 && nx !== 0x04) continue;
    const isStrict = isStrictNodeIdBytes(buf, i + 1, e);
    if (!isStrict && !hasShortPageIds) continue;
    const cand = buf.subarray(i + 1, e).toString("utf8");
    if (!isStrict && !shortPageIds.has(cand)) continue;
    if (byId.has(cand)) { i = e; continue; }
    const rec = parseRawRecord(buf, i, pageIdSet, hasShortPageIds ? shortPageIds : undefined);
    byId.set(cand, rec);
    i = e;
  }

  const byPos = [...byId.values()].sort((a, b) => a.pos - b.pos);
  const geomEnd = new Map<string, number>();
  for (let i = 0; i < byPos.length; i++) {
    const next = i + 1 < byPos.length ? byPos[i + 1].pos : buf.length;
    geomEnd.set(byPos[i].id, next);
  }

  const format = detectNodeFormat(
    buf,
    byPos.map((r) => ({ geomPos: r.geomPos, end: geomEnd.get(r.id) ?? buf.length })),
  );

  const typeOf = new Map<string, string | null>();
  if (format === "modern") {
    const feat = new Map<string, { b3: number; ref: string | null; no1c: boolean }>();
    for (const [id, r] of byId) {
      const end = geomEnd.get(id) ?? buf.length;
      typeOf.set(id, decodeNodeType(buf, r.geomPos, end, id, format));
      const cpRaw = findContainerBlock(buf, r.geomPos, end);
      const cp = cpRaw >= 0 && cpRaw - r.geomPos <= 150 ? cpRaw : -1;
      feat.set(id, {
        b3: cp >= 0 ? buf[cp + 3] : -1,
        ref: cp >= 0 ? findComponentRef(buf, r.geomPos, end) : null,
        no1c: end > r.geomPos && !hasAny1c(buf, r.geomPos, end),
      });
    }
    const kids = new Map<string, string[]>();
    for (const [id, r] of byId) {
      const p = r.parent ?? "";
      const arr = kids.get(p);
      if (arr) arr.push(id);
      else kids.set(p, [id]);
    }
    const isC = (id: string, t: string): boolean => typeOf.get(id) === t;
    const isUndef = (id: string): boolean => !typeOf.has(id) || typeOf.get(id) === null;

    // 所有已知页面根固定为 PAGE（避免被 pass3 误判为 FRAME）
    for (const pid of pageIdSet) {
      if (byId.has(pid)) typeOf.set(pid, "PAGE");
    }

    for (let round = 0; round < 100; round++) {
      let changed = 0;
      for (const [id, r] of byId) {
        const f = feat.get(id)!;
        if (!isUndef(id) || f.b3 !== 0x01 || f.ref !== null) continue;
        const p = r.parent;
        if (!(p === null || isC(p, "GROUP") || isC(p, "COMPONENT_SET"))) continue;
        const ch = kids.get(id) ?? [];
        if (ch.length === 0) continue;
        if (ch.every((c) => isC(c, "COMPONENT"))) {
          typeOf.set(id, "COMPONENT_SET");
          changed++;
        }
      }
      if (changed === 0) break;
    }

    const chainEnd = (id0: string): string => {
      const seen = new Set<string>([id0]);
      let cur = id0;
      for (let i = 0; i < 40; i++) {
        const f = feat.get(cur);
        if (!f) return "NOBIN";
        const t = typeOf.get(cur);
        if (t === "COMPONENT" || t === "COMPONENT_SET") return "COMPONENT";
        if (t === "FRAME" || t === "GROUP") return "FRAME";
        if (f.ref === null) return f.no1c ? "DEF" : "FRAME_PRED";
        if (seen.has(f.ref)) return "LOOP";
        seen.add(f.ref);
        cur = f.ref;
      }
      return "LOOP";
    };
    for (const id of byId.keys()) {
      const f = feat.get(id)!;
      if (!isUndef(id) || f.b3 !== 0x01 || f.ref === null) continue;
      const e = chainEnd(id);
      if (e === "COMPONENT" || e === "DEF") typeOf.set(id, "INSTANCE");
      else if (e === "FRAME" || e === "FRAME_PRED") typeOf.set(id, "FRAME");
    }

    for (const id of byId.keys()) {
      const f = feat.get(id)!;
      if (isUndef(id) && f.b3 === 0x01) typeOf.set(id, "FRAME");
    }
  } else {
    for (const [id, r] of byId) {
      const end = geomEnd.get(id) ?? buf.length;
      typeOf.set(id, decodeNodeType(buf, r.geomPos, end, id, format));
    }
  }

  // 预建父子映射（byPos 已按字节偏移升序，故 push 即有序；跳过画板参考线 GUIDE 与页面根自身）
  const childrenByParent = new Map<string, string[]>();
  const anchoredTo = new Map<string, string[]>();
  for (const r of byPos) {
    if (r.isGuide || pageIdSet.has(r.id)) continue;
    if (r.parent !== null) {
      if (r.parent === r.id) continue;
      const arr = childrenByParent.get(r.parent);
      if (arr) arr.push(r.id);
      else childrenByParent.set(r.parent, [r.id]);
    } else if (r.anchor !== null && r.anchor !== r.id) {
      const arr = anchoredTo.get(r.anchor);
      if (arr) arr.push(r.id);
      else anchoredTo.set(r.anchor, [r.id]);
    }
  }

  return {
    pageIdSet,
    shortPageIds,
    byId,
    byPos,
    geomEnd,
    format,
    typeOf,
    childrenByParent,
    anchoredTo,
    masterAutoLayoutCache: new Map(),
    masterStrokeWeightsCache: new Map(),
  };
}

function getNodeGraph(buf: Buffer, pageId?: string): NodeGraph {
  const cached = nodeGraphCache.get(buf);
  const needExtraShort =
    pageId !== undefined &&
    !ID_RE.test(pageId) &&
    /^[A-Za-z0-9]+$/.test(pageId) &&
    (!cached || !cached.shortPageIds.has(pageId));
  if (cached && !needExtraShort) return cached;
  const g = buildNodeGraph(buf, needExtraShort ? pageId : undefined);
  nodeGraphCache.set(buf, g);
  return g;
}

/**
 * 给定任意节点 ID，沿缓存的 parent / anchor 链路 O(深度) 反查所属页面 ID。
 * 若该节点本身即为页面 ID 则直接返回；找不到返回 null。
 */
export function findPageIdForNode(buf: Buffer, nodeId: string): string | null {
  const graph = getNodeGraph(buf, nodeId);
  if (graph.pageIdSet.has(nodeId)) return nodeId;
  if (!graph.byId.has(nodeId)) return null;

  let cur: string | null = nodeId;
  const seen = new Set<string>();
  for (let step = 0; step < 256 && cur; step++) {
    if (graph.pageIdSet.has(cur)) return cur;
    if (seen.has(cur)) break;
    seen.add(cur);
    const rec = graph.byId.get(cur);
    if (!rec) break;
    if (rec.parent) cur = rec.parent;
    else if (rec.anchor) cur = rec.anchor;
    else break;
  }
  return null;
}

/**
 * 从全量 /data 二进制中解析出以 pageId 为根的节点树。
 * 文件级节点图与各类定义表按 Buffer 缓存复用，仅对本页可达子树解码几何与文本。
 */
export function parsePageTree(buf: Buffer, pageId: string): PageTree {
  const graph = getNodeGraph(buf, pageId);
  const pageRec = graph.byId.get(pageId);
  if (!pageRec) throw new Error(`二进制中未找到页面记录：${pageId}`);

  // 1. 先沿缓存的父子关系收集本页可达子树（深度优先，顺序与旧实现完全一致）
  const keep = new Set<string>();
  const stack = [pageId];
  const order: string[] = [];
  const childIdsOf = new Map<string, string[]>();

  while (stack.length) {
    const cur = stack.pop()!;
    if (keep.has(cur)) continue;
    keep.add(cur);
    if (!graph.byId.has(cur)) continue;
    order.push(cur);

    let kids: string[];
    if (cur === pageId) {
      const direct = graph.childrenByParent.get(pageId);
      const anchored = graph.anchoredTo.get(pageId);
      if (direct && anchored) {
        kids = [...direct, ...anchored].sort(
          (a, b) => (graph.byId.get(a)?.pos ?? 0) - (graph.byId.get(b)?.pos ?? 0),
        );
      } else {
        kids = direct ?? anchored ?? [];
      }
    } else {
      kids = graph.childrenByParent.get(cur) ?? [];
    }
    childIdsOf.set(cur, kids);
    for (const k of kids) stack.push(k);
  }

  // 2. 取缓存的文件级定义表，仅对本页可达节点解码标志 / 几何 / 文本
  const paintMap = getPaintTable(buf);
  const gradientMap = getGradientTable(buf);
  const effectMap = getNodeEffectTable(buf);
  const textStyleMap = getAllTextStyleMap(buf);

  const tnodes = new Map<string, TreeNode>();
  for (const id of order) {
    const r = graph.byId.get(id)!;
    let parent = r.parent;
    if (parent === null && r.anchor && r.anchor === pageId) {
      parent = pageId;
    }
    const end = graph.geomEnd.get(id) ?? buf.length;
    const type = id === pageId && graph.format === "modern" ? "PAGE" : (graph.typeOf.get(id) ?? null);
    const flags = parseNodeFlags(buf, r.geomPos, end);
    const node: TreeNode = {
      id,
      name: r.name,
      parent,
      typeRaw: r.typeRaw,
      anchor: r.anchor,
      type,
      isVisible: flags.isVisible,
      geometry: parseNodeGeometry(buf, r.geomPos, end, type, paintMap, gradientMap, effectMap),
    };
    if (flags.isMask) node.isMask = true;
    if (type === "TEXT") {
      node.text = parseTextNode(buf, r.geomPos, end, textStyleMap, paintMap);
    }
    tnodes.set(id, node);
  }

  // 3. 实例内部节点母版回填（autoLayout + 单边描边 strokeWeights，支持跨页母版按需缓存）
  for (const node of tnodes.values()) {
    const slash = node.id.lastIndexOf("/");
    if (slash < 0) continue;
    const masterId = node.id.slice(slash + 1);

    if (node.geometry.autoLayout === null) {
      const inPageMaster = tnodes.get(masterId);
      if (inPageMaster?.geometry.autoLayout) {
        node.geometry.autoLayout = { ...inPageMaster.geometry.autoLayout };
      } else {
        let masterAl = graph.masterAutoLayoutCache.get(masterId);
        if (masterAl === undefined) {
          const mRec = graph.byId.get(masterId);
          if (mRec) {
            const mEnd = graph.geomEnd.get(masterId) ?? buf.length;
            masterAl = parseAutoLayout(buf, mRec.geomPos, mEnd);
          } else {
            masterAl = null;
          }
          graph.masterAutoLayoutCache.set(masterId, masterAl);
        }
        if (masterAl) node.geometry.autoLayout = { ...masterAl };
      }
    }

    if (!node.geometry.strokeWeights && node.geometry.strokes.length > 0) {
      const inPageMaster = tnodes.get(masterId);
      if (inPageMaster?.geometry.strokeWeights) {
        node.geometry.strokeWeights = [...inPageMaster.geometry.strokeWeights];
      } else {
        let masterSw = graph.masterStrokeWeightsCache.get(masterId);
        if (masterSw === undefined) {
          const mRec = graph.byId.get(masterId);
          if (mRec) {
            const mEnd = graph.geomEnd.get(masterId) ?? buf.length;
            masterSw = parseIndividualStrokeWeights(buf, mRec.geomPos, mEnd);
          } else {
            masterSw = null;
          }
          graph.masterStrokeWeightsCache.set(masterId, masterSw);
        }
        if (masterSw) node.geometry.strokeWeights = [...masterSw];
      }
    }
  }

  const children: Record<string, TreeNode[]> = {};
  for (const [id, kids] of childIdsOf) {
    children[id] = kids.map((k) => tnodes.get(k)!).filter(Boolean);
  }
  const nodes = order.map((id) => tnodes.get(id)!);
  const root = tnodes.get(pageId)!;
  return { pageId, root, nodes, children };
}

/**
 * 整车扫描文件内所有 COMPONENT / COMPONENT_SET 节点（复用缓存的节点图与 paint 表）。
 */
export function listLocalComponents(buf: Buffer, fileId: string): LocalComponent[] {
  const graph = getNodeGraph(buf);
  const paintMap = getPaintTable(buf);
  const out: LocalComponent[] = [];

  for (const r of graph.byPos) {
    if (!ID_RE.test(r.id)) continue;
    const end = graph.geomEnd.get(r.id) ?? buf.length;
    let isContainer = false;
    for (let p = r.geomPos; p + 2 < end; p++) {
      if (buf[p] === 0x1c && buf[p + 1] === 0x07) { isContainer = true; break; }
    }
    if (!isContainer) continue;
    if (!hasSelfUkey(buf, r.geomPos, end, r.id)) continue;

    let prefix = fileId;
    {
      const needle = Buffer.from(`+${r.id}\0`);
      const idx = buf.subarray(r.geomPos, end).indexOf(needle);
      if (idx >= 0) {
        const s = r.geomPos + idx;
        let st = s;
        while (st > r.geomPos && buf[st - 1] !== 0 && buf[st - 1] !== 0x2b) st--;
        const plus = s >= 1 && buf[st - 1] === 0x2b;
        if (plus) {
          const fid = buf.subarray(r.geomPos, st - 1).toString("utf8");
          if (/\d+/.test(fid)) prefix = fid;
        }
      }
    }

    const g = parseNodeGeometry(buf, r.geomPos, end, "COMPONENT", paintMap);
    out.push({
      id: r.id,
      name: r.name,
      ukey: `${prefix}+${r.id}`,
      isExternal: prefix !== fileId,
      parentId: r.parent,
      pageId: r.anchor,
      width: g.width,
      height: g.height,
    });
  }

  return out;
}
