---
name: mastergo-ui-restore
description: Use when the user shares a MasterGo link (`mastergo.com/file/...` or `mastergo.com/goto/...`) or asks to inspect, extract styles/assets from, diff, or implement UI pages/components (Vue, uni-app, React, H5, mini-program) via the `mastergo` MCP server. Enforces low-token DSL inspection, direct asset downloading, and pixel-accurate CSS/layout mapping.
---

# MasterGo UI Restore Workflow

Use this workflow whenever reading MasterGo design files or turning them into frontend code with the `mastergo` MCP tools.

## 1. Tool Selection (Token-First SOP)

**Hard rule — NEVER call `get_page_tree` or `get_file_nodes` on a whole frame or page** (they emit 80–150KB verbose JSON and trigger context compaction). Follow this order:

1. **Direct link with `layer_id`** (`/file/{id}?page_id=...&layer_id=...` or `/goto/{code}?file={id}&page_id=...&layer_id=...`):
   - Call `inspect_frame` directly with `file: "<full URL>"`, `format: "dsl"`, `collapse_icons: true`.
   - If `page_id` is omitted, `inspect_frame` locates the owning page automatically.
2. **File/page link without `layer_id` or multi-state screens**:
   - If multi-page and `page_id` is unknown, call `list_pages` first.
   - Call `list_frames` (optionally with `search`) to list top-level artboards (`id/name/w/h/x/y`).
   - When multiple frames share the same name (drafts vs clean state variants), inspect sizes/positions first and read only the clean final state frames with `inspect_frame(format="dsl")` — do not re-fetch the same frames with `collapse_icons: false` or `get_page_tree`.
3. **Large or deep frames**:
   - Call `inspect_frame` with `depth: 3` first to map sections, then inspect subtrees one by one with `node: "<subId>"`.
   - Non-flex children in `inspect_frame` are already sorted top-to-bottom in visual reading order `(y, x)`, and `@(x,y)` is always relative to the direct parent container — no need to dump raw JSON or write sorting scripts.
4. **Specialized lookups (only when needed)**:
   - Exact layout sizing (`mainSize`/`crossSize`) or raw `transform`/`constraints` for **one specific leaf/small container**: call `inspect_frame(node="<id>", format="json")` (only use `get_page_tree(node="<id>", depth=1)` if raw matrix/constraints are truly required).
   - Design tokens / theme variables: `list_styles`, `list_text_styles`, `list_effect_styles`, `list_token_styles`, `list_variables`.
   - Design version comparison: `diff_files` (`match_by: "id"` for same file, `"path"` across files).
   - Conditional/hidden UI states (popups, selected tabs, empty states): re-query that container with `include_hidden: true`.

## 2. Assets & Icons

- **Images (`image(https://image-resource.mastergo.com/..., cover|contain|repeat)`)**:
  - Inspect the target codebase first to locate its static/assets directory and naming convention.
  - Call `download_image(image, save_path)` to save every needed image locally; do not hotlink MasterGo CDN URLs in production code unless explicitly requested.
- **Collapsed icons (`ICON <id> "<name>" <w>x<h> [c:<color>] shapes:<n>`)**:
  - Represents a pure-vector icon (`<=64x64`). Match an existing icon in the project's icon library/SVG set first; if absent, create a clean SVG placeholder sized to `w x h` with color `c` and tell the user which icons need real SVG assets.
  - Do not disable `collapse_icons` expecting exportable SVG `<path>` strings (the binary reader does not export SVG path geometry).

## 3. DSL → CSS / Vue / uni-app Mapping

Read existing styles in the target project before choosing units (`px` / `rpx` / `rem` / Tailwind) or component primitives.

| DSL Token | CSS / Platform Mapping |
| --- | --- |
| `flex(row\|column, gap:G, p:T/R/B/L, jc:..., ai:...)` | `display: flex; flex-direction; gap; padding`; `SPACING_BETWEEN` → `space-between`, `FLEX_START`/`FLEX_END`/`CENTER` → `flex-start`/`flex-end`/`center` |
| `@(x,y)` (relative to direct parent; omitted in flex parents; non-flex siblings are pre-sorted by `y, x`) | `position: absolute; left: x; top: y` inside a `position: relative` parent |
| `clip` / `mask` | `overflow: hidden` (combine with `border-radius` for rounded masks) |
| `r:N` or `r:TL/TR/BR/BL` | `border-radius` |
| `bd:side:Wpx solid C` / `bd:[T,R,B,L]px solid C` | Single-side `border-top/right/bottom/left` or `border-width: T R B L`; `(INSIDE)` → `box-sizing: border-box` |
| `sh:[inset ]Xpx Ypx Bpx [Spx ]C` | `box-shadow` |
| `blur:blur(Rpx)` / `backdrop-blur(Rpx)` | `filter: blur(Rpx)` / `backdrop-filter: blur(Rpx)` |
| `bg:image(url, cover\|contain\|repeat)` | Web: `object-fit: cover\|contain` or `background-repeat: repeat`; uni-app: `<image mode="aspectFill\|aspectFit">` |
| `fs/lh/fw/ff/ta/va/dec/ls` | `font-size`, `line-height`, `font-weight`, `font-family`, `text-align`, vertical flex align (`va:CENTER`), `text-decoration` (`UNDERLINE` → `underline`, `STRIKETHROUGH` → `line-through`), `letter-spacing` |
| `runs=[...]` | Inline `<span>` (Web/Vue) or `<text>` (uni-app) segments applying each run's `color`, `fontSize`, `fontWeight`, `decoration` |

**Unit scaling for uni-app / mini-program**:
- On a `375px` design artboard (`w: 375`), convert design values `× 2` to `rpx` (keep `1px` hairlines as `1px` if the project convention does).
- On a `750px` design artboard, map `1:1` to `rpx`.

## 4. Fidelity Guardrails & Troubleshooting

- **Zero fabrication**: Use exact colors, radii, gaps, shadows, and verbatim `text="..."` from `inspect_frame`. Never invent copy or guess styles.
- **Known binary limits**: `IMAGE.scaleMode=CROP` and `textAlignVertical=BOTTOM` are omitted when unmapped; modern containers may report `type: null` while still carrying accurate geometry, layout, and children.
- **Auth errors (`403 AccessDenied` / `NotAllowAnonymousAccess`)**: Public files need no Cookie. For private or view-only files, ask the user to refresh `MG_COOKIE` (copy full `Cookie` request header from browser DevTools on `mastergo.com`) and retry.
