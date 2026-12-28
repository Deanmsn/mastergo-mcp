/**
 * MasterGo 私有二进制底层编解码原语（字符串、紧凑浮点、ID 校验）。
 */

/** 匹配节点 id：严格形如 10371:87078 或 10371:89225/1:20691（短页面 ID 如 M 仅经 pageIdSet 白名单放行） */
export const ID_RE = /^\d+:\d+(?:\/\d+:\d+)*$/;

/**
 * 更宽松的 id 校验，用于 **paint / effect 定义表**：MasterGo 的 paint 图元 id 可省略数字前缀，
 * 甚至整个 id 只有冒号本身（如 `:005`、`:`）。
 */
export const PAINT_ID_RE = /^\d*:[0-9A-Za-z]*$/;

/** ukey 形如 `<fileId>+<selfId>` 或 `+<selfId>`（新编码省略 fileId）。 */
export const UKEY_RE = /^([0-9]*)\+([0-9]+:[0-9A-Za-z]+)$/;

/**
 * 零分配字节级严格节点 ID 校验，语义完全等价于 `ID_RE`（`/^\d+:\d+(?:\/\d+:\d+)*$/`）。
 * 在 50–106MB 全量扫描中用于前置过滤 `0x01` 候选位置，避免对数百万噪声字节做 UTF-8 解码与正则分配。
 */
export function isStrictNodeIdBytes(buf: Buffer, start: number, end: number): boolean {
  const len = end - start;
  if (len < 3 || len > 64) return false;
  let state = 0; // 0: 段首数字前, 1: 冒号前数字中, 2: 冒号后数字前, 3: 冒号后数字中
  for (let p = start; p < end; p++) {
    const b = buf[p];
    if (b >= 0x30 && b <= 0x39) {
      if (state === 0) state = 1;
      else if (state === 2) state = 3;
    } else if (b === 0x3a) { // ':'
      if (state !== 1) return false;
      state = 2;
    } else if (b === 0x2f) { // '/'
      if (state !== 3) return false;
      state = 0;
    } else {
      return false;
    }
  }
  return state === 3;
}

/** 零分配字节级 paint/effect 图元 ID 校验，语义等价于 `PAINT_ID_RE`（`/^\d*:[0-9A-Za-z]*$/`）。 */
export function isPaintIdBytes(buf: Buffer, start: number, end: number): boolean {
  if (end <= start || end - start > 64) return false;
  let seenColon = false;
  for (let p = start; p < end; p++) {
    const b = buf[p];
    if (b === 0x3a) {
      if (seenColon) return false;
      seenColon = true;
    } else if (!seenColon) {
      if (b < 0x30 || b > 0x39) return false;
    } else {
      const ok =
        (b >= 0x30 && b <= 0x39) ||
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a);
      if (!ok) return false;
    }
  }
  return seenColon;
}

/** 从 p 起读取一个以 \0 结尾的 UTF-8 字符串 */
export function readCstr(buf: Buffer, p: number): { s: string; next: number } | null {
  if (p < 0 || p >= buf.length) return null;
  let e = p;
  while (e < buf.length && buf[e] !== 0) e++;
  if (e >= buf.length) return null;
  return { s: buf.subarray(p, e).toString("utf8"), next: e + 1 };
}

/** 读取 LEB128 无符号变长整数（protobuf varint，上限 32 位正整数） */
export function readVarint(buf: Buffer, pos: number, end = buf.length): { val: number; next: number } | null {
  let val = 0;
  let shift = 0;
  let p = pos;
  while (p < end && shift < 35) {
    const b = buf[p++];
    val += (b & 0x7f) * Math.pow(2, shift);
    if ((b & 0x80) === 0) return { val, next: p };
    shift += 7;
  }
  return null;
}

/** 同 readCstr，但串超过 max 字节视为不匹配（用于短码字段，避免在二进制里长扫）。 */
export function readCstrShort(buf: Buffer, p: number, max: number): { s: string; next: number } | null {
  if (p < 0 || p >= buf.length) return null;
  const lim = Math.min(buf.length, p + max);
  for (let e = p; e < lim; e++) {
    if (buf[e] !== 0) continue;
    return { s: buf.subarray(p, e).toString("utf8"), next: e + 1 };
  }
  return null;
}

/**
 * 解码 MasterGo 紧凑浮点：4 字节 = 1 字节 tag（有偏指数）+ 3 字节小端尾数。
 *   value = (2^24 + intLE) * 2^(tag - 151)
 */
export function decFloat(buf: Buffer, p: number): number {
  const tag = buf[p];
  const intLE = buf[p + 3] * 65536 + buf[p + 2] * 256 + buf[p + 1];
  return (0x1000000 + intLE) * Math.pow(2, tag - 151);
}

/**
 * 解码 MasterGo 紧凑浮点的**带符号**变体：用于 18 块内的坐标 x/y 与变换矩阵。
 * 符号位 = 最低尾数字节（p+1）的 bit0：1→负，0→正。
 */
export function decFloatSigned(buf: Buffer, p: number): number {
  const tag = buf[p];
  let intLE = buf[p + 3] * 65536 + buf[p + 2] * 256 + buf[p + 1];
  const neg = (intLE & 1) === 1;
  if (neg) intLE &= ~1;
  const v = (0x1000000 + intLE) * Math.pow(2, tag - 151);
  return neg ? -v : v;
}

/** tag 合理范围护栏：太大/太小都视为非紧凑浮点字段 */
export function plausibleTag(tag: number): boolean {
  return tag >= 0x60 && tag <= 0xa0;
}

/** 读取 4 字节紧凑浮点（同 decFloat，供样式表语义可读性保留别名） */
export function readCompactFloat(buf: Buffer, p: number): number {
  return decFloat(buf, p);
}

/** 读「紧凑浮点或单字节 0」：MasterGo 用单字节 `00` 表示值为 0，非 0 才写 4 字节紧凑浮点。 */
export function readFloatOrZero(buf: Buffer, p: number): { value: number; next: number } {
  if (buf[p] === 0x00) return { value: 0, next: p + 1 };
  return { value: decFloat(buf, p), next: p + 4 };
}

/**
 * 在几何段窗口内，定位 `<key> <紧凑浮点>` 字段（值落在 [lo, hi] 内才采信）。
 */
export function findFloatField(
  buf: Buffer,
  from: number,
  end: number,
  key: number,
  lo: number,
  hi: number,
): number | null {
  const stop = Math.min(end, from + 256);
  for (let i = from; i + 5 <= stop; i++) {
    if (buf[i] !== key || !plausibleTag(buf[i + 1])) continue;
    const v = decFloat(buf, i + 1);
    if (v >= lo && v <= hi) return v;
  }
  return null;
}

/** 从 PostScript 名拆出 family / style（按最后一个 `-`）。 */
export function splitFontName(ps: string): { family: string; style: string } {
  const i = ps.lastIndexOf("-");
  if (i <= 0) return { family: ps, style: "Regular" };
  return { family: ps.slice(0, i), style: ps.slice(i + 1) };
}

/** 效果类型名映射（`05 <n>` 单字节；缺省/0=INNER_SHADOW、1=DROP_SHADOW、2=LAYER_BLUR、3=BACKGROUND_BLUR）。 */
export function readEffectTypeName(t: number): string {
  if (t === 0) return "INNER_SHADOW";
  if (t === 1) return "DROP_SHADOW";
  if (t === 2) return "LAYER_BLUR";
  if (t === 3) return "BACKGROUND_BLUR";
  return `UNKNOWN(${t})`;
}
