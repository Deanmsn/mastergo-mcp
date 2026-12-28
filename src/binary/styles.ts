/**
 * 文件级样式、变量与样式族视图（全部基于缓存的样式索引表与定义表）。
 */

import { ID_RE, readCstr, readFloatOrZero, splitFontName } from "./codec.js";
import {
  CUSTOM_SUB_KIND,
  getEffectTable,
  getGradientTable,
  getPaintTable,
  scanStyleIndex,
} from "./tables.js";
import type {
  EffectStyle,
  LayoutGrid,
  NodeColor,
  NodePaint,
  PaintStyle,
  StyleIndexRecord,
  StyleKind,
  TextStyle,
  TokenStyleEntry,
  VariableEntry,
} from "./types.js";

// ============================================================================
// 颜色样式（PAINT）
// ============================================================================

export function listLocalPaintStyles(buf: Buffer, fileId: string): PaintStyle[] {
  const paintMap = getPaintTable(buf);
  const gradientMap = getGradientTable(buf);
  const styles: PaintStyle[] = [];

  for (const rec of scanStyleIndex(buf, fileId)) {
    if (rec.kind !== "PAINT") continue;
    const grads = gradientMap.get(rec.id);
    const paints: NodePaint[] = grads && grads.length ? grads : (() => {
      const entry = paintMap.get(rec.id);
      return [
        {
          refId: rec.id,
          kind: entry ? entry.kind : "GRADIENT",
          color: entry ? entry.color : null,
          ...(entry?.imageRef ? { imageRef: entry.imageRef } : {}),
        },
      ];
    })();
    styles.push({
      id: rec.id,
      name: rec.name,
      type: "PAINT",
      collectionId: "M:1",
      collectionName: "集合",
      ukey: rec.ukey,
      sourceFileId: rec.sourceFileId,
      isExternal: rec.isExternal,
      paints,
    });
  }
  return styles;
}

// ============================================================================
// 文字样式（TEXT）
// ============================================================================

function parseTextStyleBody(buf: Buffer, rec: StyleIndexRecord): TextStyle | null {
  let p = rec.bodyPos;
  if (buf[p] === 0x02) p += 4;
  if (buf[p] === 0x01) p += 2;

  let postScript: string | null = null;
  let fontHash: string | null = null;
  let fontSize: number | null = null;
  let lineHeight: number | null = null;
  let letterSpacingValue: number | null = null;

  while (p < rec.keyPos) {
    const tag = buf[p];
    if (tag === 0x03 || tag === 0x0c || tag === 0x0f || tag === 0x12) {
      const s = readCstr(buf, p + 1);
      if (!s || s.next > rec.keyPos) break;
      if (tag === 0x03 || tag === 0x0c) postScript = s.s;
      else if (tag === 0x0f) fontHash = s.s;
      p = s.next;
    } else if (tag === 0x04 || tag === 0x05 || tag === 0x08 || tag === 0x0e) {
      const f = readFloatOrZero(buf, p + 1);
      if (tag === 0x04) fontSize = f.value;
      else if (tag === 0x05) lineHeight = f.value;
      else if (tag === 0x08) letterSpacingValue = f.value;
      p = f.next;
    } else if (tag === 0x13) {
      p += 9;
    } else if (tag === 0x06 || tag === 0x07 || (tag >= 0x09 && tag <= 0x0b) || tag === 0x0d) {
      p += 2;
    } else {
      break;
    }
  }

  if (fontSize === null) return null;
  if (!rec.anchored && p < rec.keyPos) return null;

  return {
    id: rec.id,
    name: rec.name,
    type: "TEXT",
    ukey: rec.ukey,
    sourceFileId: rec.sourceFileId,
    isExternal: rec.isExternal,
    collectionId: "M:1",
    collectionName: "集合",
    description: rec.description,
    fontName: postScript ? splitFontName(postScript) : null,
    fontPostScriptName: postScript,
    fontSize,
    lineHeight: lineHeight === null ? null : { value: lineHeight, unit: "PIXELS" },
    letterSpacing:
      letterSpacingValue === null ? null : { value: letterSpacingValue, unit: "PERCENT" },
    fontHash,
  };
}

export function listLocalTextStyles(buf: Buffer, fileId: string): TextStyle[] {
  const out: TextStyle[] = [];
  for (const rec of scanStyleIndex(buf, fileId)) {
    if (rec.kind !== "TEXT") continue;
    const st = parseTextStyleBody(buf, rec);
    if (st) out.push(st);
  }
  return out;
}

// ============================================================================
// 效果样式（EFFECT）
// ============================================================================

export function listLocalEffectStyles(buf: Buffer, fileId: string): EffectStyle[] {
  const table = getEffectTable(buf);
  const out: EffectStyle[] = [];
  for (const rec of scanStyleIndex(buf, fileId)) {
    if (rec.kind !== "EFFECT") continue;
    out.push({
      id: rec.id,
      name: rec.name,
      type: "EFFECT",
      ukey: rec.ukey,
      sourceFileId: rec.sourceFileId,
      isExternal: rec.isExternal,
      collectionId: "M:1",
      collectionName: "集合",
      description: rec.description,
      effects: table.get(rec.id) ?? [],
    });
  }
  return out;
}

// ============================================================================
// 变量（Variables / Design Tokens）
// ============================================================================

function parseNumericStyleBody(
  buf: Buffer,
  bodyPos: number,
  keyPos: number,
): { type: StyleKind; sub: number; values: number[] } | null {
  if (buf[bodyPos] !== 0x01 || buf[bodyPos + 2] !== 0x02) return null;
  const sub = buf[bodyPos + 1];
  const type = CUSTOM_SUB_KIND[sub];
  if (!type) return null;
  const count = buf[bodyPos + 3];
  const expect = type === "CORNER_RADIUS" ? 4 : 1;
  if (count !== expect && !(type === "PADDING" && count >= 1 && count <= 4)) return null;
  if (count < 1 || count > 8) return null;
  let p = bodyPos + 4;
  const values: number[] = [];
  for (let k = 0; k < count; k++) {
    const f = readFloatOrZero(buf, p);
    values.push(f.value);
    p = f.next;
  }
  if (p > keyPos) return null;
  return { type, sub, values };
}

export function listLocalVariables(buf: Buffer, fileId: string): VariableEntry[] {
  const paintMap = getPaintTable(buf);
  const out: VariableEntry[] = [];

  for (const rec of scanStyleIndex(buf, fileId)) {
    let type: VariableEntry["type"];
    if (rec.kind === "SPACING" || rec.kind === "PADDING" || rec.kind === "NUMBER") type = "NUMBER";
    else if (rec.kind === "PAINT" || rec.kind === "EFFECT" || rec.kind === "TEXT" || rec.kind === "CORNER_RADIUS") type = rec.kind;
    else continue;

    let color: NodeColor | null = null;
    let floatData: number[] | null = null;
    if (rec.kind === "PAINT") {
      const entry = paintMap.get(rec.id);
      color = entry ? entry.color : null;
    } else if (rec.kind === "CORNER_RADIUS" || rec.kind === "NUMBER" || rec.kind === "SPACING" || rec.kind === "PADDING") {
      floatData = parseNumericStyleBody(buf, rec.bodyPos, rec.keyPos)?.values ?? null;
    }
    out.push({
      id: rec.id,
      name: rec.name,
      type,
      collectionId: "M:1",
      collectionName: "集合",
      ukey: rec.ukey,
      sourceFileId: rec.sourceFileId,
      isExternal: rec.isExternal,
      description: rec.description,
      color,
      floatData,
    });
  }

  return out;
}

// ============================================================================
// 样式族视图（SPACING / PADDING / CORNER_RADIUS / STROKE_WIDTH / GRID）
// ============================================================================

const TOKEN_STYLE_KINDS: StyleKind[] = ["SPACING", "PADDING", "CORNER_RADIUS", "STROKE_WIDTH", "GRID"];

const GRID_TYPE_BY_N: Record<number, LayoutGrid["gridType"]> = {
  1: "GRID",
  2: "COLUMNS",
  3: "ROWS",
};

const GRID_ALIGN_BY_N: Record<number, string> = {
  3: "CENTER",
};

const GRID_DEFAULTS = {
  sectionSize: 8,
  count: 8,
  gutterSize: 16,
  offset: 0,
  alignment: "STRETCH",
};

function parseStrokeWidthBody(buf: Buffer, bodyPos: number, keyPos: number): number[] | null {
  if (buf[bodyPos] !== 0x02) return null;
  const count = buf[bodyPos + 1];
  if (count < 1 || count > 8) return null;
  let p = bodyPos + 2;
  const values: number[] = [];
  for (let k = 0; k < count; k++) {
    const f = readFloatOrZero(buf, p);
    values.push(f.value);
    p = f.next;
  }
  if (p > keyPos) return null;
  return values;
}

function parseLayoutGridFields(
  buf: Buffer,
  start: number,
): Omit<LayoutGrid, "id" | "styleId"> | null {
  let p = start;
  let gridType: LayoutGrid["gridType"] = null;
  let color: LayoutGrid["color"] = null;
  let sectionSize: number | null = null;
  let count: number | null = null;
  let gutterSize: number | null = null;
  let offset: number | null = null;
  let alignment: string | null = null;
  let isVisible = true;

  while (p < buf.length) {
    const f = buf[p];
    if (f === 0x00) break;
    if (f === 0x04) {
      gridType = GRID_TYPE_BY_N[buf[p + 1]] ?? null;
      p += 2;
    } else if (f === 0x05) {
      const a = readFloatOrZero(buf, p + 1);
      const r = readFloatOrZero(buf, a.next);
      const g = readFloatOrZero(buf, r.next);
      const b = readFloatOrZero(buf, g.next);
      color = { r: r.value, g: g.value, b: b.value, a: a.value };
      p = b.next;
    } else if (f === 0x07 || f === 0x09 || f === 0x0a || f === 0x0b) {
      const v = readFloatOrZero(buf, p + 1);
      if (f === 0x07) sectionSize = v.value;
      else if (f === 0x09) count = v.value;
      else if (f === 0x0a) gutterSize = v.value;
      else offset = v.value;
      p = v.next;
    } else if (f === 0x08) {
      alignment = GRID_ALIGN_BY_N[buf[p + 1]] ?? null;
      p += 2;
    } else if (f === 0x0c) {
      isVisible = buf[p + 1] !== 0;
      p += 2;
    } else {
      return null;
    }
  }
  if (p >= buf.length || buf[p] !== 0x00 || !color) return null;

  const type = gridType ?? "GRID";
  const base: Omit<LayoutGrid, "id" | "styleId"> = {
    gridType: type,
    color,
    sectionSize: sectionSize ?? GRID_DEFAULTS.sectionSize,
    isVisible,
  };
  if (type === "COLUMNS" || type === "ROWS") {
    base.count = count ?? GRID_DEFAULTS.count;
    base.gutterSize = gutterSize ?? GRID_DEFAULTS.gutterSize;
    base.offset = offset ?? GRID_DEFAULTS.offset;
    base.alignment = alignment ?? GRID_DEFAULTS.alignment;
  }
  return base;
}

function scanLayoutGridObjects(buf: Buffer, gridStyleIds: Set<string>): Map<string, LayoutGrid[]> {
  const out = new Map<string, LayoutGrid[]>();
  if (gridStyleIds.size === 0) return out;

  for (let i = 0; i + 8 < buf.length; i++) {
    if (buf[i] !== 0x01) continue;
    const ca = readCstr(buf, i + 1);
    if (!ca || !ID_RE.test(ca.s)) continue;
    if (buf[ca.next] !== 0x02) continue;
    const cb = readCstr(buf, ca.next + 1);
    if (!cb || !ID_RE.test(cb.s)) continue;
    if (!gridStyleIds.has(cb.s)) continue;
    if (buf[cb.next] !== 0x03) continue;
    const cc = readCstr(buf, cb.next + 1);
    if (!cc || cc.s[0] !== "a") continue;

    const fields = parseLayoutGridFields(buf, cc.next);
    if (!fields) continue;

    const grid: LayoutGrid = { id: ca.s, styleId: cb.s, ...fields };
    const arr = out.get(cb.s);
    if (arr) arr.push(grid);
    else out.set(cb.s, [grid]);
  }
  return out;
}

export function listTokenStyles(buf: Buffer, fileId: string): TokenStyleEntry[] {
  const recs = scanStyleIndex(buf, fileId);
  const gridIds = new Set(recs.filter((r) => r.kind === "GRID").map((r) => r.id));
  const gridsByStyleId = scanLayoutGridObjects(buf, gridIds);

  const out: TokenStyleEntry[] = [];
  for (const rec of recs) {
    if (!TOKEN_STYLE_KINDS.includes(rec.kind)) continue;
    let values: number[] | null = null;
    let layoutGrids: LayoutGrid[] | undefined;
    if (rec.kind === "STROKE_WIDTH") {
      values = parseStrokeWidthBody(buf, rec.bodyPos, rec.keyPos);
    } else if (rec.kind === "GRID") {
      layoutGrids = gridsByStyleId.get(rec.id) ?? [];
    } else {
      values = parseNumericStyleBody(buf, rec.bodyPos, rec.keyPos)?.values ?? null;
    }
    out.push({
      id: rec.id,
      name: rec.name,
      type: rec.kind as TokenStyleEntry["type"],
      ukey: rec.ukey,
      sourceFileId: rec.sourceFileId,
      isExternal: rec.isExternal,
      description: rec.description,
      values,
      ...(layoutGrids ? { layoutGrids } : {}),
    });
  }
  return out;
}
