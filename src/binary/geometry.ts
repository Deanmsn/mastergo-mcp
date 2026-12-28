/**
 * 节点级几何、自动布局、显隐/蒙版标志、容器圆角、文本与填料/描边/效果解码。
 */

import {
  ID_RE,
  decFloat,
  decFloatSigned,
  findFloatField,
  plausibleTag,
  readCstr,
  readVarint,
} from "./codec.js";
import type {
  InlineTextStyleInfo,
  NodeAutoLayout,
  NodeEffectItem,
  NodeGeometry,
  NodePaint,
  NodeText,
  NodeTextRun,
  PaintEntry,
} from "./types.js";

/** 主轴/交叉轴对齐枚举（0d/0e 字段） */
const AXIS_ALIGN: Record<number, string> = {
  0: "FLEX_START",
  1: "FLEX_END",
  2: "CENTER",
  3: "SPACING_BETWEEN",
};

/**
 * 解析自动布局属性：位于几何段内 `1c 07` 类型块中。
 */
export function parseAutoLayout(buf: Buffer, geomPos: number, end: number): NodeAutoLayout | null {
  const stop = Math.min(end, geomPos + 512);
  let b1 = -1;
  for (let i = geomPos; i + 1 < stop; i++) {
    if (buf[i] === 0x1c && buf[i + 1] === 0x07) {
      b1 = i;
      break;
    }
  }
  if (b1 < 0) return null;
  const bs = b1 + 2;
  const be = Math.min(end, bs + 200);

  let fmv: number | null = null;
  let isv: number | null = null;
  let padStart = -1;
  for (let i = bs; i + 3 < be; i++) {
    if (buf[i] !== 0x08) continue;
    if (buf[i + 1] > 0x02) continue;
    if (buf[i + 2] !== 0x09) continue;
    fmv = buf[i + 1];
    const q = i + 3;
    if (buf[q] === 0x00) {
      isv = 0;
      padStart = q + 1;
    } else if (plausibleTag(buf[q])) {
      isv = decFloat(buf, q);
      padStart = q + 4;
    }
    break;
  }
  if (fmv === null) return null;
  const flexMode = fmv === 1 ? "HORIZONTAL" : fmv === 2 ? "VERTICAL" : "NONE";

  let pad: number[] | null = null;
  let padEnd = -1;
  if (padStart >= 0) {
    for (let i = padStart; i + 6 < be; i++) {
      if (buf[i] !== 0x0a) continue;
      let q = i + 1;
      const vals: number[] = [];
      let good = true;
      for (let k = 1; k <= 4; k++) {
        if (buf[q] !== k) {
          good = false;
          break;
        }
        q++;
        if (buf[q] === 0x00) {
          vals.push(0);
          q += 1;
        } else if (plausibleTag(buf[q])) {
          vals.push(decFloat(buf, q));
          q += 4;
        } else {
          good = false;
          break;
        }
      }
      if (good && buf[q] === 0x00) {
        pad = vals;
        padEnd = q + 1;
        break;
      }
    }
  }

  let ma: string | null = null;
  let ca: string | null = null;
  if (padEnd > 0) {
    for (let i = padEnd; i + 3 < be; i++) {
      if (buf[i] === 0x0d && buf[i + 1] <= 0x03 && buf[i + 2] === 0x0e && buf[i + 3] <= 0x03) {
        ma = AXIS_ALIGN[buf[i + 1]] ?? null;
        ca = AXIS_ALIGN[buf[i + 3]] ?? null;
        break;
      }
    }
  }

  let ms: "AUTO" | "FIXED" | null = null;
  let xs: "AUTO" | "FIXED" | null = null;
  for (let i = bs; i + 4 < be; i++) {
    if (buf[i] !== 0x1e || buf[i + 1] !== 0x00) continue;
    let q = i + 2;
    if (buf[q] === 0x1f && buf[q + 1] <= 1) q += 2;
    if (buf[q] === 0x20) {
      if (buf[q + 1] === 0x00) q += 2;
      else if (plausibleTag(buf[q + 1])) q += 5;
      else continue;
    }
    if (buf[q] !== 0x21) continue;
    const cMs = buf[q + 1] === 1 ? "AUTO" : buf[q + 1] === 0 ? "FIXED" : null;
    if (cMs === null) continue;
    q += 2;
    let cXs: "AUTO" | "FIXED" = "AUTO";
    if (buf[q] === 0x22 && (buf[q + 1] === 1 || buf[q + 1] === 0)) {
      cXs = buf[q + 1] === 1 ? "AUTO" : "FIXED";
      q += 2;
    }
    ms = cMs;
    xs = cXs;
    break;
  }

  return {
    flexMode,
    itemSpacing: isv,
    paddingTop: pad ? pad[0] : null,
    paddingRight: pad ? pad[1] : null,
    paddingBottom: pad ? pad[2] : null,
    paddingLeft: pad ? pad[3] : null,
    mainAxisAlignItems: ma,
    crossAxisAlignItems: ca,
    mainAxisSizingMode: ms,
    crossAxisSizingMode: xs,
  };
}

/** 解析几何段首部的显隐（07 00 → isVisible=false）与蒙版（09 01 → isMask=true）标记 */
export function parseNodeFlags(buf: Buffer, geomPos: number, end: number): { isVisible: boolean; isMask: boolean } {
  let isVisible = true;
  let isMask = false;
  const stop = Math.min(end, geomPos + 36);
  let i = geomPos;
  while (i + 1 < stop) {
    const k = buf[i];
    if (k >= 0x05 && k <= 0x09) {
      const v = buf[i + 1];
      if (k === 0x07 && v === 0x00) isVisible = false;
      else if (k === 0x09 && v === 0x01) isMask = true;
      i += 2;
    } else if (k === 0x0a) {
      i += buf[i + 1] === 0x00 ? 2 : 5;
    } else if (k === 0x0b || k === 0x0c || k === 0x0d) {
      i += 2;
    } else {
      break;
    }
  }
  return { isVisible, isMask };
}

/** 解析容器圆角：`1c 07` 块内的 `04 04 + 4×(00 | 紧凑浮点)` */
export function parseContainerCornerRadius(buf: Buffer, geomPos: number, end: number): number | number[] | null {
  const stop1c = Math.min(end, geomPos + 384);
  let b1 = -1;
  for (let i = geomPos; i + 1 < stop1c; i++) {
    if (buf[i] === 0x1c && buf[i + 1] === 0x07) { b1 = i; break; }
  }
  if (b1 < 0) return null;
  const stop = Math.min(end, b1 + 44);
  for (let j = b1 + 2; j + 5 < stop; j++) {
    if (buf[j] !== 0x04 || buf[j + 1] !== 0x04) continue;
    let q = j + 2;
    const rs: number[] = [];
    let ok = true;
    for (let k = 0; k < 4; k++) {
      if (q >= end) { ok = false; break; }
      if (buf[q] === 0x00) {
        rs.push(0);
        q += 1;
      } else if (q + 4 <= end && plausibleTag(buf[q])) {
        const v = decFloat(buf, q);
        if (!Number.isFinite(v) || v < 0 || v > 9999) { ok = false; break; }
        rs.push(v);
        q += 4;
      } else {
        ok = false;
        break;
      }
    }
    if (ok && rs.some((v) => v > 0)) {
      const allEq = rs.every((r) => Math.abs(r - rs[0]) < 0.001);
      return allEq ? rs[0] : rs;
    }
    break;
  }
  return null;
}

/** 解析 TEXT 节点 `1c 08` 尾部的颜色范围表 `09 <count> ([01 <start>] 02 <end> 03 <paintRefId>\0 00)*` */
function parseTextColorRuns(
  buf: Buffer,
  from: number,
  end: number,
): Array<{ start: number; end: number; refId: string }> {
  const out: Array<{ start: number; end: number; refId: string }> = [];
  const stop = Math.min(end, from + 160);
  let p09 = -1;
  let count = 0;
  let afterCount = -1;
  for (let s = from; s + 5 < stop; s++) {
    if (buf[s] !== 0x09) continue;
    const cnt = readVarint(buf, s + 1, end);
    if (!cnt || cnt.val < 1 || cnt.val > 128 || cnt.next >= end) continue;
    const nextB = buf[cnt.next];
    if (nextB === 0x01 || nextB === 0x02) {
      p09 = s;
      count = cnt.val;
      afterCount = cnt.next;
      break;
    }
  }
  if (p09 < 0) return out;

  let p = afterCount;
  for (let k = 0; k < count && p + 3 < end; k++) {
    let start = 0;
    if (buf[p] === 0x01) {
      const sv = readVarint(buf, p + 1, end);
      if (!sv) break;
      start = sv.val;
      p = sv.next;
    }
    if (p + 1 >= end || buf[p] !== 0x02) break;
    const ev = readVarint(buf, p + 1, end);
    if (!ev) break;
    const rangeEnd = ev.val;
    p = ev.next;
    if (p >= end || buf[p] !== 0x03) break;
    const cs = readCstr(buf, p + 1);
    if (!cs || !ID_RE.test(cs.s)) break;
    out.push({ start, end: rangeEnd, refId: cs.s });
    p = cs.next;
    if (p < end && buf[p] === 0x00) p += 1;
  }
  return out;
}

/**
 * 跳过单个文本 run 在 `02 <text>\0 [03 <styleId>\0]` 之后的布局缓存字段，直至段尾 `0x00`：
 *   - `04 <varint>`：可选标志（常见 `04 01`）
 *   - `05 <glyphCount:varint>` + `glyphCount` 对 `(x, y)`（每项 `00` 或 4B 紧凑浮点）
 *   - `06 <fontCount:varint>` + `fontCount` 个字体描述 C 字符串
 *   - `07 <glyphIdCount:varint>` + `glyphIdCount` 对 `(fontIdx:varint, glyphId:varint)`
 *   - `00`：当前 run 结束标记
 */
function skipTextRunTail(buf: Buffer, pos: number, end: number): number {
  let p = pos;
  while (p < end) {
    const tag = buf[p];
    if (tag === 0x00) return p + 1;
    if (tag === 0x04) {
      const v = readVarint(buf, p + 1, end);
      if (!v) return -1;
      p = v.next;
    } else if (tag === 0x05) {
      const cnt = readVarint(buf, p + 1, end);
      if (!cnt || cnt.val > 100000) return -1;
      let q = cnt.next;
      for (let i = 0; i < cnt.val * 2; i++) {
        if (q >= end) return -1;
        if (buf[q] === 0x00) q += 1;
        else if (q + 4 <= end && plausibleTag(buf[q])) q += 4;
        else return -1;
      }
      p = q;
    } else if (tag === 0x06) {
      const cnt = readVarint(buf, p + 1, end);
      if (!cnt || cnt.val > 1000) return -1;
      let q = cnt.next;
      for (let i = 0; i < cnt.val; i++) {
        const cs = readCstr(buf, q);
        if (!cs || cs.next > end) return -1;
        q = cs.next;
      }
      p = q;
    } else if (tag === 0x07) {
      const cnt = readVarint(buf, p + 1, end);
      if (!cnt || cnt.val > 100000) return -1;
      let q = cnt.next;
      for (let i = 0; i < cnt.val * 2; i++) {
        const v = readVarint(buf, q, end);
        if (!v) return -1;
        q = v.next;
      }
      p = q;
    } else {
      return -1;
    }
  }
  return -1;
}

/** 解析 TEXT 节点的 `1c 08` 文本块：完整字符内容、多段富文本（含段级颜色）、水平对齐与字体/字号/行高 */
export function parseTextNode(
  buf: Buffer,
  geomPos: number,
  end: number,
  textStyleMap: Map<string, InlineTextStyleInfo>,
  paintMap?: Map<string, PaintEntry>,
): NodeText | null {
  const stop1c = Math.min(end, geomPos + 512);
  let idx = -1;
  for (let i = geomPos; i + 1 < stop1c; i++) {
    if (buf[i] === 0x1c && buf[i + 1] === 0x08) { idx = i; break; }
  }
  if (idx < 0) return null;

  let q = idx + 2;
  let alignHorizontal: "LEFT" | "CENTER" | "RIGHT" = "LEFT";
  let alignVertical: "TOP" | "CENTER" | "BOTTOM" = "TOP";
  if (q + 1 < end && buf[q] === 0x01) {
    if (buf[q + 1] === 0x01) alignHorizontal = "RIGHT";
    else if (buf[q + 1] === 0x02) alignHorizontal = "CENTER";
    q += 2;
  }
  if (q + 1 < end && buf[q] === 0x02) {
    if (buf[q + 1] === 0x01) alignVertical = "CENTER";
    else if (buf[q + 1] === 0x02) alignVertical = "BOTTOM";
    q += 2;
  }

  let runStart = -1;
  let runCount = 0;
  const hdrStop = Math.min(end, q + 24);
  for (let i = q; i + 3 < hdrStop; i++) {
    if (buf[i] !== 0x06) continue;
    const cnt = readVarint(buf, i + 1, end);
    if (cnt && cnt.val >= 1 && cnt.val <= 256 && cnt.next < end && buf[cnt.next] === 0x01) {
      runCount = cnt.val;
      runStart = cnt.next;
      break;
    }
  }
  if (runStart < 0) return null;

  const rawRuns: Array<{ key: string; text: string; styleId: string | null }> = [];
  let p = runStart;
  for (let r = 0; r < runCount && p < end; r++) {
    if (buf[p] !== 0x01) {
      let found = -1;
      for (let s = p; s + 4 < Math.min(end, p + 512); s++) {
        if (buf[s] !== 0x01) continue;
        const ck = readCstr(buf, s + 1);
        if (ck && ck.s.length >= 1 && ck.s.length <= 16 && buf[ck.next] === 0x02) {
          found = s;
          break;
        }
      }
      if (found < 0) break;
      p = found;
    }
    const ck = readCstr(buf, p + 1);
    if (!ck) break;
    p = ck.next;
    if (buf[p] !== 0x02) break;
    const ct = readCstr(buf, p + 1);
    if (!ct) break;
    p = ct.next;
    let sid: string | null = null;
    if (p < end && buf[p] === 0x03) {
      const cs = readCstr(buf, p + 1);
      if (cs) {
        if (ID_RE.test(cs.s)) sid = cs.s;
        p = cs.next;
      }
    }
    rawRuns.push({ key: ck.s, text: ct.s, styleId: sid });
    const exactNext = skipTextRunTail(buf, p, end);
    if (exactNext >= 0) {
      p = exactNext;
    } else {
      const nextEnd = Math.min(end, p + 4096);
      let jumped = false;
      for (let s = p; s + 5 <= nextEnd; s++) {
        if (buf[s] === 0x06 && buf[s + 1] === 0x00 && buf[s + 2] === 0x07 && buf[s + 3] === 0x00 && buf[s + 4] === 0x00) {
          p = s + 5;
          jumped = true;
          break;
        }
      }
      if (!jumped) break;
    }
  }

  if (rawRuns.length === 0) return null;
  rawRuns.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // 查找段后颜色范围表 `09 <count>` 与默认样式兜底 `0a <styleId>\0`
  const colorRuns = paintMap ? parseTextColorRuns(buf, p, end) : [];
  let fallbackStyleId: string | null = null;
  const tailStop = Math.min(end, p + 256);
  for (let s = p; s + 3 < tailStop; s++) {
    if (buf[s] === 0x0a && buf[s + 1] !== 0) {
      const cs = readCstr(buf, s + 1);
      if (cs && ID_RE.test(cs.s) && textStyleMap.has(cs.s)) {
        fallbackStyleId = cs.s;
        break;
      }
    }
  }

  // 按字符区间对齐样式段与颜色段
  const styleRuns: NodeTextRun[] = rawRuns.map((r) => {
    const sid = r.styleId ?? fallbackStyleId;
    const st = sid ? textStyleMap.get(sid) : undefined;
    return {
      text: r.text,
      styleId: sid,
      fontFamily: st?.fontFamily ?? null,
      fontPostScriptName: st?.fontPostScriptName ?? null,
      fontSize: st?.fontSize ?? null,
      lineHeight: st?.lineHeight ?? null,
      letterSpacing: st?.letterSpacing ?? null,
      ...(st?.decoration ? { decoration: st.decoration } : {}),
    };
  });

  const fullText = styleRuns.map((r) => r.text).join("");
  let finalRuns: NodeTextRun[] = styleRuns;
  if (colorRuns.length > 1 && paintMap && fullText.length > 0) {
    // 将样式段边界与颜色段边界合并切分，使每个 run 同时具备精确字体与精确颜色
    const cuts = new Set<number>([0, fullText.length]);
    let pos = 0;
    const styleSpans: Array<{ start: number; end: number; run: NodeTextRun }> = [];
    for (const r of styleRuns) {
      const s0 = pos;
      pos += r.text.length;
      styleSpans.push({ start: s0, end: pos, run: r });
      cuts.add(pos);
    }
    for (const cr of colorRuns) {
      if (cr.start >= 0 && cr.start <= fullText.length) cuts.add(cr.start);
      if (cr.end >= 0 && cr.end <= fullText.length) cuts.add(cr.end);
    }
    const sorted = [...cuts].sort((a, b) => a - b);
    const merged: NodeTextRun[] = [];
    for (let k = 0; k + 1 < sorted.length; k++) {
      const a = sorted[k];
      const b = sorted[k + 1];
      if (b <= a) continue;
      const st = styleSpans.find((sp) => sp.start <= a && a < sp.end)?.run ?? styleRuns[0];
      const cr = colorRuns.find((c) => c.start <= a && a < c.end);
      const col = cr ? (paintMap.get(cr.refId)?.color ?? null) : null;
      merged.push({
        ...st,
        text: fullText.slice(a, b),
        ...(col ? { color: col } : {}),
      });
    }
    if (merged.length > 0) finalRuns = merged;
  }

  const primary = finalRuns.find((r) => r.fontSize !== null) ?? finalRuns[0];
  const uniqueStyleIds = new Set(finalRuns.map((r) => r.styleId ?? ""));
  const hasMultiColors = colorRuns.length > 1 && new Set(colorRuns.map((c) => c.refId)).size > 1;
  const out: NodeText = {
    characters: fullText,
    alignHorizontal,
    ...(alignVertical !== "TOP" ? { alignVertical } : {}),
    fontFamily: primary.fontFamily,
    fontPostScriptName: primary.fontPostScriptName,
    fontSize: primary.fontSize,
    lineHeight: primary.lineHeight,
    letterSpacing: primary.letterSpacing,
    ...(primary.decoration ? { decoration: primary.decoration } : {}),
  };
  if (finalRuns.length > 1 && (uniqueStyleIds.size > 1 || hasMultiColors)) {
    out.runs = finalRuns;
  }
  return out;
}

/**
 * 解析记录尾部的四边独立描边宽度：`2c 00 2d <top> <right> <bottom> <left>`（每边 `00` 或 4B 紧凑浮点）。
 * 仅当存在非零边且四边不全等时返回 `[t, r, b, l]`，否则返回 null（四边等宽沿用 strokeWeight）。
 */
export function parseIndividualStrokeWeights(
  buf: Buffer,
  geomPos: number,
  end: number,
): [number, number, number, number] | null {
  // 2d 出现在节点记录末尾（通常位于末尾 48 字节内），反向搜索效率高且避免撞到前面的 JSON/浮点
  const start = Math.max(geomPos, end - 96);
  for (let i = end - 6; i >= start; i--) {
    if (buf[i] !== 0x2d) continue;
    // 要求前导为 `2c 00` 或 `27 00` / `00`（现代记录均为 `2c 00 2d`，legacy 为 `27 00 2d` 或 `1d 01 2d`）
    const prevOk =
      (i >= 2 && buf[i - 2] === 0x2c && buf[i - 1] === 0x00) ||
      (i >= 2 && buf[i - 2] === 0x27 && buf[i - 1] === 0x00) ||
      (i >= 2 && buf[i - 2] === 0x1d && buf[i - 1] === 0x01);
    if (!prevOk) continue;

    let q = i + 1;
    const ws: number[] = [];
    let ok = true;
    for (let k = 0; k < 4; k++) {
      if (q >= end) { ok = false; break; }
      if (buf[q] === 0x00) {
        ws.push(0);
        q += 1;
      } else if (q + 4 <= end && plausibleTag(buf[q])) {
        const v = decFloat(buf, q);
        if (!Number.isFinite(v) || v < 0 || v > 500) { ok = false; break; }
        ws.push(v);
        q += 4;
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    // 紧随其后应为 `2e` 或 `00` 记录尾
    if (q < end && buf[q] !== 0x2e && buf[q] !== 0x00) continue;
    const anyPos = ws.some((v) => v > 0);
    const allEq = ws.every((v) => Math.abs(v - ws[0]) < 1e-4);
    if (anyPos && !allEq) {
      return [ws[0], ws[1], ws[2], ws[3]];
    }
    return null;
  }
  return null;
}

/**
 * 解析容器的 clipsContent（overflow: hidden）：
 *   - legacy FRAME：`1c 07 09` / `1c 07 0a` → true，`1c 07 03` → false（yogurt 63/63 实测 100%）；
 *   - modern FRAME/COMPONENT/COMPONENT_SET：`1c 07 01 01 ... 05 <0|1> 06 <0|1>` 中 `06 01` → true、`06 00` → false（antd5 FRAME 33/33 实测 100%）。
 */
export function parseClipsContent(
  buf: Buffer,
  geomPos: number,
  end: number,
  type: string | null,
): boolean | undefined {
  if (type !== "FRAME" && type !== "COMPONENT" && type !== "COMPONENT_SET") return undefined;
  const stop1c = Math.min(end, geomPos + 384);
  let b1 = -1;
  for (let i = geomPos; i + 3 < stop1c; i++) {
    if (buf[i] === 0x1c && buf[i + 1] === 0x07) { b1 = i; break; }
  }
  if (b1 < 0) return undefined;
  const c = buf[b1 + 2];
  if (c === 0x09 || c === 0x0a) return true;
  if (c === 0x03) return false;
  if (c === 0x01 && buf[b1 + 3] === 0x01) {
    const stop = Math.min(end, b1 + 56);
    for (let q = b1 + 4; q + 3 < stop; q++) {
      if (buf[q] === 0x05 && buf[q + 1] <= 1 && buf[q + 2] === 0x06 && buf[q + 3] <= 1) {
        return buf[q + 3] === 1;
      }
    }
  }
  return undefined;
}

const IMAGE_CDN_BASE = "https://image-resource.mastergo.com/";

/**
 * 解析节点几何/布局属性。
 */
export function parseNodeGeometry(
  buf: Buffer,
  geomPos: number,
  end: number,
  type: string | null,
  paintMap?: Map<string, PaintEntry>,
  gradientMap?: Map<string, NodePaint[]>,
  effectMap?: Map<string, NodeEffectItem[]>,
): NodeGeometry {
  const g: NodeGeometry = {
    width: null,
    height: null,
    opacity: null,
    cornerRadius: null,
    x: 0,
    y: 0,
    positionSignResolved: true,
    rotation: 0,
    transform: { tx: 0, ty: 0, m00: 1, m01: 0, m10: 0, m11: 1 },
    fills: [],
    strokes: [],
    effects: [],
    strokeWeight: null,
    strokeAlign: null,
    constraints: null,
    autoLayout: null,
  };

  g.width = findFloatField(buf, geomPos, end, 0x0e, 0.001, 50000);
  g.height = findFloatField(buf, geomPos, end, 0x0f, 0.001, 50000);
  g.opacity = findFloatField(buf, geomPos, end, 0x0a, 0, 1);

  // strokeWeight（0x10，位于 13 引用块之前）
  {
    let swStop = Math.min(end, geomPos + 256);
    for (let i = geomPos; i + 1 < swStop; i++) {
      if (buf[i] === 0x13 && (buf[i + 1] === 0x01 || buf[i + 1] === 0x02 || buf[i + 1] === 0x03)) {
        swStop = i;
        break;
      }
    }
    for (let i = geomPos; i + 2 <= swStop; i++) {
      if (buf[i] !== 0x10) continue;
      if (buf[i + 1] === 0x00) { g.strokeWeight = 0; break; }
      const v = decFloat(buf, i + 1);
      if (plausibleTag(buf[i + 1]) && v > 0 && v <= 5000) { g.strokeWeight = v; break; }
    }
    if (g.strokeWeight === null) g.strokeWeight = 1;
  }

  // strokeAlign（0x13：01=CENTER、02=INSIDE、03=OUTSIDE）
  g.strokeAlign = "CENTER";
  {
    const stop = Math.min(end, geomPos + 256);
    for (let i = geomPos; i + 1 < stop; i++) {
      if (buf[i] !== 0x13) continue;
      const v = buf[i + 1];
      if (v === 0x01) { g.strokeAlign = "CENTER"; break; }
      if (v === 0x02) { g.strokeAlign = "INSIDE"; break; }
      if (v === 0x03) { g.strokeAlign = "OUTSIDE"; break; }
    }
  }

  // constraints（0b=vertical、0c=horizontal）
  {
    const stop = Math.min(end, geomPos + 16);
    const dec = (v: number | undefined): string =>
      v === 0x01 ? "END" : v === 0x03 ? "CENTER" : v === 0x04 ? "SCALE" : "START";
    let vv: number | undefined;
    let hv: number | undefined;
    for (let i = geomPos; i + 1 < stop; i++) {
      if (buf[i] === 0x0b && buf[i + 1] <= 0x05) vv = buf[i + 1];
      else if (buf[i] === 0x0c && buf[i + 1] <= 0x05) hv = buf[i + 1];
    }
    g.constraints = { horizontal: dec(hv), vertical: dec(vv) };
  }

  // x / y 与仿射变换（18 块）
  const stop18 = Math.min(end, geomPos + 256);
  for (let i = geomPos; i + 1 < stop18; i++) {
    if (buf[i] !== 0x18) continue;
    let j = i + 1;
    const subs: Record<number, number> = {};
    while (j < end && buf[j] !== 0) {
      const sub = buf[j];
      const tag = buf[j + 1];
      if (sub >= 1 && sub <= 6 && j + 5 <= end && plausibleTag(tag)) {
        subs[sub] = decFloatSigned(buf, j + 1);
        j += 5;
      } else if (sub >= 3 && sub <= 6 && tag === 0x00) {
        subs[sub] = 0;
        j += 2;
      } else {
        j += 1;
      }
    }
    g.x = subs[1] ?? 0;
    g.y = subs[2] ?? 0;
    const m00 = subs[3] ?? 1;
    const m11 = subs[4] ?? 1;
    const m01 = subs[5] ?? 0;
    const m10 = subs[6] ?? 0;
    g.rotation = (Math.atan2(m10 || 0, m00 || 0) * 180) / Math.PI;
    g.transform = { tx: g.x, ty: g.y, m00, m01, m10, m11 };
    break;
  }

  // cornerRadius：RECTANGLE 走 1c 03 01 04（支持 0 值单字节 00 的混合圆角）；容器走 1c 07 04 04
  if (type === "RECTANGLE") {
    const stop = Math.min(end, geomPos + 256);
    for (let i = geomPos; i + 3 < stop; i++) {
      if (buf[i] !== 0x1c || buf[i + 1] !== 0x03) continue;
      const c1 = buf[i + 2];
      const c2 = buf[i + 3];
      if (c1 === 0x01 && c2 === 0x04) {
        let q = i + 4;
        const rs: number[] = [];
        let ok = true;
        for (let k = 0; k < 4; k++) {
          if (q >= end) { ok = false; break; }
          if (buf[q] === 0x00) {
            rs.push(0);
            q += 1;
          } else if (q + 4 <= end && plausibleTag(buf[q])) {
            const v = decFloat(buf, q);
            if (!Number.isFinite(v) || v < 0 || v > 9999) { ok = false; break; }
            rs.push(v);
            q += 4;
          } else {
            ok = false;
            break;
          }
        }
        if (ok && rs.some((v) => v > 0)) {
          const allEq = rs.every((r) => Math.abs(r - rs[0]) < 0.001);
          g.cornerRadius = allEq ? rs[0] : rs;
        }
      }
      break;
    }
  } else if (
    type === "FRAME" ||
    type === "INSTANCE" ||
    type === "COMPONENT" ||
    type === "COMPONENT_SET" ||
    type === "GROUP" ||
    type === null
  ) {
    g.cornerRadius = parseContainerCornerRadius(buf, geomPos, end);
  }

  // fills / strokes / effects
  if (paintMap || gradientMap || effectMap) {
    const stopP = Math.min(end, geomPos + 512);
    for (let i = geomPos; i + 1 < stopP; i++) {
      const k = buf[i];
      if (k === 0x17 && buf[i + 1] !== 0 && effectMap) {
        const c = readCstr(buf, i + 1);
        if (c && ID_RE.test(c.s)) {
          const effs = effectMap.get(c.s);
          if (effs && effs.length) {
            for (const ef of effs) g.effects.push(ef);
          }
          i = c.next - 1;
        }
        continue;
      }
      let refId: string | null = null;
      let target: NodePaint[] | null = null;
      if (i + 5 < stopP && k === 0x09 && buf[i + 1] === 0x01 && buf[i + 2] === 0x02 && buf[i + 3] === 0x02 && buf[i + 4] === 0x03) {
        const c = readCstr(buf, i + 5);
        if (c && ID_RE.test(c.s)) { refId = c.s; target = g.fills; i = c.next - 1; }
      } else if ((k === 0x15 || k === 0x16) && buf[i + 1] !== 0) {
        const c = readCstr(buf, i + 1);
        if (c && ID_RE.test(c.s)) {
          refId = c.s;
          target = k === 0x15 ? g.fills : g.strokes;
          i = c.next - 1;
        }
      }
      if (refId === null || target === null) continue;
      if (target.some((existing) => existing.refId === refId)) continue;
      const grads = gradientMap?.get(refId);
      if (grads && grads.length) {
        for (const gp of grads) target.push(gp);
        continue;
      }
      const entry = paintMap?.get(refId);
      const paint: NodePaint = {
        refId,
        kind: entry ? entry.kind : "UNKNOWN",
        color: entry ? entry.color : null,
      };
      if (entry?.imageRef) {
        paint.imageRef = entry.imageRef;
        paint.imageUrl = `${IMAGE_CDN_BASE}${entry.imageRef}`;
      }
      if (entry?.scaleMode) paint.scaleMode = entry.scaleMode;
      if (entry?.isVisible === false) paint.isVisible = false;
      target.push(paint);
    }
  }

  g.autoLayout = parseAutoLayout(buf, geomPos, end);
  const sws = parseIndividualStrokeWeights(buf, geomPos, end);
  if (sws) g.strokeWeights = sws;
  const clips = parseClipsContent(buf, geomPos, end, type);
  if (clips !== undefined) g.clipsContent = clips;
  return g;
}
