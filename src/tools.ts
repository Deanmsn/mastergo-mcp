/**
 * MCP 工具实现（基于 MasterGo **网页接口**自研，不依赖官方 MCP 网关 /mcp/*）。
 *
 * 认证：浏览器 Cookie（MG_COOKIE）即可；无需付费席位 / 个人访问令牌。
 * 当前已实现（14 个）：
 *   - get_file_meta：文件元信息（/api/v1/documents/{id}，含 cover 封面路径）
 *   - list_pages：页面列表（解析 /data/{fileKey} 私有二进制索引）
 *   - list_frames：轻量画板目录（仅返回页面顶层画板/容器的 id/name/w/h/x/y，极省 Token）
 *   - get_file_nodes：全量节点索引（页面 + 全部名节点的 id/名称，可搜索过滤）
 *   - get_page_tree：节点树（父子层级 + 类型 + 几何/布局/单边描边/裁剪/颜色/阴影模糊/文本）
 *   - inspect_frame：高精度、超低 Token 单个画板/组件 CSS 嵌套树（默认紧凑 JSON / 可选 DSL，前端还原首选）
 *   - download_image：将设计稿中的 IMAGE 资源（imageRef / imageUrl / cover）直接下载到本地目录
 *   - list_styles：文件内颜色样式（PAINT）
 *   - list_text_styles：文件内文字样式（TEXT）
 *   - list_effect_styles：文件内效果样式（EFFECT，阴影/模糊）
 *   - list_variables：文件内变量（Design Tokens；实测与「样式」是同一批对象）
 *   - list_token_styles：文件内样式族（SPACING/PADDING/CORNER_RADIUS/STROKE_WIDTH/GRID）
 *   - list_components：文件内组件（COMPONENT/COMPONENT_SET，无独立编码表，本质是带自引用 ukey 的容器节点）
 *   - diff_files：两份文件/页面的节点树差异对比（新增/删除/修改，修改带字段级明细）
 * 仍待加入：图片/切图导出（**暂不考虑**，待开发者后期指明再做，见 NEXT.md）。
 *
 * 样式与变量共用一张「样式索引表」，其类型判别式是记录内的 `05 <n>`：
 * n=1 → PAINT、n=2 → EFFECT、n=3 → TEXT、n=4 → GRID、n=5 → STROKE_WIDTH、
 * n=6 → CUSTOM（数值族，再由子块 `01 <sub>` 细分：1=Spacing/2=Padding/3=Radius/4=CrossSpacing）。
 * 这套取值取自 MasterGo 客户端自身的枚举，详见 node-tree.ts。
 */

import { z } from "zod";
import type { MasterGoClient } from "./mastergo.js";
import { MasterGoError, extractIdsFromUrl } from "./mastergo.js";
import { diffTrees } from "./diff.js";

export interface ToolDef {
  name: string;
  description: string;
  params: z.ZodRawShape;
  run: (client: MasterGoClient, args: Record<string, unknown>) => Promise<string>;
}

function normalize(fileIdOrUrl: string): {
  fileId: string;
  pageId?: string;
  targetLayerId?: string;
  layerId?: string;
} {
  if (/^https?:\/\//.test(fileIdOrUrl)) return extractIdsFromUrl(fileIdOrUrl);
  return { fileId: fileIdOrUrl };
}

function roundNum(v: number): number {
  return Math.round(v * 100) / 100;
}

function formatCssColor(c: { r: number; g: number; b: number; a: number } | null | undefined): string | null {
  if (!c) return null;
  const r = Math.max(0, Math.min(255, Math.round(c.r * 255)));
  const g = Math.max(0, Math.min(255, Math.round(c.g * 255)));
  const b = Math.max(0, Math.min(255, Math.round(c.b * 255)));
  const a = roundNum(c.a);
  if (a >= 0.999) {
    return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function computeGradientAngleDeg(handles: Array<{ x: number; y: number }> | undefined): number | undefined {
  if (!Array.isArray(handles) || handles.length < 2) return undefined;
  const dx = handles[1].x - handles[0].x;
  const dy = handles[1].y - handles[0].y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return undefined;
  const deg = ((Math.atan2(dy, dx) * 180) / Math.PI + 90 + 360) % 360;
  return roundNum(deg);
}

export function inferFontWeight(fontName: string | null | undefined): number | undefined {
  if (!fontName) return undefined;
  const s = fontName.toLowerCase();
  if (/black|heavy|超黑/.test(s)) return 900;
  if (/extrabold|ultrabold/.test(s)) return 800;
  if (/(^|[-_\s])bold|粗体/.test(s)) return 700;
  if (/semibold|demibold|中粗/.test(s)) return 600;
  if (/medium|中黑/.test(s)) return 500;
  if (/extralight|ultralight|纤细/.test(s)) return 200;
  if (/light|细体/.test(s)) return 300;
  if (/thin|hairline|极细/.test(s)) return 100;
  if (/regular|normal|book|常规/.test(s)) return 400;
  return undefined;
}

function formatPaintsCompact(paints: any[]): unknown[] {
  const out: unknown[] = [];
  for (const p of paints || []) {
    if (p.isVisible === false) continue;
    if (p.kind === "SOLID" && p.color) {
      const hex = formatCssColor(p.color);
      if (hex) out.push(hex);
    } else if (p.kind === "GRADIENT" && Array.isArray(p.gradientStops)) {
      const gradType = p.type || "GRADIENT_LINEAR";
      const stopParts = p.gradientStops.map((s: any) => `${formatCssColor(s.color)} ${Math.round(s.position * 100)}%`);
      if (gradType === "GRADIENT_LINEAR") {
        const angle = computeGradientAngleDeg(p.gradientHandlePositions);
        out.push(
          angle !== undefined
            ? `linear-gradient(${angle}deg, ${stopParts.join(", ")})`
            : `linear-gradient(${stopParts.join(", ")})`
        );
      } else {
        const gradOut: Record<string, unknown> = {
          type: gradType,
          stops: p.gradientStops.map((s: any) => ({
            pos: roundNum(s.position),
            color: formatCssColor(s.color),
          })),
        };
        if (Array.isArray(p.gradientHandlePositions) && p.gradientHandlePositions.length > 0) {
          gradOut.handles = p.gradientHandlePositions.map((h: any) => ({
            x: roundNum(h.x),
            y: roundNum(h.y),
          }));
        }
        out.push(gradOut);
      }
    } else if (p.kind === "IMAGE") {
      const target = p.imageUrl || (p.imageRef ? `https://image-resource.mastergo.com/${p.imageRef}` : p.refId);
      const fit = p.scaleMode === "FILL" ? "cover" : p.scaleMode === "FIT" ? "contain" : p.scaleMode === "TILE" ? "repeat" : "";
      out.push(fit ? `image(${target}, ${fit})` : `image(${target})`);
    }
  }
  return out;
}

const PURE_VECTOR_TYPES = new Set(["PEN", "ELLIPSE", "LINE", "RECTANGLE", "BOOLEAN_OPERATION"]);

/** 判断容器是否为纯矢量小图标（≤64×64、无文本/图片/自动布局、全矢量叶节点），可折叠为单个 ICON 节省 Token */
function tryCollapseIcon(
  n: any,
  metaById: Map<string, any>,
  children: Record<string, any[]>,
  includeHidden: boolean
): { shapes: number; color?: string } | null {
  if (n.type !== "GROUP" && n.type !== "FRAME" && n.type !== "INSTANCE") return null;
  const g = n.geometry || {};
  if (typeof g.width !== "number" || typeof g.height !== "number") return null;
  if (g.width <= 0 || g.height <= 0 || g.width > 64 || g.height > 64) return null;
  if (g.autoLayout && g.autoLayout.flexMode && g.autoLayout.flexMode !== "NONE") return null;
  const directKids = (children[n.id] ?? []).filter((c: any) => {
    const m = metaById.get(c.id);
    return m && (includeHidden || m.isVisible !== false);
  });
  if (directKids.length === 0) return null;

  let shapes = 0;
  let primaryColor: string | undefined;
  const stack = [...directKids];
  while (stack.length) {
    const cur = metaById.get(stack.pop().id);
    if (!cur || (!includeHidden && cur.isVisible === false)) continue;
    if (cur.type === "TEXT") return null;
    const cg = cur.geometry || {};
    if ((cg.fills || []).some((f: any) => f.kind === "IMAGE")) return null;
    const subKids = (children[cur.id] ?? []).filter((k: any) => {
      const m = metaById.get(k.id);
      return m && (includeHidden || m.isVisible !== false);
    });
    if (subKids.length > 0) {
      if (cur.type !== "GROUP" && cur.type !== "FRAME" && cur.type !== "BOOLEAN_OPERATION" && cur.type !== "INSTANCE") {
        return null;
      }
      for (const sk of subKids) stack.push(sk);
    } else {
      if (!PURE_VECTOR_TYPES.has(cur.type)) return null;
      shapes++;
      if (!primaryColor) {
        const fills = formatPaintsCompact(cg.fills);
        if (typeof fills[0] === "string") primaryColor = fills[0];
        else {
          const strokes = formatPaintsCompact(cg.strokes);
          if (typeof strokes[0] === "string") primaryColor = strokes[0];
        }
      }
    }
  }
  return shapes >= 2 ? { shapes, ...(primaryColor ? { color: primaryColor } : {}) } : null;
}

function formatNodeCompact(
  id: string,
  metaById: Map<string, any>,
  children: Record<string, any[]>,
  depth: number,
  maxDepth: number,
  includeHidden: boolean,
  collapseIcons: boolean,
  parentIsFlex = false
): Record<string, unknown> | null {
  const n = metaById.get(id);
  if (!n) return null;
  if (!includeHidden && n.isVisible === false) return null;

  const g = n.geometry || {};

  // 纯矢量小图标折叠（仅对非根节点生效，避免把用户显式查询的图标根节点自身折掉）
  if (collapseIcons && depth > 0) {
    const icon = tryCollapseIcon(n, metaById, children, includeHidden);
    if (icon) {
      const iconItem: Record<string, unknown> = {
        id: n.id,
        name: n.name,
        type: "ICON",
        w: roundNum(g.width),
        h: roundNum(g.height),
      };
      if (!parentIsFlex) {
        if (typeof g.x === "number" && g.x !== 0) iconItem.x = roundNum(g.x);
        if (typeof g.y === "number" && g.y !== 0) iconItem.y = roundNum(g.y);
      }
      if (icon.color) iconItem.color = icon.color;
      iconItem.shapes = icon.shapes;
      return iconItem;
    }
  }

  const item: Record<string, unknown> = {
    id: n.id,
    type: n.type,
  };
  // TEXT 节点名称与正文一致时省略 name，避免长文案双倍占 Token
  if (n.name && !(n.type === "TEXT" && n.text?.characters && n.name === n.text.characters)) {
    item.name = n.name;
  }
  if (n.isVisible === false) item.visible = false;
  if (n.isMask) item.isMask = true;

  if (!parentIsFlex) {
    if (typeof g.x === "number" && g.x !== 0) item.x = roundNum(g.x);
    if (typeof g.y === "number" && g.y !== 0) item.y = roundNum(g.y);
  }
  if (typeof g.width === "number") item.w = roundNum(g.width);
  if (typeof g.height === "number") item.h = roundNum(g.height);
  if (typeof g.opacity === "number" && g.opacity < 0.999) item.opacity = roundNum(g.opacity);
  if (typeof g.rotation === "number" && Math.abs(g.rotation) > 0.01) item.rotation = roundNum(g.rotation);
  if (g.cornerRadius !== null && g.cornerRadius !== undefined) {
    item.radius = Array.isArray(g.cornerRadius) ? g.cornerRadius.map(roundNum) : roundNum(g.cornerRadius);
  }
  if (g.clipsContent === true) item.overflow = "hidden";

  const fills = formatPaintsCompact(g.fills);
  if (fills.length > 0) {
    if (n.type === "TEXT") {
      item.color = fills.length === 1 ? fills[0] : fills;
    } else {
      item.bg = fills.length === 1 ? fills[0] : fills;
    }
  }

  const strokes = formatPaintsCompact(g.strokes);
  const sws: number[] | null = Array.isArray(g.strokeWeights) && g.strokeWeights.length === 4 ? g.strokeWeights : null;
  if (strokes.length > 0 && (sws !== null || g.strokeWeight !== 0)) {
    const align = g.strokeAlign ?? "CENTER";
    const alignSuffix = align === "CENTER" ? "" : ` (${align})`;
    if (sws && strokes.length === 1 && typeof strokes[0] === "string") {
      const [wt, wr, wb, wl] = sws.map(roundNum);
      const nonZero = [
        wt > 0 ? ["top", wt] : null,
        wr > 0 ? ["right", wr] : null,
        wb > 0 ? ["bottom", wb] : null,
        wl > 0 ? ["left", wl] : null,
      ].filter(Boolean) as Array<[string, number]>;
      if (nonZero.length === 1) {
        item.border = `${nonZero[0][0]}:${nonZero[0][1]}px solid ${strokes[0]}${alignSuffix}`;
      } else {
        item.border = `[${wt},${wr},${wb},${wl}]px solid ${strokes[0]}${alignSuffix}`;
      }
    } else {
      const sw = roundNum(g.strokeWeight ?? 1);
      if (strokes.length === 1 && typeof strokes[0] === "string") {
        item.border = `${sw}px solid ${strokes[0]}${alignSuffix}`;
      } else {
        item.border = { width: sws ? sws.map(roundNum) : sw, align, color: strokes };
      }
    }
  }

  const visEffects = (g.effects || []).filter((e: any) => e.isVisible !== false);
  const shadows = visEffects.filter((e: any) => e.type !== "LAYER_BLUR" && e.type !== "BACKGROUND_BLUR");
  const blurs = visEffects.filter((e: any) => e.type === "LAYER_BLUR" || e.type === "BACKGROUND_BLUR");
  if (shadows.length > 0) {
    const formatted = shadows.map((e: any) => {
      const inset = e.type === "INNER_SHADOW" ? "inset " : "";
      const ox = roundNum(e.offsetX ?? 0);
      const oy = roundNum(e.offsetY ?? 0);
      const bl = roundNum(e.radius ?? 0);
      const sp = roundNum(e.spread ?? 0);
      const col = formatCssColor(e.color) ?? "rgba(0, 0, 0, 0.2)";
      return sp !== 0 ? `${inset}${ox}px ${oy}px ${bl}px ${sp}px ${col}` : `${inset}${ox}px ${oy}px ${bl}px ${col}`;
    });
    item.shadow = formatted.length === 1 ? formatted[0] : formatted;
  }
  if (blurs.length > 0) {
    const formatted = blurs.map((e: any) =>
      e.type === "BACKGROUND_BLUR" ? `backdrop-blur(${roundNum(e.radius ?? 0)}px)` : `blur(${roundNum(e.radius ?? 0)}px)`
    );
    item.blur = formatted.length === 1 ? formatted[0] : formatted;
  }

  const isFlexContainer = !!(g.autoLayout && g.autoLayout.flexMode && g.autoLayout.flexMode !== "NONE");
  if (isFlexContainer) {
    const al = g.autoLayout;
    const layout: Record<string, unknown> = { dir: al.flexMode === "HORIZONTAL" ? "row" : "column" };
    if (al.itemSpacing) layout.gap = roundNum(al.itemSpacing);
    const pt = al.paddingTop ?? 0;
    const pr = al.paddingRight ?? 0;
    const pb = al.paddingBottom ?? 0;
    const pl = al.paddingLeft ?? 0;
    if (pt || pr || pb || pl) {
      layout.padding =
        pt === pr && pr === pb && pb === pl ? roundNum(pt) : [roundNum(pt), roundNum(pr), roundNum(pb), roundNum(pl)];
    }
    if (al.mainAxisAlignItems && al.mainAxisAlignItems !== "FLEX_START") layout.justify = al.mainAxisAlignItems;
    if (al.crossAxisAlignItems && al.crossAxisAlignItems !== "FLEX_START") layout.align = al.crossAxisAlignItems;
    if (al.mainAxisSizingMode) layout.mainSize = al.mainAxisSizingMode;
    if (al.crossAxisSizingMode) layout.crossSize = al.crossAxisSizingMode;
    item.layout = layout;
  }

  if (n.text) {
    const t = n.text;
    const textOut: Record<string, unknown> = { characters: t.characters };
    if (t.fontSize !== null) textOut.fontSize = roundNum(t.fontSize);
    if (t.lineHeight !== null) textOut.lineHeight = roundNum(t.lineHeight);
    const fontName = t.fontPostScriptName || t.fontFamily;
    if (fontName) {
      textOut.font = fontName;
      const fw = inferFontWeight(fontName);
      if (fw !== undefined && fw !== 400) textOut.fontWeight = fw;
    }
    if (t.alignHorizontal && t.alignHorizontal !== "LEFT") textOut.align = t.alignHorizontal;
    if (t.alignVertical && t.alignVertical !== "TOP") textOut.valign = t.alignVertical;
    if (t.decoration) textOut.decoration = t.decoration;
    if (t.letterSpacing) textOut.letterSpacing = roundNum(t.letterSpacing);
    if (Array.isArray(t.runs) && t.runs.length > 1) {
      textOut.runs = t.runs.map((r: any) => {
        const ro: Record<string, unknown> = { text: r.text };
        if (r.fontSize !== null) ro.fontSize = roundNum(r.fontSize);
        if (r.lineHeight !== null) ro.lineHeight = roundNum(r.lineHeight);
        const rf = r.fontPostScriptName || r.fontFamily;
        if (rf) {
          ro.font = rf;
          const rfw = inferFontWeight(rf);
          if (rfw !== undefined && rfw !== 400) ro.fontWeight = rfw;
        }
        if (r.decoration) ro.decoration = r.decoration;
        if (r.letterSpacing) ro.letterSpacing = roundNum(r.letterSpacing);
        if (r.color) {
          const hex = formatCssColor(r.color);
          if (hex) ro.color = hex;
        }
        return ro;
      });
    }
    item.text = textOut;
  }

  if (depth < maxDepth) {
    const kids: Record<string, unknown>[] = [];
    for (const c of children[id] ?? []) {
      const child = formatNodeCompact(c.id, metaById, children, depth + 1, maxDepth, includeHidden, collapseIcons, isFlexContainer);
      if (child) kids.push(child);
    }
    if (kids.length > 0) {
      // 非 flex 自由定位容器的子节点按视觉阅读顺序（y 优先，同行再按 x）稳定排序，避免二进制乱序
      if (!isFlexContainer && kids.length > 1) {
        kids.sort((a, b) => {
          const ay = typeof a.y === "number" ? a.y : 0;
          const by = typeof b.y === "number" ? b.y : 0;
          if (ay !== by) return ay - by;
          const ax = typeof a.x === "number" ? a.x : 0;
          const bx = typeof b.x === "number" ? b.x : 0;
          return ax - bx;
        });
      }
      item.children = kids;
    }
  }
  return item;
}

/** 将 inspect_frame 树渲染为超紧凑缩进 DSL（较 JSON 再省 ~40–50% Token） */
function renderCompactDsl(node: Record<string, unknown>, indent = 0): string {
  const pad = "  ".repeat(indent);
  const parts: string[] = [`${node.type ?? "NODE"} ${node.id}`];
  if (node.name) parts.push(JSON.stringify(node.name));
  if (node.w !== undefined || node.h !== undefined) parts.push(`${node.w ?? "?"}x${node.h ?? "?"}`);
  if (node.x !== undefined || node.y !== undefined) parts.push(`@(${node.x ?? 0},${node.y ?? 0})`);
  if (node.visible === false) parts.push("hidden");
  if (node.isMask) parts.push("mask");
  if (node.opacity !== undefined) parts.push(`op:${node.opacity}`);
  if (node.rotation !== undefined) parts.push(`rot:${node.rotation}deg`);
  if (node.radius !== undefined) parts.push(`r:${Array.isArray(node.radius) ? node.radius.join("/") : node.radius}`);
  if (node.overflow === "hidden") parts.push("clip");
  if (node.bg !== undefined) parts.push(`bg:${typeof node.bg === "string" ? node.bg : JSON.stringify(node.bg)}`);
  if (node.color !== undefined) parts.push(`c:${typeof node.color === "string" ? node.color : JSON.stringify(node.color)}`);
  if (node.border !== undefined) parts.push(`bd:${typeof node.border === "string" ? node.border : JSON.stringify(node.border)}`);
  if (node.shadow !== undefined) parts.push(`sh:${typeof node.shadow === "string" ? node.shadow : JSON.stringify(node.shadow)}`);
  if (node.blur !== undefined) parts.push(`blur:${typeof node.blur === "string" ? node.blur : JSON.stringify(node.blur)}`);
  if (node.shapes !== undefined) parts.push(`shapes:${node.shapes}`);
  if (node.layout) {
    const l = node.layout as Record<string, unknown>;
    const lp = [String(l.dir)];
    if (l.gap !== undefined) lp.push(`gap:${l.gap}`);
    if (l.padding !== undefined) lp.push(`p:${Array.isArray(l.padding) ? l.padding.join("/") : l.padding}`);
    if (l.justify) lp.push(`jc:${l.justify}`);
    if (l.align) lp.push(`ai:${l.align}`);
    parts.push(`flex(${lp.join(",")})`);
  }
  if (node.text) {
    const t = node.text as Record<string, unknown>;
    const tp: string[] = [];
    if (t.fontSize !== undefined) tp.push(`fs:${t.fontSize}`);
    if (t.lineHeight !== undefined) tp.push(`lh:${t.lineHeight}`);
    if (t.fontWeight !== undefined) tp.push(`fw:${t.fontWeight}`);
    if (t.font) tp.push(`ff:${t.font}`);
    if (t.align) tp.push(`ta:${t.align}`);
    if (t.valign) tp.push(`va:${t.valign}`);
    if (t.decoration) tp.push(`dec:${t.decoration}`);
    if (t.letterSpacing) tp.push(`ls:${t.letterSpacing}`);
    parts.push(tp.join(" "));
    parts.push(`text=${JSON.stringify(t.characters)}`);
    if (Array.isArray(t.runs)) {
      parts.push(`runs=${JSON.stringify(t.runs)}`);
    }
  }
  const lines = [`${pad}${parts.filter(Boolean).join(" ")}`];
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      lines.push(renderCompactDsl(c as Record<string, unknown>, indent + 1));
    }
  }
  return lines.join("\n");
}

function jsonOut(data: unknown, indent = 2): string {
  return JSON.stringify(data, null, indent);
}

export function buildTools(): ToolDef[] {
  return [
    {
      name: "get_file_meta",
      description:
        "获取 MasterGo 设计文件的元信息（名称、团队、所属项目、fileKey、权限等）。" +
        "参数 file 可传文件 ID（如 115278536821990）或完整 URL（https://mastergo.com/file/{id}）。" +
        "认证：浏览器 Cookie（MG_COOKIE）即可。",
      params: {
        file: z
          .string()
          .describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const data = await client.getFileMeta(fileId);
        const pick: Record<string, unknown> = {
          id: data.data?.id,
          name: data.data?.name,
          teamId: data.data?.teamId,
          projectId: data.data?.projectId,
          fileKey: data.data?.fileKey,
          owner: data.data?.ownerName,
          cover: data.data?.cover || undefined,
          coverBgColor: data.data?.coverBgColor || undefined,
          createAt: data.data?.createAt,
          updateAt: data.data?.updateAt,
          docRole: data.data?.docRole,
          permissions: data.data?.permissions,
        };
        return jsonOut(pick);
      },
    },

    {
      name: "list_pages",
      description:
        "列出 MasterGo 设计文件中的页面列表（页面 ID + 页面名）。" +
        "通过浏览器 Cookie 访问 /data/{fileKey} 私有二进制，解析文件头部页面索引块获取。" +
        "参数 file 可传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const pages = await client.getFilePageList(fileKey);
        return jsonOut({ source: "web-data-index", fileId, fileKey, totalPages: pages.length, pages });
      },
    },

    {
      name: "list_frames",
      description:
        "轻量列出指定页面下的所有顶层画板/容器目录（仅返回 id、name、type、w、h、x、y，极低 Token）。" +
        "推荐在调用 inspect_frame 前用本工具快速浏览整页画板清单，精准挑出目标 layer_id。" +
        "参数 file 可传文件 ID 或完整 URL；page 省略时自动采用 URL 的 page_id 或单页文件的唯一页面。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
        page: z.string().optional().describe("目标页面 id（可省略，自动取 URL 的 page_id 或单页文件首页）"),
        search: z.string().optional().describe("按画板名称子串过滤（可选）"),
        include_hidden: z.boolean().optional().describe("是否包含隐藏画板，默认 false"),
      },
      run: async (client, args) => {
        const parsed = normalize(String(args.file));
        const meta = await client.getFileMeta(parsed.fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");

        let pageId = String(args.page || parsed.pageId || "");
        if (!pageId) {
          const pages = await client.getFilePageList(fileKey);
          if (pages.length === 1) pageId = pages[0].id;
          else {
            throw new MasterGoError(
              `文件包含 ${pages.length} 个页面，请传 page 参数（可选：${pages.slice(0, 5).map((p) => `${p.id}=${p.name}`).join("、")}）`
            );
          }
        }

        const tree = await client.getPageTree(fileKey, pageId);
        const includeHidden = args.include_hidden === true;
        const search = args.search ? String(args.search) : undefined;
        const topNodes = (tree.children[pageId] ?? [])
          .filter((n: any) => includeHidden || n.isVisible !== false)
          .filter((n: any) => !search || (n.name || "").includes(search))
          .map((n: any) => ({
            id: n.id,
            name: n.name ?? "",
            type: n.type ?? null,
            w: typeof n.geometry?.width === "number" ? roundNum(n.geometry.width) : null,
            h: typeof n.geometry?.height === "number" ? roundNum(n.geometry.height) : null,
            x: typeof n.geometry?.x === "number" ? roundNum(n.geometry.x) : 0,
            y: typeof n.geometry?.y === "number" ? roundNum(n.geometry.y) : 0,
            ...(n.isVisible === false ? { visible: false } : {}),
          }));

        return JSON.stringify({
          source: "web-data-frame-list",
          fileId: parsed.fileId,
          fileName: meta.data?.name ?? null,
          pageId,
          totalFrames: topNodes.length,
          frames: topNodes,
        });
      },
    },

    {
      name: "download_image",
      description:
        "下载 MasterGo 设计稿中的图片资产到本地路径（如前端项目 static/ 目录）。" +
        "支持直接传入 inspect_frame / get_page_tree 返回的 imageRef（如 129045716244180/.../xxx.png）、" +
        "imageUrl（https://image-resource.mastergo.com/...）或 get_file_meta 返回的 cover 路径。" +
        "安全限制：仅允许从 image-resource.mastergo.com 下载。",
      params: {
        image: z
          .string()
          .describe("图片 imageRef 路径或完整 https://image-resource.mastergo.com/... URL（必填）"),
        save_path: z
          .string()
          .describe("保存到的本地文件路径（如 C:/project/static/banner.png，必填，自动创建父目录）"),
      },
      run: async (client, args) => {
        const res = await client.downloadImageAsset(String(args.image), String(args.save_path));
        return jsonOut({
          source: "web-image-resource",
          ...res,
        });
      },
    },

    {
      name: "get_file_nodes",
      description:
        "列出 MasterGo 设计文件的全量节点索引（页面 + 全部名节点）。" +
        "通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制并解析得出（可能需下载数十 MB）。" +
        "绝大多数图层/节点记录位于文件头部 8MB 之后，因此这是读取节点/图层的第一步。" +
        "可选参数 search 按节点名子串过滤，limit 限制返回条数。" +
        "注意：本工具只返回节点的 id 与名称索引；需要类型/父子层级/几何请用 get_page_tree。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
        search: z
          .string()
          .optional()
          .describe("节点名子串过滤（可选），例如搜索某个页面/组件名"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .optional()
          .describe("最多返回的节点条数（可选，默认 200；0 表示不限制则返回全部，可能较大）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");

        const { pages, nodes } = await client.getFileNodes(fileKey);
        const search = args.search ? String(args.search) : undefined;
        const limit = typeof args.limit === "number" ? args.limit : 200;

        const filtered = search
          ? nodes.filter((n) => n.name.includes(search))
          : nodes;
        const matched = filtered.length;
        const output = limit > 0 ? filtered.slice(0, limit) : filtered;

        return jsonOut({
          source: "web-data-node-index",
          fileId,
          fileKey,
          totalPages: pages.length,
          totalNodes: nodes.length,
          search,
          matched,
          returned: output.length,
          pages,
          nodes: output,
        });
      },
    },

    {
      name: "get_page_tree",
      description:
        "获取指定页面的节点树：节点 id、名称、类型、父节点 id、显隐/蒙版标志、几何/布局属性、文本内容与父子层级结构。" +
        "通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制，自动适配 legacy 与 modern 两套容器编码" +
        "（legacy 828/828 = 100%，modern 容器与叶子均 ~100%），同文件节点图与定义表经 WeakMap 缓存，同文件多画板查询毫秒级返回。" +
        "几何属性 geometry 含 width/height/opacity/cornerRadius（支持 RECTANGLE 混合圆角与 FRAME/INSTANCE/COMPONENT/GROUP 容器圆角）、" +
        "带符号 x/y、rotation/transform、fills（SOLID/GRADIENT 含变体与手柄/IMAGE 含 imageRef）、strokes、effects" +
        "（DROP_SHADOW/INNER_SHADOW/LAYER_BLUR/BACKGROUND_BLUR 含显隐）、strokeWeight/strokeAlign、constraints、autoLayout" +
        "（含实例内部节点跨页母版回填）；TEXT 节点附带完整文案、字号/行高/字体/字间距/对齐与富文本多色 runs。" +
        "参数 file 传文件 ID 或完整 URL；page 可省略（自动采用 URL 中的 page_id / layer_id）；" +
        "node 可聚焦单个画板/节点，默认自动过滤隐藏图层（include_hidden=false）。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
        page: z
          .string()
          .optional()
          .describe(
            "目标页面的节点 id（形如 10371:87078）。**可省略**——省略时自动采用 file URL 中的 " +
              "page_id / layer_id；若 URL 也未带，请先用 list_pages 取页面 id"
          ),
        node: z
          .string()
          .optional()
          .describe("可选：只展开页面下指定的单个画板/节点 id（如 URL 中的 layer_id），大幅减少返回体积"),
        depth: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("向下展开的层数，默认完整展开到全部子节点"),
        include_hidden: z
          .boolean()
          .optional()
          .describe("是否包含隐藏图层（isVisible=false），默认 false（自动跳过隐藏图层及其子树）"),
      },
      run: async (client, args) => {
        const parsed = normalize(String(args.file));
        const { fileId } = parsed;
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const pageId = String(args.page || parsed.pageId || parsed.layerId || "");
        if (!pageId) {
          throw new MasterGoError("缺少 page 参数：请用 list_pages 拿到目标页面 id，或从 URL 的 page_id 传入");
        }
        const tree = await client.getPageTree(fileKey, pageId);

        // 按需裁剪为指定节点与浅层结构，并默认过滤隐藏图层
        const metaById = new Map<string, any>(tree.nodes.map((n: any) => [n.id, n]));
        const startId = args.node ? String(args.node) : pageId;
        if (!metaById.has(startId)) {
          throw new MasterGoError(`页面 ${pageId} 下未找到指定节点 ${startId}`);
        }
        const includeHidden = args.include_hidden === true;
        const outNodes: Array<Record<string, unknown>> = [];
        const maxDepth = typeof args.depth === "number" ? args.depth : Infinity;
        const walk = (id: string, d: number) => {
          if (d > maxDepth) return;
          const n = metaById.get(id);
          if (!n) return;
          if (!includeHidden && n.isVisible === false) return;
          const entry: Record<string, unknown> = {
            id,
            name: n.name ?? "",
            type: n.type ?? null,
            parent: n.parent ?? null,
            isVisible: n.isVisible ?? true,
            geometry: n.geometry ?? null,
          };
          if (n.isMask) entry.isMask = true;
          if (n.text) entry.text = n.text;
          outNodes.push(entry);
          for (const c of tree.children[id] ?? []) walk(c.id, d + 1);
        };
        walk(startId, 0);

        return jsonOut({
          source: "web-data-node-tree",
          fileId,
          fileKey,
          pageId,
          rootId: startId,
          totalNodes: tree.nodes.length,
          returnedNodes: outNodes.length,
          includeHidden,
          maxDepth: maxDepth === Infinity ? "full" : maxDepth,
          nodes: outNodes,
        });
      },
    },

    {
      name: "inspect_frame",
      description:
        "高精度、低 Token 还原单个 MasterGo 画板/组件子树（面向前端 Vue / CSS / uni-app 还原推荐首选）。" +
        "自动过滤隐藏图层，非 flex 容器子节点按视觉阅读顺序（y 优先、x 次之）稳定排序，将 RGBA 转为标准 #RRGGBB/rgba(...)，输出 TEXT 完整文案/字号/行高/字体/对齐/富文本多色 runs、" +
        "容器与混合 RECTANGLE 圆角、阴影（DROP_SHADOW/INNER_SHADOW）与模糊（LAYER_BLUR/BACKGROUND_BLUR）、" +
        "渐变（含 CSS angleDeg 与 handles）、图片 IMAGE（含 imageRef 资源路径）、边框与 flex 自动布局嵌套树。" +
        "支持直接粘贴带 ?page_id=...&layer_id=... 的 MasterGo URL；缺 page_id 时 O(深度) 自动反查所属页面。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（支持直接带 page_id 和 layer_id）"),
        node: z
          .string()
          .optional()
          .describe("目标画板/节点 id；省略时自动采用 URL 中的 layer_id（若无则返回整页）"),
        page: z
          .string()
          .optional()
          .describe("目标页面 id；省略时自动采用 URL 中的 page_id，或从文件页面列表中自动定位"),
        depth: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("最大展开层级（默认完整展开）"),
        include_hidden: z
          .boolean()
          .optional()
          .describe("是否保留隐藏图层，默认 false"),
        collapse_icons: z
          .boolean()
          .optional()
          .describe("是否将 ≤64×64 纯矢量小图标子树折叠为单个 ICON 节点，默认 true（大幅省 Token）"),
        format: z
          .enum(["json", "dsl"])
          .optional()
          .describe("输出格式：'json'（默认，紧凑单行 JSON）或 'dsl'（超紧凑缩进文本，较 JSON 再省 ~40% Token）"),
      },
      run: async (client, args) => {
        const parsed = normalize(String(args.file));
        const meta = await client.getFileMeta(parsed.fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");

        let pageId = String(args.page || parsed.pageId || "");
        const targetNodeId = String(args.node || parsed.targetLayerId || "");
        if (!pageId) {
          if (targetNodeId) {
            const located = await client.findPageIdForNode(fileKey, targetNodeId);
            if (located) pageId = located;
          }
          if (!pageId) {
            const pages = await client.getFilePageList(fileKey);
            if (targetNodeId && pages.some((p) => p.id === targetNodeId)) {
              pageId = targetNodeId;
            } else if (pages.length === 1) {
              pageId = pages[0].id;
            }
          }
          if (!pageId) {
            throw new MasterGoError("缺少 page 参数：请传 page 或带 page_id 的完整 URL（可用 list_pages 查询）");
          }
        }

        const tree = await client.getPageTree(fileKey, pageId);
        const metaById = new Map<string, any>(tree.nodes.map((n: any) => [n.id, n]));
        const startId = targetNodeId && metaById.has(targetNodeId) ? targetNodeId : pageId;
        const maxDepth = typeof args.depth === "number" ? args.depth : Infinity;
        const includeHidden = args.include_hidden === true;
        const collapseIcons = args.collapse_icons !== false;
        const compact = formatNodeCompact(startId, metaById, tree.children, 0, maxDepth, includeHidden, collapseIcons, false);
        if (!compact) {
          throw new MasterGoError(`节点 ${startId} 不存在或已被隐藏（可传 include_hidden=true 查看）`);
        }

        if (args.format === "dsl") {
          const header = `# ${meta.data?.name ?? parsed.fileId} | file=${parsed.fileId} page=${pageId} root=${startId}`;
          return `${header}\n${renderCompactDsl(compact, 0)}`;
        }

        return JSON.stringify({
          source: "web-data-inspect-frame",
          fileId: parsed.fileId,
          fileName: meta.data?.name ?? null,
          pageId,
          rootId: startId,
          includeHidden,
          tree: compact,
        });
      },
    },

    {
      name: "list_styles",
      description:
        "列出 MasterGo 文件内的 paint 样式（颜色样式）：id、名称、collection、ukey、paint 颜色、来源文件等。" +
        "通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制，扫描样式索引表，" +
        "按记录内 `05 <n>` 判类型（1=颜色 / 2=效果 / 3=文字 / 6=数值型，6 只在 list_variables 出现）。" +
        "返回该文件 `/data` 里出现的**全部**样式——本文件自建 + 团队库/复制带入——" +
        "由 `sourceFileId`（ukey 前缀）与 `isExternal`（sourceFileId ≠ fileId）标注来源；" +
        "⚠️ 从团队库**复制/另存**出的文件，二进制保留源库 ukey，故这些样式会被标为 isExternal=true，" +
        "而 MasterGo 客户端把它们算作本文件样式（订阅库清单需登录接口才能取到，无法离线判定）。" +
        "支持 MasterGo 的两套 ukey 编码：新编码只存 `+<selfId>`（无 fileId 前缀），旧编码存 `<fileId>+<selfId>`。" +
        "实测（2026-09）：移动端界面设计（新编码）38/38 条 id/name/ukey 与浏览器 getLocalPaintStyles() " +
        "真值一致、SOLID 颜色逐值相同；火车票（旧编码）4 条本文件样式 + 86 条库引用。" +
        "渐变样式（GRADIENT_LINEAR/RADIAL）在本工具里 `paints[].kind='GRADIENT'`、`color` 为 null" +
        "（渐变没有内联纯色）。**渐变的具体 stops/手柄请看 get_page_tree**：节点 fill 命中渐变时，" +
        "`geometry.fills` 会直接给出 `type`/`gradientStops`/`gradientHandlePositions`（2026-09 已解码）。" +
        "collectionId 默认 'M:1'、collectionName 默认 '集合'（真值 getCollections() 证实 M:1 即本文件的" +
        "默认变量集合，而非客户端凭空构造）。" +
        "参数 file 传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const styles = await client.getLocalStyles(fileKey, fileId);
        return jsonOut({
          source: "web-data-style-index",
          fileId,
          fileKey,
          totalStyles: styles.length,
          styles,
        });
      },
    },

    {
      name: "list_text_styles",
      description:
        "列出 MasterGo 文件内的文字样式（TEXT）：id、名称、ukey、来源文件、字体名、字号、行高、字间距、字体 hash。" +
        "返回该文件 `/data` 里出现的**全部**文字样式，用 `sourceFileId`/`isExternal` 标注来源（详见 list_styles 的说明）。" +
        "通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制，扫描样式索引表中 `05 03` 记录" +
        "（`05 <n>` 是类型判别式：1=颜色样式 / 2=效果样式 / 3=文字样式），" +
        "再解析记录内的文字子块（`03 字体名` / `04 紧凑浮点 fontSize` / `05 紧凑浮点 lineHeight` / " +
        "`0c PostScript 名` / `0f 字体 hash`；modern（antd5 等）另有 `08 紧凑浮点 letterSpacing`，仅非 0 时出现）。" +
        "实测（2026-09 移动端界面设计）：13/13 条 id/name/fontSize/lineHeight 与浏览器 " +
        "getLocalTextStyles() 真值完全一致。" +
        "⚠️ fontName 的 family 由 PostScript 名按最后一个 `-` 拆分，可能是**压缩形式**" +
        "（二进制存 OpenSans，真值 API 返回 'Open Sans'）；需要精确字体名时请用 fontPostScriptName。" +
        "参数 file 传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const styles = await client.getLocalTextStyles(fileKey, fileId);
        return jsonOut({
          source: "web-data-style-index",
          fileId,
          fileKey,
          totalStyles: styles.length,
          styles,
        });
      },
    },

    {
      name: "list_effect_styles",
      description:
        "列出 MasterGo 文件内的效果样式（EFFECT，阴影/模糊）：id、名称、ukey、来源文件、颜色与模糊半径。" +
        "返回该文件 `/data` 里出现的**全部**效果样式，用 `sourceFileId`/`isExternal` 标注来源（详见 list_styles 的说明）。" +
        "通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制，扫描样式索引表中 `05 02` 记录" +
        "（`05 <n>` 是类型判别式：1=颜色 / 2=效果 / 3=文字），再从「效果定义表」取具体数值。" +
        "效果定义表条目格式：`01 <effectId> 02 <refId> 03 61 <c> 00 04 00 05 <n> " +
        "08 <alpha><R><G><B> [09 <radius>] [0a <offsetX>] [0b <offsetY>] [0d <type>] [0e <2B>] [0f <spread>]`" +
        "（0 值用单字节 `00`，非 0 用 4 字节紧凑浮点）。" +
        "实测（2026-09 antd5）：34 样式 / 90 个效果项的 color/radius/offsetX/offsetY/type/spread " +
        "**全字段与浏览器 getLocalEffectStyles() 真值逐项一致（含顺序）**；移动端界面设计 6/6 条 id/name 一致。" +
        "⚠️ 同一款式的多个效果项在二进制里分散存放且字节序与 API 不一致，输出前已按 effectId 数字后缀降序排序。" +
        "⚠️ 字段缺省规律：legacy 旧编码下 `09`/`0b` 会整字段缺省且缺省≠0（此时输出 null）；" +
        "modern 编码实测无缺省反例。type 目前仅取样到 `0d`=1 即 DROP_SHADOW，" +
        "INNER_SHADOW / LAYER_BLUR / BACKGROUND_BLUR 的字节值未取样，遇到时 type 为 null。" +
        "参数 file 传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const styles = await client.getLocalEffectStyles(fileKey, fileId);
        return jsonOut({
          source: "web-data-style-index",
          fileId,
          fileKey,
          totalStyles: styles.length,
          styles,
        });
      },
    },

    {
      name: "list_variables",
      description:
        "列出 MasterGo 文件内变量（Design Tokens）：id、名称、type（PAINT/EFFECT/TEXT/CORNER_RADIUS/NUMBER）、" +
        "collection、ukey、来源文件、颜色 color、数值 floatData。" +
        "返回该文件 `/data` 里出现的**全部**变量，用 `sourceFileId`/`isExternal` 标注来源（详见 list_styles 的说明）。" +
        "⚠️ 实测认知（纠正旧文档）：MasterGo 的「变量」与「样式」是**同一批对象**——浏览器真值中 " +
        "getLocalPaintStyles/getLocalTextStyles/getLocalEffectStyles 的 id 集合与 variables.getVariables() " +
        "的 id 集合双向完全包含（本文件各 57 个），变量 type 分布恰为 {PAINT:38, EFFECT:6, TEXT:13}。" +
        "即样式 API 是「按 type 过滤的视图」，本工具是「统一视图」。" +
        "实测（2026-09 移动端界面设计）：57/57 条 id/name/type 与浏览器 variables.getVariables() 真值一致。" +
        "数值型变量（CORNER_RADIUS/NUMBER，索引里的 `05 06`）：`floatData` 逐元素对齐浏览器 " +
        "modes['M:2'][0].floatData —— NUMBER 为单值（如 Padding=16），CORNER_RADIUS 为四角值（如 256000×4）；" +
        "实测 antd5 副本 12 条与真值逐值一致。" +
        "collectionId 为 'M:1'、collectionName 为 '集合'（真值 getCollections() 证实 M:1 即本文件的默认变量集合，" +
        "模式 id 为 'M:2'，二者都是真实 id，而非客户端凭空构造）。" +
        "未输出：scopes（二进制内未定位到该字段，不猜）、codeSyntax、多模式值（仅首个模式 M:2）。" +
        "参数 file 传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const variables = await client.getLocalVariables(fileKey, fileId);
        return jsonOut({
          source: "web-data-variable-index",
          fileId,
          fileKey,
          totalVariables: variables.length,
          variables,
        });
      },
    },

    {
      name: "list_token_styles",
      description:
        "列出 MasterGo 文件内的**样式族**：SPACING（间距）、PADDING（边距）、CORNER_RADIUS（圆角）、" +
        "STROKE_WIDTH（描边宽度）、GRID（布局网格）—— 即浏览器 " +
        "getLocalSpacingStyles / getLocalPaddingStyles / getLocalCornerRadiusStyles / " +
        "getLocalStrokeWidthStyles / getLocalGridStyles 五个接口的统一离线实现。" +
        "返回 id、name、type（族名）、ukey、来源文件（sourceFileId/isExternal）、description、" +
        "values（数值数组）、layoutGrids（仅 GRID 族）。" +
        "通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制，扫描样式索引表，" +
        "族判别式取自 **MasterGo 客户端自身的枚举**（非猜测）：`05 <n>` 中 " +
        "1=PAINT、2=EFFECT、3=TEXT、4=GRID、5=STROKE、6=CUSTOM；" +
        "CUSTOM 再由子块 `01 <sub>` 细分：1=Spacing、2=Padding、3=Radius、4=CrossSpacing。" +
        "**值有三套布局**：" +
        "① 数值族（CUSTOM）`01 <sub> 02 <count> [<count> 个「紧凑浮点或 0」]`：" +
        "SPACING 单值（如 `[8]`）、CORNER_RADIUS 四角（如 `[8,8,8,8]`）；" +
        "② STROKE_WIDTH `02 <count> [<count> 个「紧凑浮点或 0」]`（**无 `01 <sub>` 前导**）：四边宽度（如 `[1,1,1,1]`）；" +
        "③ GRID 的 body 恒为空，值在**独立对象记录**里（`01 <gridId> 02 <styleId> 03 <c> [字段区] 00`），" +
        "字段按号升序且**默认值一律省略**：04=gridType、05=color（通道序 a,r,g,b）、07=sectionSize、08=alignment、" +
        "09=count、0a=gutterSize、0b=offset、0c=isVisible。" +
        "实测：antd5 副本 `204971164239455` SPACING **7/7**、CORNER_RADIUS **5/5**；" +
        "自建样本 `205234583944753` GRID **5/5**（含 GRID/COLUMNS 两类与默认值省略/非默认值两组）、" +
        "STROKE_WIDTH **2/2** —— 均与浏览器 getLocalXxxStyles() 真值逐字段一致。" +
        "⚠️ **SPACING 与 NUMBER 是同一批对象**：二进制里完全同构（都是 CUSTOM+Spacing），" +
        "变量 API（list_variables）叫 NUMBER、样式 API 叫 SPACING —— 客户端源码里两者映射到同一个 " +
        "CppStyle，不是两个不同的东西。按变量视角取用请用 list_variables。" +
        "⚠️ 已知局限：GRID 的 alignment 只有 `CENTER(3)` 与默认 `STRETCH` 取样过，" +
        "LEFT/RIGHT 未取样故返回 null（不猜）；GRID 的 gridType 只有 `COLUMNS(2)` 有直接样本，" +
        "GRID/ROWS 按枚举序推断；PADDING 无正样本，但其布局与 SPACING 同族。" +
        "参数 file 传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
        family: z
          .string()
          .optional()
          .describe(
            "可选：只返回某一族，取值 SPACING / PADDING / CORNER_RADIUS / STROKE_WIDTH / GRID（不传则全部）"
          ),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        let styles = await client.getTokenStyles(fileKey, fileId);
        const want = args.family ? String(args.family).trim().toUpperCase() : null;
        if (want) styles = styles.filter((s: any) => s.type === want);
        return jsonOut({
          source: "web-data-style-index",
          fileId,
          fileKey,
          totalStyles: styles.length,
          styles,
        });
      },
    },

    {
      name: "list_components",
      description:
        "列出 MasterGo 文件本地组件（COMPONENT，含组件集 COMPONENT_SET）：id、名称、ukey、isExternal、宽高。" +
        "⚠️ 实测认知：MasterGo 的「组件」没有独立编码表，本质是「带自引用 ukey 的容器节点」——" +
        "组件的 id 就是真实图层节点 id。本工具通过浏览器 Cookie 全量下载 /data/{fileKey} 私有二进制，" +
        "扫描节点记录，判定几何段内含 `1c 07` 容器块、且该块内含自引用 ukey（`+<selfId>`，" +
        "无需 fileId 前缀，格式无关，legacy/modern 通用）的节点即为组件；" +
        "ukey 前缀 `<fileId>+<selfId>` 用于判定是否本文件（isExternal=false 是本文件组件）。" +
        "实测（2026-09 火车票公开文件）：96/96 条 id/name/ukey/width/height 与浏览器 getComponentListVal() " +
        "真值一致（含组件集内子组件，parentId 记录组件集关系）。" +
        "参数 file 传文件 ID 或完整 URL。",
      params: {
        file: z.string().describe("MasterGo 文件 ID 或完整文件 URL（必填）"),
      },
      run: async (client, args) => {
        const { fileId } = normalize(String(args.file));
        const meta = await client.getFileMeta(fileId);
        const fileKey: string | undefined = meta.data?.fileKey;
        if (!fileKey) throw new MasterGoError("无法获取 fileKey，请检查文件 ID 与访问权限");
        const components = await client.getLocalComponents(fileKey, fileId);
        return jsonOut({
          source: "web-data-component-index",
          fileId,
          fileKey,
          totalComponents: components.length,
          components,
        });
      },
    },

    {
      name: "diff_files",
      description:
        "对比两份 MasterGo 设计稿（或同一设计稿的两个版本/两个页面）的节点树差异。" +
        "基于 get_page_tree 的节点输出（id/名称/类型/几何属性）做结构化 diff，" +
        "输出新增（added）/删除（removed）/修改（changed）三类变更，修改带字段级明细" +
        "（如 geometry.x、name、type）。" +
        "匹配策略 match_by：'id'（默认）按节点 id 匹配，适合同一文件不同版本（id 稳定）；" +
        "'path' 按从页面根到节点的名称路径匹配（重名兄弟按出现次序加 #n 消歧），" +
        "适合跨文件对比（不同文件 id 完全不同，但图层结构同名同构）——注意节点改名会表现为 removed+added。" +
        "ignore 可跳过比较字段：'name'、'type'、'geometry'，或 geometry 子字段（如 'geometry.x'、" +
        "'geometry.fills'）；数字字段按 1e-6 容差比较。" +
        "max_changes 限制返回的变更条数（默认 200，0 表示不限制）。" +
        "参数 file_a/page_a 与 file_b/page_b 分别传两份文件（ID 或完整 URL）与目标页面" +
        "（page_a/page_b 可省略，省略时自动采用各自 URL 中的 page_id/layer_id）。",
      params: {
        file_a: z.string().describe("文件 A 的 MasterGo 文件 ID 或完整文件 URL（必填）"),
        page_a: z
          .string()
          .optional()
          .describe("文件 A 的目标页面节点 id（可省略，省略时自动采用 file_a URL 中的 page_id/layer_id）"),
        file_b: z.string().describe("文件 B 的 MasterGo 文件 ID 或完整文件 URL（必填）"),
        page_b: z
          .string()
          .optional()
          .describe("文件 B 的目标页面节点 id（可省略，省略时自动采用 file_b URL 中的 page_id/layer_id）"),
        match_by: z
          .enum(["id", "path"])
          .optional()
          .describe("匹配策略：'id'（默认，同文件不同版本）或 'path'（跨文件按名称路径匹配）"),
        ignore: z
          .array(z.string())
          .optional()
          .describe("忽略比较的字段：'name'、'type'、'geometry'，或 geometry 子字段（如 'geometry.x'）"),
        max_changes: z
          .number()
          .int()
          .min(0)
          .max(5000)
          .optional()
          .describe("最多返回的变更条数（默认 200；0 表示不限制）"),
      },
      run: async (client, args) => {
        const a = normalize(String(args.file_a));
        const b = normalize(String(args.file_b));
        const pageIdA = String(args.page_a || a.layerId || "");
        const pageIdB = String(args.page_b || b.layerId || "");
        if (!pageIdA) {
          throw new MasterGoError("缺少 page_a：请用 list_pages 拿到目标页面 id，或从 file_a URL 的 page_id 传入");
        }
        if (!pageIdB) {
          throw new MasterGoError("缺少 page_b：请用 list_pages 拿到目标页面 id，或从 file_b URL 的 page_id 传入");
        }

        const [metaA, metaB] = await Promise.all([
          client.getFileMeta(a.fileId),
          client.getFileMeta(b.fileId),
        ]);
        const fileKeyA: string | undefined = metaA.data?.fileKey;
        const fileKeyB: string | undefined = metaB.data?.fileKey;
        if (!fileKeyA) throw new MasterGoError("无法获取 file_a 的 fileKey，请检查文件 ID 与访问权限");
        if (!fileKeyB) throw new MasterGoError("无法获取 file_b 的 fileKey，请检查文件 ID 与访问权限");

        const [treeA, treeB] = await Promise.all([
          client.getPageTree(fileKeyA, pageIdA),
          client.getPageTree(fileKeyB, pageIdB),
        ]);

        const matchBy = args.match_by === "path" ? "path" : "id";
        const result = diffTrees(treeA.nodes, treeB.nodes, {
          matchBy,
          ignore: Array.isArray(args.ignore) ? args.ignore.map(String) : undefined,
          maxChanges: typeof args.max_changes === "number" ? args.max_changes : 200,
        });

        return jsonOut({
          source: "web-data-tree-diff",
          fileA: {
            fileId: a.fileId,
            fileKey: fileKeyA,
            name: metaA.data?.name ?? null,
            pageId: pageIdA,
          },
          fileB: {
            fileId: b.fileId,
            fileKey: fileKeyB,
            name: metaB.data?.name ?? null,
            pageId: pageIdB,
          },
          ...result,
        });
      },
    },
  ];
}