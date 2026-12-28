/**
 * MasterGo 私有二进制 DSL（/data/{fileKey}）节点树与样式/组件解析入口。
 *
 * 内部按职责拆分为 `src/binary/{types,codec,tables,geometry,tree,styles}.ts`，
 * 本文件保留为统一向后兼容导出层（对外 API 与类型签名保持不变）。
 */

export type {
  EffectItem,
  EffectStyle,
  GradientColorStop,
  GradientHandlePosition,
  GradientType,
  LayoutGrid,
  LocalComponent,
  NodeAutoLayout,
  NodeColor,
  NodeEffectItem,
  NodeFormat,
  NodeGeometry,
  NodePaint,
  NodeText,
  NodeTextRun,
  NodeTransform,
  PageTree,
  PaintStyle,
  StyleIndexRecord,
  StyleKind,
  TextStyle,
  TokenStyleEntry,
  TreeNode,
  VariableEntry,
} from "./binary/types.js";

export { findPageIdForNode, listLocalComponents, parsePageTree } from "./binary/tree.js";
export {
  listLocalEffectStyles,
  listLocalPaintStyles,
  listLocalTextStyles,
  listLocalVariables,
  listTokenStyles,
} from "./binary/styles.js";
