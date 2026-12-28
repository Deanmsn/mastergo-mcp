/**
 * MasterGo 私有二进制解析公共类型定义。
 */

export interface NodeTransform {
  /** 平移 tx（即 x 坐标） */
  tx: number;
  /** 平移 ty（即 y 坐标） */
  ty: number;
  /** 2×2 线性部分 m00 */
  m00: number;
  /** m01 */
  m01: number;
  /** m10 */
  m10: number;
  /** m11 */
  m11: number;
}

/** RGBA 颜色（0..1） */
export interface NodeColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** 渐变类型 */
export type GradientType =
  | "GRADIENT_LINEAR"
  | "GRADIENT_RADIAL"
  | "GRADIENT_ANGULAR"
  | "GRADIENT_DIAMOND";

/** 渐变单个色标：位置 + 颜色 */
export interface GradientColorStop {
  position: number;
  color: NodeColor;
}

/** 渐变手柄坐标（节点局部 0..1 归一化坐标） */
export interface GradientHandlePosition {
  x: number;
  y: number;
}

/**
 * 单条填充 / 描边。
 */
export interface NodePaint {
  /** 节点记录内实际引用的 paint 引用 id（refId） */
  refId: string;
  kind: "SOLID" | "IMAGE" | "GRADIENT" | "UNKNOWN";
  /** 解析出的 RGBA；非 SOLID 可能为 null */
  color: NodeColor | null;
  /** 渐变类型（仅 kind==="GRADIENT" 时存在） */
  type?: GradientType;
  /** 渐变多色 stops（仅渐变；`{position, color}`，position∈[0,1]） */
  gradientStops?: GradientColorStop[];
  /** 渐变控制手柄（仅渐变；LINEAR 通常只显式存一个，第二个由轴默认推导） */
  gradientHandlePositions?: GradientHandlePosition[];
  /** 图片资源标识（仅 kind==="IMAGE" 且在二进制中解出时存在） */
  imageRef?: string;
  /** 图片直链 URL（`https://image-resource.mastergo.com/${imageRef}`） */
  imageUrl?: string;
  /** 图片缩放模式（`0b 01 <n>`：0=FILL、1=FIT、4=TILE） */
  scaleMode?: "FILL" | "FIT" | "TILE";
  /** 该填料/描边是否可见（缺省 true；06 00 时为 false） */
  isVisible?: boolean;
}

/**
 * 自动布局（Auto Layout）属性。
 */
export interface NodeAutoLayout {
  /** 布局方向（08）：NONE / HORIZONTAL / VERTICAL */
  flexMode: "NONE" | "HORIZONTAL" | "VERTICAL";
  /** 主轴间距（09；`09 00` 表示 0） */
  itemSpacing: number | null;
  /** 上内边距（0a 子 01） */
  paddingTop: number | null;
  /** 右内边距（0a 子 02） */
  paddingRight: number | null;
  /** 下内边距（0a 子 03） */
  paddingBottom: number | null;
  /** 左内边距（0a 子 04） */
  paddingLeft: number | null;
  /** 主轴对齐（0d）：FLEX_START / FLEX_END / CENTER / SPACING_BETWEEN */
  mainAxisAlignItems: string | null;
  /** 交叉轴对齐（0e），枚举同主轴 */
  crossAxisAlignItems: string | null;
  /** 主轴尺寸模式（21）：AUTO / FIXED（0=FIXED、1=AUTO）；无 21 时为 null */
  mainAxisSizingMode: "AUTO" | "FIXED" | null;
  /** 交叉轴尺寸模式（22），枚举同主轴；22 缺省时按 AUTO 处理 */
  crossAxisSizingMode: "AUTO" | "FIXED" | null;
}

/** 节点级效果项（阴影/模糊），含显隐标记 */
export interface NodeEffectItem {
  color: NodeColor;
  radius: number | null;
  offsetX: number | null;
  offsetY: number | null;
  type: string | null;
  spread: number | null;
  isVisible: boolean;
}

/** 富文本单段样式与内容 */
export interface NodeTextRun {
  text: string;
  styleId: string | null;
  fontFamily: string | null;
  fontPostScriptName: string | null;
  fontSize: number | null;
  lineHeight: number | null;
  letterSpacing: number | null;
  /** 文本装饰线（`05 03 01 <n>`：1=UNDERLINE、4=STRIKETHROUGH） */
  decoration?: "UNDERLINE" | "STRIKETHROUGH" | null;
  /** 该段文本的独立填料颜色（仅富文本多色场景存在） */
  color?: NodeColor | null;
}

/** TEXT 节点排版属性与完整文本内容 */
export interface NodeText {
  characters: string;
  alignHorizontal: "LEFT" | "CENTER" | "RIGHT";
  /** 垂直对齐（`1c 08` 内 `02 <n>`：0=TOP、1=CENTER、2=BOTTOM） */
  alignVertical?: "TOP" | "CENTER" | "BOTTOM";
  fontFamily: string | null;
  fontPostScriptName: string | null;
  fontSize: number | null;
  lineHeight: number | null;
  letterSpacing: number | null;
  /** 文本装饰线（UNDERLINE / STRIKETHROUGH；NONE 省略或 null） */
  decoration?: "UNDERLINE" | "STRIKETHROUGH" | null;
  /** 仅当存在多段不同样式的富文本时输出 */
  runs?: NodeTextRun[];
}

export interface NodeGeometry {
  /** 节点包围盒宽度（无符号紧凑浮点解码，可靠） */
  width: number | null;
  /** 节点包围盒高度（可靠） */
  height: number | null;
  /** 透明度 0..1（可靠；只有 !=1 时才存在） */
  opacity: number | null;
  /** 圆角（支持 RECTANGLE 与 FRAME/INSTANCE/COMPONENT/GROUP 容器；4 角一致为数值，否则 4 元数组） */
  cornerRadius: number | number[] | null;
  /** x 坐标（带符号，可靠） */
  x: number;
  /** y 坐标（带符号，可靠） */
  y: number;
  /** 坐标符号是否已解析（当前恒为 true，符号位已破解） */
  positionSignResolved: boolean;
  /** rotation（度，由 18 块变换矩阵 atan2 推导；无旋转为 0） */
  rotation: number;
  /** 完整仿射变换（含平移与 2×2 线性部分；无旋转时线性部分为单位阵） */
  transform: NodeTransform;
  /** 填充列表（颜色经 paint 表解析，见 NodePaint） */
  fills: NodePaint[];
  /** 描边列表 */
  strokes: NodePaint[];
  /** 节点级效果列表（阴影/模糊，经 17 <refId> 关联效果定义表） */
  effects: NodeEffectItem[];
  /** 描边宽度（紧凑浮点；未解码时为 null） */
  strokeWeight: number | null;
  /** 四边独立描边宽度 `[top, right, bottom, left]`（来自记录尾 `2d` 字段；四边相等时省略） */
  strokeWeights?: [number, number, number, number] | null;
  /** 描边对齐（字段 13：01=CENTER、02=INSIDE、03=OUTSIDE；缺省 CENTER） */
  strokeAlign: "CENTER" | "INSIDE" | "OUTSIDE" | null;
  /** 容器是否超出裁剪（overflow: hidden）；仅在有确定判据的容器上输出 */
  clipsContent?: boolean;
  /** 布局约束（字段 0b=vertical、0c=horizontal：01=END、03=CENTER、04=SCALE；缺省 START） */
  constraints: { horizontal: string; vertical: string } | null;
  /** 自动布局属性（FRAME/INSTANCE/GROUP 等；无布局块时为 null，实例内部节点尝试回填本文件母版） */
  autoLayout: NodeAutoLayout | null;
}

export interface TreeNode {
  id: string;
  name: string;
  parent: string | null;
  /** 03 字段原始类型码（见文件头说明，不保证为类型判别） */
  typeRaw: string | null;
  /** 记录尾 1b 锚点（通常是页面 id） */
  anchor: string | null;
  /** 解码后的节点类型（见文件头说明）；未知为 null */
  type: string | null;
  /** 节点是否可见（默认 true；几何段首部出现 07 00 时为 false） */
  isVisible: boolean;
  /** 是否为蒙版节点（几何段首部出现 09 01 时为 true） */
  isMask?: boolean;
  /** 几何/布局属性（含可靠字段与坐标幅度） */
  geometry: NodeGeometry;
  /** TEXT 节点的完整文本与内联排版属性（非 TEXT 节点省略） */
  text?: NodeText | null;
}

export interface PageTree {
  pageId: string;
  root: TreeNode;
  nodes: TreeNode[];
  /** id -> 直接子节点，按字节出现顺序 */
  children: Record<string, TreeNode[]>;
}

/** 节点编码格式：两套容器编码需按文件判定，混用会导致大量错判。 */
export type NodeFormat = "legacy" | "modern";

/** 单个 paint 的颜色/图片信息（表项） */
export interface PaintEntry {
  color: NodeColor | null;
  kind: "SOLID" | "IMAGE" | "GRADIENT" | "UNKNOWN";
  imageRef?: string;
  scaleMode?: "FILL" | "FIT" | "TILE";
  isVisible?: boolean;
}

export interface InlineTextStyleInfo {
  fontFamily: string | null;
  fontPostScriptName: string | null;
  fontSize: number | null;
  lineHeight: number | null;
  letterSpacing: number | null;
  decoration?: "UNDERLINE" | "STRIKETHROUGH" | null;
}

/** 单个 `01 <id>\0` 原始节点记录元数据 */
export interface RawRec {
  id: string;
  parent: string | null;
  name: string;
  typeRaw: string | null;
  pos: number;
  geomPos: number;
  anchor: string | null;
  /** 是否为画板参考线（GUIDE）而非视觉图层 */
  isGuide?: boolean;
}

export interface PaintStyle {
  id: string;
  name: string;
  type: "PAINT";
  collectionId: string;
  collectionName: string;
  ukey: string;
  sourceFileId: string;
  isExternal: boolean;
  paints: NodePaint[];
}

export type StyleKind =
  | "PAINT"
  | "EFFECT"
  | "TEXT"
  | "GRID"
  | "STROKE_WIDTH"
  | "CORNER_RADIUS"
  | "SPACING"
  | "PADDING"
  | "NUMBER";

export interface StyleIndexRecord {
  id: string;
  name: string;
  kind: StyleKind;
  ukey: string;
  sourceFileId: string;
  isExternal: boolean;
  description: string;
  bodyPos: number;
  end: number;
  keyPos: number;
  anchored: boolean;
}

export interface TextStyle {
  id: string;
  name: string;
  type: "TEXT";
  ukey: string;
  sourceFileId: string;
  isExternal: boolean;
  collectionId: string;
  collectionName: string;
  description: string;
  fontName: { family: string; style: string } | null;
  fontPostScriptName: string | null;
  fontSize: number | null;
  lineHeight: { value: number; unit: "PIXELS" } | null;
  letterSpacing: { value: number; unit: "PERCENT" | "PIXELS" } | null;
  fontHash: string | null;
}

export interface EffectItem {
  color: NodeColor | null;
  radius: number | null;
  offsetX: number | null;
  offsetY: number | null;
  type: string | null;
  spread: number | null;
}

export interface EffectStyle {
  id: string;
  name: string;
  type: "EFFECT";
  ukey: string;
  sourceFileId: string;
  isExternal: boolean;
  collectionId: string;
  collectionName: string;
  description: string;
  effects: EffectItem[];
}

export interface VariableEntry {
  id: string;
  name: string;
  type: StyleKind;
  collectionId: string;
  collectionName: string;
  ukey: string;
  sourceFileId: string;
  isExternal: boolean;
  description: string;
  color: NodeColor | null;
  floatData: number[] | null;
}

export interface LayoutGrid {
  id: string;
  styleId: string;
  gridType: "GRID" | "COLUMNS" | "ROWS" | null;
  color: { r: number; g: number; b: number; a: number } | null;
  sectionSize: number | null;
  count?: number;
  gutterSize?: number;
  offset?: number;
  alignment?: string | null;
  isVisible: boolean;
}

export interface TokenStyleEntry {
  id: string;
  name: string;
  type: "SPACING" | "PADDING" | "CORNER_RADIUS" | "STROKE_WIDTH" | "GRID";
  ukey: string;
  sourceFileId: string;
  isExternal: boolean;
  description: string;
  values: number[] | null;
  layoutGrids?: LayoutGrid[];
}

export interface LocalComponent {
  id: string;
  name: string;
  ukey: string;
  isExternal: boolean;
  parentId: string | null;
  pageId: string | null;
  width: number | null;
  height: number | null;
}
