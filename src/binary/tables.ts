/**
 * MasterGo 文件级定义表解析 + WeakMap<Buffer, FileTables> 缓存。
 *
 * 同一份 `/data/{fileKey}` Buffer（可达 50–106MB）在生命周期内只需扫描一次各类全量表
 * （paint / gradient / effect / textStyle / styleIndex），供多画板查询与各 list_* 工具复用；
 * 当 MasterGoClient.fullDataCache 淘汰 Buffer 后，WeakMap 条目随 GC 自动释放。
 */

import {
  ID_RE,
  PAINT_ID_RE,
  UKEY_RE,
  decFloat,
  isPaintIdBytes,
  isStrictNodeIdBytes,
  readCompactFloat,
  readCstr,
  readCstrShort,
  readEffectTypeName,
  readFloatOrZero,
  splitFontName,
} from "./codec.js";
import type {
  EffectItem,
  GradientColorStop,
  GradientHandlePosition,
  GradientType,
  InlineTextStyleInfo,
  NodeColor,
  NodeEffectItem,
  NodePaint,
  PaintEntry,
  StyleIndexRecord,
  StyleKind,
} from "./types.js";

/** `05 <n>` → 样式族（出自客户端枚举 PAINT=1, EFFECT=2, TEXT=3, GRID=4, STROKE=5, CUSTOM=6）。 */
export const STYLE_KIND_BY_N: Record<number, StyleKind> = {
  1: "PAINT",
  2: "EFFECT",
  3: "TEXT",
  4: "GRID",
  5: "STROKE_WIDTH",
};

/** `05 06` = CUSTOM（数值型族）；具体族由子块 `01 <sub>` 细分。 */
export const NUMERIC_STYLE_N = 0x06;

/** CUSTOM 子类型枚举（NONE=0, Spacing=1, Padding=2, Radius=3, CrossSpacing=4）。 */
export const CUSTOM_SUB_KIND: Record<number, StyleKind> = {
  1: "SPACING",
  2: "PADDING",
  3: "CORNER_RADIUS",
  4: "NUMBER",
};

/** 独立于 fileId 的样式索引原始记录，便于按 Buffer 缓存并在 O(N) 内绑定 fileId。 */
interface RawStyleIndexRecord {
  id: string;
  name: string;
  kind: StyleKind;
  rawPrefix: string;
  rawUkey: string;
  description: string;
  bodyPos: number;
  end: number;
  keyPos: number;
  anchored: boolean;
}

export interface FileTablesCache {
  paintMap?: Map<string, PaintEntry>;
  gradientMap?: Map<string, NodePaint[]>;
  effectTable?: Map<string, EffectItem[]>;
  nodeEffectTable?: Map<string, NodeEffectItem[]>;
  allTextStyleMap?: Map<string, InlineTextStyleInfo>;
  rawStyleIndex?: RawStyleIndexRecord[];
}

const fileTablesCache = new WeakMap<Buffer, FileTablesCache>();

export function getFileTablesCache(buf: Buffer): FileTablesCache {
  let c = fileTablesCache.get(buf);
  if (!c) {
    c = {};
    fileTablesCache.set(buf, c);
  }
  return c;
}

// ============================================================================
// Paint 定义表
// ============================================================================

/** 在 IMAGE paint 块内提取 `0b [01 <scaleMode>] [02 <float|00>] 03 <imageRef>\0` */
function extractImageMeta(
  buf: Buffer,
  from: number,
  stopImg: number,
): { imageRef?: string; scaleMode?: "FILL" | "FIT" | "TILE" } {
  for (let k = from; k + 6 < stopImg; k++) {
    if (buf[k] !== 0x0b) continue;
    let q = k + 1;
    let scaleMode: "FILL" | "FIT" | "TILE" | undefined;
    if (q + 1 < stopImg && buf[q] === 0x01) {
      const m = buf[q + 1];
      if (m === 0x00) scaleMode = "FILL";
      else if (m === 0x01) scaleMode = "FIT";
      else if (m === 0x04) scaleMode = "TILE";
      q += 2;
    }
    if (q + 1 < stopImg && buf[q] === 0x02) {
      q += buf[q + 1] === 0x00 ? 2 : 5;
    }
    if (q + 1 < stopImg && buf[q] === 0x03) {
      const ref = readCstrShort(buf, q + 1, 256);
      if (ref && ref.s.length >= 8 && /^[A-Za-z0-9/._-]+$/.test(ref.s)) {
        return { imageRef: ref.s, ...(scaleMode ? { scaleMode } : {}) };
      }
    }
  }
  return {};
}

/** 零分配回溯 `01 <selfId>\0 02 <refId>\0`（结束位置紧邻锚点 `anchorPos`） */
function backtrackPairIds(
  buf: Buffer,
  anchorPos: number,
  strictRef: boolean,
): { selfId: string; refId: string } | null {
  const minJ = Math.max(0, anchorPos - 120);
  for (let j = anchorPos - 1; j >= minJ; j--) {
    if (buf[j] !== 0x01) continue;
    let e1 = j + 1;
    while (e1 < anchorPos && buf[e1] !== 0) e1++;
    if (e1 >= anchorPos || !isPaintIdBytes(buf, j + 1, e1)) continue;
    const p2 = e1 + 1;
    if (p2 >= anchorPos || buf[p2] !== 0x02) continue;
    let e2 = p2 + 1;
    while (e2 < anchorPos && buf[e2] !== 0) e2++;
    if (e2 + 1 !== anchorPos) continue;
    const okRef = strictRef ? isStrictNodeIdBytes(buf, p2 + 1, e2) : isPaintIdBytes(buf, p2 + 1, e2);
    if (!okRef) continue;
    return {
      selfId: buf.subarray(j + 1, e1).toString("utf8"),
      refId: buf.subarray(p2 + 1, e2).toString("utf8"),
    };
  }
  return null;
}

/**
 * 三表合一单遍线性扫描：一次遍历同时构建 `paintMap`（SOLID + IMAGE）、`gradientMap`（全变体渐变）
 * 与 `nodeEffectTable`（节点级 4 种效果），避免对 50–106MB Buffer 做 3 遍独立全量扫描。
 */
function buildVisualResourceTables(buf: Buffer): {
  paintMap: Map<string, PaintEntry>;
  gradientMap: Map<string, NodePaint[]>;
  nodeEffectTable: Map<string, NodeEffectItem[]>;
} {
  const paintMap = new Map<string, PaintEntry>();
  const gradientMap = new Map<string, NodePaint[]>();
  const rawEffects = new Map<string, Array<{ selfKey: number; item: NodeEffectItem }>>();

  const len = buf.length;
  for (let i = 0; i + 5 < len; i++) {
    if (buf[i] !== 0x03) continue;
    const b1 = buf[i + 1];
    if (b1 !== 0x61 && b1 !== 0x62 && b1 !== 0x63) continue; // a* / b* / c*

    // 有界找短码结尾 `\0`（最多 16 字节，纯字节扫描零分配）
    let eC = i + 2;
    const cLim = Math.min(len, i + 18);
    while (eC < cLim && buf[eC] !== 0) eC++;
    if (eC >= cLim || eC === i + 1) continue;
    const cLen = eC - (i + 1);
    const after = eC + 1;
    if (after + 2 >= len) continue;

    // 懒回溯 pair ids：只有真正命中 paint / gradient / effect 结构之一才回溯，避免无效开销
    let pairLoaded = false;
    let pair: { selfId: string; refId: string } | null = null;
    const getPair = (): { selfId: string; refId: string } | null => {
      if (!pairLoaded) {
        pairLoaded = true;
        pair = backtrackPairIds(buf, i, false);
      }
      return pair;
    };

    const a0 = buf[after];

    // ---- 1. Paint (SOLID / IMAGE)，要求短码长度 <= 9 ----
    if (cLen <= 9) {
      let paintKind: "SOLID" | "IMAGE" | null = null;
      let off08 = -1;
      let paintVisible = true;
      let imageRef: string | undefined;
      let scaleMode: "FILL" | "FIT" | "TILE" | undefined;

      if (a0 === 0x08) {
        paintKind = "SOLID";
        off08 = after;
      } else if (a0 === 0x05 && buf[after + 1] === 0x05) {
        paintKind = "IMAGE";
        if (buf[after + 2] === 0x06 && buf[after + 3] === 0x00) paintVisible = false;
        const meta = extractImageMeta(buf, after + 2, Math.min(len, after + 160));
        imageRef = meta.imageRef;
        scaleMode = meta.scaleMode;
      } else if ((a0 === 0x06 && (buf[after + 1] === 0x00 || buf[after + 1] === 0x01)) || a0 === 0x07) {
        let q = after;
        if (buf[q] === 0x06 && (buf[q + 1] === 0x00 || buf[q + 1] === 0x01)) {
          paintVisible = buf[q + 1] !== 0x00;
          q += 2;
        }
        if (q + 2 < len && buf[q] === 0x07) q += 2;
        if (q < len && buf[q] === 0x08) {
          paintKind = "SOLID";
          off08 = q;
        }
      } else if (a0 === 0x04 && buf[after + 1] === 0x00) {
        if (buf[after + 2] === 0x05 && buf[after + 3] === 0x05) {
          paintKind = "IMAGE";
          if (buf[after + 4] === 0x06 && buf[after + 5] === 0x00) paintVisible = false;
          const meta = extractImageMeta(buf, after + 6, Math.min(len, after + 160));
          imageRef = meta.imageRef;
          scaleMode = meta.scaleMode;
        } else {
          const stop08 = Math.min(len - 4, after + 24);
          for (let k = after + 2; k < stop08; k++) {
            if (buf[k] === 0x06 && buf[k + 1] === 0x00) paintVisible = false;
            if (buf[k] === 0x08) { off08 = k; break; }
          }
          if (off08 >= 0) paintKind = "SOLID";
        }
      }

      if (paintKind) {
        const ids = getPair();
        if (ids) {
          if (paintKind === "IMAGE") {
            const entry: PaintEntry = {
              color: null,
              kind: "IMAGE",
              ...(imageRef ? { imageRef } : {}),
              ...(scaleMode ? { scaleMode } : {}),
              ...(paintVisible ? {} : { isVisible: false }),
            };
            paintMap.set(ids.selfId, entry);
            if (ids.refId !== ids.selfId) paintMap.set(ids.refId, entry);
          } else {
            let p = off08 + 1;
            const fa = readFloatOrZero(buf, p); p = fa.next;
            const fr = readFloatOrZero(buf, p); p = fr.next;
            const fg = readFloatOrZero(buf, p); p = fg.next;
            const fb = readFloatOrZero(buf, p); p = fb.next;
            if (
              fa.value >= 0 && fa.value <= 1.01 &&
              fr.value >= 0 && fr.value <= 1.01 &&
              fg.value >= 0 && fg.value <= 1.01 &&
              fb.value >= 0 && fb.value <= 1.01
            ) {
              let skipInnerShadow = false;
              if (a0 === 0x06 && p < len && (buf[p] === 0x09 || buf[p] === 0x0b)) {
                const tailEnd = Math.min(len, p + 24);
                for (let t = p; t < tailEnd; t++) {
                  if (buf[t] === 0x0d) { skipInnerShadow = true; break; }
                }
              }
              if (!skipInnerShadow) {
                const entry: PaintEntry = {
                  color: { r: fr.value, g: fg.value, b: fb.value, a: fa.value },
                  kind: "SOLID",
                  ...(paintVisible ? {} : { isVisible: false }),
                };
                paintMap.set(ids.selfId, entry);
                if (ids.refId !== ids.selfId) paintMap.set(ids.refId, entry);
              }
            }
          }
        }
      }
    }

    // ---- 2. Gradient，要求短码长度 <= 9 ----
    if (cLen <= 9 && (a0 === 0x0a || a0 === 0x05 || (a0 === 0x04 && buf[after + 1] === 0x00))) {
      let gp = after;
      let gradKind = 1;
      let gradVisible = true;
      let pos0a = -1;
      if (a0 === 0x0a && buf[gp + 1] === 0x05 && buf[gp + 2] === 0x02) {
        pos0a = gp;
      } else {
        if (buf[gp] === 0x04 && buf[gp + 1] === 0x00) gp += 2;
        if (gp + 2 < len && buf[gp] === 0x05) {
          gradKind = buf[gp + 1];
          if (gradKind >= 1 && gradKind <= 4) {
            gp += 2;
            if (buf[gp] === 0x06) {
              if (buf[gp + 1] === 0x00) gradVisible = false;
              gp += 2;
            }
            if (buf[gp] === 0x07) gp += 2;
            if (buf[gp] === 0x08) {
              const st = { p: gp + 1 };
              readGradColor(buf, st);
              gp = st.p;
            }
            if (buf[gp] === 0x09) {
              gp = readFloatOrZero(buf, gp + 1).next;
            }
            if (buf[gp] === 0x0a) pos0a = gp;
          }
        }
      }
      if (pos0a >= 0) {
        const ids = getPair();
        if (ids) {
          const g = parseGradientBlockAt0a(buf, pos0a);
          if (g) {
            const type = (["GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND"] as GradientType[])[gradKind - 1];
            const paint: NodePaint = {
              refId: ids.refId,
              kind: "GRADIENT",
              color: null,
              type,
              ...g,
              ...(gradVisible ? {} : { isVisible: false }),
            };
            const arr = gradientMap.get(ids.refId);
            if (arr) arr.push(paint);
            else gradientMap.set(ids.refId, [paint]);
          }
        }
      }
    }

    // ---- 3. Node Effects (4 种效果含省略 05 的 INNER_SHADOW) ----
    if (i + 12 < len && (a0 === 0x04 || a0 === 0x05 || a0 === 0x06 || a0 === 0x08)) {
      let ep = after;
      let effVisible = true;
      if (buf[ep] === 0x04 && buf[ep + 1] === 0x00) ep += 2;
      let found05 = false;
      let effectTypeByte = 0;
      const epStart = ep;
      if (buf[ep] === 0x05 && buf[ep + 1] <= 0x03) {
        found05 = true;
        effectTypeByte = buf[ep + 1];
        ep += 2;
      }
      let p08 = -1;
      const stop08 = Math.min(len, ep + 40);
      for (let q = ep; q < stop08; q++) {
        if (buf[q] === 0x06 && buf[q + 1] === 0x00) effVisible = false;
        if (buf[q] === 0x08) { p08 = q; break; }
      }
      if (p08 >= 0 && (found05 || p08 - epStart <= 4)) {
        const ids = getPair();
        if (ids && ID_RE.test(ids.refId)) {
          const parsed = parseEffectPayload(buf, p08, effectTypeByte, true);
          if (parsed && parsed.item.color && (found05 || parsed.sawEffectTag)) {
            const colon = ids.selfId.lastIndexOf(":");
            const selfKey = Number(ids.selfId.slice(colon + 1));
            const item: NodeEffectItem = {
              color: parsed.item.color,
              radius: parsed.item.radius,
              offsetX: parsed.item.offsetX,
              offsetY: parsed.item.offsetY,
              type: parsed.item.type,
              spread: parsed.item.spread,
              isVisible: effVisible,
            };
            const list = rawEffects.get(ids.refId);
            if (list) list.push({ selfKey, item });
            else rawEffects.set(ids.refId, [{ selfKey, item }]);
          }
        }
      }
    }
  }

  const nodeEffectTable = new Map<string, NodeEffectItem[]>();
  for (const [refId, items] of rawEffects) {
    items.sort((a, b) => b.selfKey - a.selfKey);
    nodeEffectTable.set(refId, items.map((x) => x.item));
  }
  return { paintMap, gradientMap, nodeEffectTable };
}

function ensureVisualResourceTables(buf: Buffer): FileTablesCache {
  const c = getFileTablesCache(buf);
  if (!c.paintMap || !c.gradientMap || !c.nodeEffectTable) {
    const res = buildVisualResourceTables(buf);
    c.paintMap = res.paintMap;
    c.gradientMap = res.gradientMap;
    c.nodeEffectTable = res.nodeEffectTable;
  }
  return c;
}

export function buildPaintTable(buf: Buffer): Map<string, PaintEntry> {
  return buildVisualResourceTables(buf).paintMap;
}

export function getPaintTable(buf: Buffer): Map<string, PaintEntry> {
  return ensureVisualResourceTables(buf).paintMap!;
}

// ============================================================================
// 渐变 Paint 表
// ============================================================================

/** 状态化读取：数字可为单字节 0 或 4 字节紧凑浮点 */
function readGradNum(buf: Buffer, state: { p: number }): number {
  const b = buf[state.p];
  if (b >= 0x60 && b <= 0xa0) {
    const v = decFloat(buf, state.p);
    state.p += 4;
    return v;
  }
  state.p += 1;
  return b;
}

/** 读取一个 stop 颜色（a,r,g,b 顺序） */
function readGradColor(buf: Buffer, state: { p: number }): NodeColor {
  const a = readGradNum(buf, state);
  const r = readGradNum(buf, state);
  const g = readGradNum(buf, state);
  const b = readGradNum(buf, state);
  return { r, g, b, a };
}

function isValidColor(c: NodeColor): boolean {
  return (
    c.a >= 0 && c.a <= 1.01 &&
    c.r >= 0 && c.r <= 1.01 &&
    c.g >= 0 && c.g <= 1.01 &&
    c.b >= 0 && c.b <= 1.01
  );
}

/**
 * 解析 `0a` 起始的渐变数据块，兼容多种手柄与子标志布局：
 *   `0a [01 <1B>] [03 <h0x><h0y>] [04 <h1x><h1y>] 05 02 <count> <stop0> [01 <pos> 02 <color>]*`
 */
function parseGradientBlockAt0a(buf: Buffer, pos0a: number): {
  gradientStops: GradientColorStop[];
  gradientHandlePositions: GradientHandlePosition[];
} | null {
  if (pos0a >= buf.length || buf[pos0a] !== 0x0a) return null;
  const state = { p: pos0a + 1 };
  // 可选子标志 `01 <1B>`（实测 `01 01` / `01 05`）
  if (state.p + 1 < buf.length && buf[state.p] === 0x01) {
    state.p += 2;
  }
  const handles: GradientHandlePosition[] = [];
  if (state.p < buf.length && buf[state.p] === 0x03) {
    state.p += 1;
    handles.push({ x: readGradNum(buf, state), y: readGradNum(buf, state) });
  }
  if (state.p < buf.length && buf[state.p] === 0x04) {
    state.p += 1;
    handles.push({ x: readGradNum(buf, state), y: readGradNum(buf, state) });
  }
  if (state.p + 2 >= buf.length || buf[state.p] !== 0x05 || buf[state.p + 1] !== 0x02) return null;
  state.p += 2;
  const count = buf[state.p];
  state.p += 1;
  if (count < 1 || count > 32) return null;

  const stops: GradientColorStop[] = [];
  {
    const color = readGradColor(buf, state);
    const position = readGradNum(buf, state);
    if (!isValidColor(color) || position < -0.01 || position > 1.01) return null;
    stops.push({ position, color });
  }
  for (let i = 1; i < count; i++) {
    if (state.p >= buf.length || buf[state.p] !== 0x01) return null;
    state.p += 1;
    const position = readGradNum(buf, state);
    if (state.p >= buf.length || buf[state.p] !== 0x02) return null;
    state.p += 1;
    const color = readGradColor(buf, state);
    if (!isValidColor(color) || position < -0.01 || position > 1.01) return null;
    stops.push({ position, color });
  }
  return { gradientStops: stops, gradientHandlePositions: handles };
}

export function buildGradientTable(buf: Buffer): Map<string, NodePaint[]> {
  return buildVisualResourceTables(buf).gradientMap;
}

export function getGradientTable(buf: Buffer): Map<string, NodePaint[]> {
  return ensureVisualResourceTables(buf).gradientMap!;
}

// ============================================================================
// 效果定义表（样式级 + 节点级共用字段解码）
// ============================================================================

/** 从 `08` 位置解析颜色 + 09/0a/0b/0d/0e/0f 效果字段（type 来自 05 <n>：0=INNER_SHADOW/1=DROP_SHADOW/2=LAYER_BLUR/3=BACKGROUND_BLUR） */
function parseEffectPayload(
  buf: Buffer,
  p08: number,
  effectTypeByte: number,
  validateColorRange: boolean,
): { item: EffectItem; sawEffectTag: boolean } | null {
  let p2 = p08 + 1;
  if (p2 + 4 > buf.length) return null;
  const alpha = readFloatOrZero(buf, p2); p2 = alpha.next;
  const r = readFloatOrZero(buf, p2); p2 = r.next;
  const g = readFloatOrZero(buf, p2); p2 = g.next;
  const b = readFloatOrZero(buf, p2); p2 = b.next;
  if (
    validateColorRange &&
    (alpha.value < 0 || alpha.value > 1.01 ||
      r.value < 0 || r.value > 1.01 ||
      g.value < 0 || g.value > 1.01 ||
      b.value < 0 || b.value > 1.01)
  ) {
    return null;
  }

  let radius: number | null = null;
  let offsetX: number | null = null;
  let offsetY: number | null = null;
  let sawEffectTag = false;
  let spread: number | null = null;
  let guard = 0;
  while (p2 < buf.length && guard++ < 40) {
    const tag = buf[p2];
    if (tag === 0x09) { const v = readFloatOrZero(buf, p2 + 1); radius = v.value; p2 = v.next; }
    else if (tag === 0x0a) { const v = readFloatOrZero(buf, p2 + 1); offsetX = v.value; p2 = v.next; }
    else if (tag === 0x0b) { const v = readFloatOrZero(buf, p2 + 1); offsetY = v.value; p2 = v.next; }
    else if (tag === 0x0d) { sawEffectTag = true; p2 += 2; }
    else if (tag === 0x0e) { sawEffectTag = true; p2 += 2; }
    else if (tag === 0x0f) {
      sawEffectTag = true;
      if (buf[p2 + 1] === 0x00) { spread = 0; p2 += 2; }
      else {
        let v = readCompactFloat(buf, p2 + 1);
        if (buf[p2 + 2] & 1) v = -v;
        spread = v;
        p2 += 5;
      }
    } else {
      break;
    }
  }
  const type = readEffectTypeName(effectTypeByte);
  return {
    sawEffectTag,
    item: {
      color: { r: r.value, g: g.value, b: b.value, a: alpha.value },
      radius,
      offsetX,
      offsetY,
      type,
      spread,
    },
  };
}

/** 回溯 `01 <effectId>\0 02 <refId>\0`（结束位置紧邻锚点 `anchorPos`） */
function backtrackEffectIds(buf: Buffer, anchorPos: number): { refId: string; selfKey: number } | null {
  for (let j = anchorPos - 1; j >= Math.max(0, anchorPos - 120); j--) {
    if (buf[j] !== 0x01) continue;
    const ca = readCstr(buf, j + 1);
    if (!ca || !PAINT_ID_RE.test(ca.s)) continue;
    if (buf[ca.next] !== 0x02) continue;
    const cb = readCstr(buf, ca.next + 1);
    if (!cb || !ID_RE.test(cb.s) || cb.next !== anchorPos) continue;
    const colon = ca.s.lastIndexOf(":");
    return { refId: cb.s, selfKey: Number(ca.s.slice(colon + 1)) };
  }
  return null;
}

/**
 * 扫描「效果样式定义表」（`03 61 <c>\0 04 00 ... 05 ... 08`），供 `list_effect_styles` 使用。
 */
export function scanEffectTable(buf: Buffer): Map<string, EffectItem[]> {
  const raw = new Map<string, Array<{ selfKey: number; item: EffectItem }>>();
  for (let i = 0; i + 12 < buf.length; i++) {
    if (!(buf[i] === 0x03 && buf[i + 1] === 0x61)) continue;
    const cc = readCstr(buf, i + 2);
    if (!cc) continue;
    if (buf[cc.next] !== 0x04 || buf[cc.next + 1] !== 0x00) continue;

    let p = cc.next + 2;
    let found05 = false;
    let effectTypeByte = 1;
    for (; p < Math.min(i + 12, buf.length); p++) {
      if (buf[p] === 0x05) { found05 = true; effectTypeByte = buf[p + 1]; break; }
    }
    if (!found05) continue;

    let p08 = -1;
    for (let q = p + 1; q < Math.min(p + 40, buf.length); q++) {
      if (buf[q] === 0x08) { p08 = q; break; }
    }
    if (p08 < 0) continue;

    const ids = backtrackEffectIds(buf, i);
    if (!ids) continue;

    const parsed = parseEffectPayload(buf, p08, effectTypeByte, false);
    if (!parsed) continue;
    const list = raw.get(ids.refId);
    if (list) list.push({ selfKey: ids.selfKey, item: parsed.item });
    else raw.set(ids.refId, [{ selfKey: ids.selfKey, item: parsed.item }]);
  }

  const table = new Map<string, EffectItem[]>();
  for (const [refId, items] of raw) {
    items.sort((a, b) => b.selfKey - a.selfKey);
    table.set(refId, items.map((x) => x.item));
  }
  return table;
}

export function getEffectTable(buf: Buffer): Map<string, EffectItem[]> {
  const c = getFileTablesCache(buf);
  if (!c.effectTable) c.effectTable = scanEffectTable(buf);
  return c.effectTable;
}

export function buildNodeEffectTable(buf: Buffer): Map<string, NodeEffectItem[]> {
  return buildVisualResourceTables(buf).nodeEffectTable;
}

export function getNodeEffectTable(buf: Buffer): Map<string, NodeEffectItem[]> {
  return ensureVisualResourceTables(buf).nodeEffectTable!;
}

// ============================================================================
// 全量文字样式表（命名 + 匿名内联文字样式，零分配字节前置过滤）
// ============================================================================

export function buildAllTextStyleMap(buf: Buffer): Map<string, InlineTextStyleInfo> {
  const map = new Map<string, InlineTextStyleInfo>();
  const len = buf.length;
  for (let i = 0; i + 16 < len; i++) {
    if (buf[i] !== 0x01) continue;
    // 零分配字节级前置校验：必须紧跟 3..48B 合法节点 ID + \0 + 02/03/04/05
    let e = i + 1;
    const eLim = Math.min(len, i + 50);
    while (e < eLim && buf[e] !== 0) e++;
    if (e >= eLim || !isStrictNodeIdBytes(buf, i + 1, e)) continue;
    let p = e + 1;
    if (p >= len) continue;
    const firstTag = buf[p];
    if (firstTag < 0x02 || firstTag > 0x05) continue;

    let bad = false;
    for (const expectedTag of [0x02, 0x03, 0x04]) {
      if (p < len && buf[p] === expectedTag) {
        if (buf[p + 1] === 0x00) {
          p += 2;
        } else {
          let sEnd = p + 1;
          const sLim = Math.min(len, p + 257);
          while (sEnd < sLim && buf[sEnd] !== 0) sEnd++;
          if (sEnd >= sLim) { bad = true; break; }
          p = sEnd + 1;
        }
      }
    }
    if (bad || p + 4 >= len) continue;
    if (buf[p] !== 0x05 || buf[p + 1] !== 0x03) continue;

    let q = p + 2;
    let decoration: "UNDERLINE" | "STRIKETHROUGH" | null = null;
    if (buf[q] === 0x02) q += 4;
    if (buf[q] === 0x01) {
      const decByte = buf[q + 1];
      if (decByte === 0x01) decoration = "UNDERLINE";
      else if (decByte === 0x04) decoration = "STRIKETHROUGH";
      q += 2;
    }

    let family: string | null = null;
    let postScript: string | null = null;
    let fontSize: number | null = null;
    let lineHeight: number | null = null;
    let autoLineHeight: number | null = null;
    let letterSpacing: number | null = null;

    const limit = Math.min(len, q + 384);
    while (q < limit) {
      const tag = buf[q];
      if (tag === 0x03 || tag === 0x0c || tag === 0x0f || tag === 0x12) {
        const s = readCstr(buf, q + 1);
        if (!s || s.next > limit) break;
        if (tag === 0x03 && s.s) family = s.s;
        else if (tag === 0x0c && s.s) postScript = s.s;
        q = s.next;
      } else if (tag === 0x04 || tag === 0x05 || tag === 0x08 || tag === 0x0e) {
        const f = readFloatOrZero(buf, q + 1);
        if (f.next > limit) break;
        if (tag === 0x04) fontSize = f.value;
        else if (tag === 0x05 && f.value > 0) lineHeight = f.value;
        else if (tag === 0x08) letterSpacing = f.value;
        else if (tag === 0x0e && f.value > 0) autoLineHeight = f.value;
        q = f.next;
      } else if (tag === 0x13) {
        q += buf[q + 1] === 0x00 ? 2 : 9;
      } else if (tag === 0x06 || tag === 0x07 || (tag >= 0x09 && tag <= 0x0b) || tag === 0x0d) {
        q += 2;
      } else {
        break;
      }
    }

    if (fontSize !== null && fontSize > 0 && fontSize <= 1000) {
      const cidStr = buf.subarray(i + 1, e).toString("utf8");
      const ps = postScript ?? family;
      const fam = family ?? (ps ? splitFontName(ps).family : null);
      const validAutoLh = autoLineHeight !== null && autoLineHeight >= fontSize * 0.8 ? autoLineHeight : null;
      if (!map.has(cidStr)) {
        map.set(cidStr, {
          fontFamily: fam,
          fontPostScriptName: ps,
          fontSize,
          lineHeight: lineHeight ?? validAutoLh,
          letterSpacing,
          ...(decoration ? { decoration } : {}),
        });
      }
      i = e;
    }
  }
  return map;
}

export function getAllTextStyleMap(buf: Buffer): Map<string, InlineTextStyleInfo> {
  const c = getFileTablesCache(buf);
  if (!c.allTextStyleMap) c.allTextStyleMap = buildAllTextStyleMap(buf);
  return c.allTextStyleMap;
}

// ============================================================================
// 样式索引表（颜色 / 效果 / 文字 / 变量 / 样式族共用）
// ============================================================================

function scanStyleIndexRaw(buf: Buffer): RawStyleIndexRecord[] {
  const out: RawStyleIndexRecord[] = [];
  for (let i = 0; i + 8 < buf.length; i++) {
    if (buf[i] !== 0x03) continue;
    const anchored = buf[i + 1] === 0x61;
    const c = anchored ? readCstr(buf, i + 2) : readCstrShort(buf, i + 2, 24);
    if (!c) continue;
    let p05 = c.next;
    let descText = "";
    if (buf[p05] === 0x04) {
      const d = readCstr(buf, p05 + 1);
      if (!d) continue;
      descText = d.s;
      p05 = d.next;
    }
    if (buf[p05] !== 0x05) continue;
    const n = buf[p05 + 1];
    let kind: StyleKind | undefined = STYLE_KIND_BY_N[n];
    if (n === NUMERIC_STYLE_N) {
      kind = buf[p05 + 2] === 0x01 ? CUSTOM_SUB_KIND[buf[p05 + 3]] : undefined;
    }
    if (!kind) continue;
    if (!anchored && kind !== "TEXT") continue;

    let uk: { s: string; next: number; at: number } | null = null;
    const lim = Math.min(p05 + 600, buf.length - 1);
    for (let k = p05 + 2; k < lim; k++) {
      if (buf[k] !== 0x07) continue;
      const u = readCstr(buf, k + 1);
      if (u && UKEY_RE.test(u.s)) {
        uk = { ...u, at: k };
        break;
      }
    }
    if (!uk) continue;

    let id: string | null = null;
    let name: string | null = null;
    for (let j = i - 1; j >= Math.max(0, i - 400); j--) {
      if (buf[j] !== 0x01) continue;
      const ca = readCstr(buf, j + 1);
      if (!ca || !ID_RE.test(ca.s)) continue;
      if (buf[ca.next] !== 0x02) continue;
      const cb = readCstr(buf, ca.next + 1);
      if (!cb || cb.next !== i) continue;
      id = ca.s;
      name = cb.s;
      break;
    }
    if (!id || !name) continue;

    const m = UKEY_RE.exec(uk.s)!;
    out.push({
      id,
      name,
      kind,
      rawPrefix: m[1],
      rawUkey: uk.s,
      description: descText,
      bodyPos: p05 + 2,
      end: uk.next,
      keyPos: uk.at,
      anchored,
    });
  }
  return out;
}

/** 获取样式索引表（底层按 Buffer 缓存，绑定 fileId 为 O(records)）。 */
export function scanStyleIndex(buf: Buffer, fileId: string): StyleIndexRecord[] {
  const c = getFileTablesCache(buf);
  if (!c.rawStyleIndex) c.rawStyleIndex = scanStyleIndexRaw(buf);
  return c.rawStyleIndex.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    ukey: r.rawPrefix === "" ? fileId + r.rawUkey : r.rawUkey,
    sourceFileId: r.rawPrefix === "" ? fileId : r.rawPrefix,
    isExternal: r.rawPrefix !== "" && r.rawPrefix !== fileId,
    description: r.description,
    bodyPos: r.bodyPos,
    end: r.end,
    keyPos: r.keyPos,
    anchored: r.anchored,
  }));
}
