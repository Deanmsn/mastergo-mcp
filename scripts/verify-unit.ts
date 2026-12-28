/**
 * 纯内存单元测试：验证 URL 短链解析、零分配字节 ID 校验、多字节 varint 头部索引与字重推导。
 *
 * 运行：
 *   npm run test:unit        （即 npx tsx scripts/verify-unit.ts）
 */

import { extractIdsFromUrl } from "../src/mastergo.ts";
import { isPaintIdBytes, isStrictNodeIdBytes } from "../src/binary/codec.ts";
import { parsePageBlocks } from "../src/page-index.ts";
import { inferFontWeight } from "../src/tools.ts";

let failed = 0;
function check(cond: boolean, msg: string): void {
  if (cond) console.log(`ok   ${msg}`);
  else {
    failed++;
    console.error(`FAIL ${msg}`);
  }
}

// ---- 1. extractIdsFromUrl（标准 /file/ID 与协作短链 /goto/xxx?file=ID）----
{
  const a = extractIdsFromUrl("https://mastergo.com/file/115278536821990?page_id=1984:13313&layer_id=3914:24830");
  check(
    a.fileId === "115278536821990" && a.pageId === "1984:13313" && a.targetLayerId === "3914:24830",
    "URL: 标准 /file/{id} + page_id + layer_id 解析正确"
  );

  const b = extractIdsFromUrl("https://mastergo.com/goto/YLDqHAoO?page_id=M&layer_id=58:4033&file=176218080812836");
  check(
    b.fileId === "176218080812836" && b.pageId === "M" && b.targetLayerId === "58:4033",
    "URL: 协作短链 /goto/xxx?file={id}&page_id=M 解析正确"
  );

  let threw = false;
  try {
    extractIdsFromUrl("https://mastergo.com/goto/YLDqHAoO?page_id=M");
  } catch {
    threw = true;
  }
  check(threw, "URL: 缺少 fileId 时抛出错误");
}

// ---- 2. 零分配字节校验 isStrictNodeIdBytes / isPaintIdBytes ----
{
  const okIds = ["0:1", "10371:87078", "10371:89225/1:20691", "1:2/3:4/5:6"];
  const badIds = ["M", "a0", "false", ":123", "123:", "1:2/", "1:2:3", "12:ab", ""];
  for (const s of okIds) {
    const b = Buffer.from(s, "utf8");
    check(isStrictNodeIdBytes(b, 0, b.length), `isStrictNodeIdBytes 接受 ${JSON.stringify(s)}`);
  }
  for (const s of badIds) {
    const b = Buffer.from(s, "utf8");
    check(!isStrictNodeIdBytes(b, 0, b.length), `isStrictNodeIdBytes 拒绝 ${JSON.stringify(s)}`);
  }

  for (const s of [":005", ":", "12:ab3", "0:99"]) {
    const b = Buffer.from(s, "utf8");
    check(isPaintIdBytes(b, 0, b.length), `isPaintIdBytes 接受 ${JSON.stringify(s)}`);
  }
  for (const s of ["abc", "1:2:3", ""]) {
    const b = Buffer.from(s, "utf8");
    check(!isPaintIdBytes(b, 0, b.length), `isPaintIdBytes 拒绝 ${JSON.stringify(s)}`);
  }
}

// ---- 3. parsePageBlocks modern 头部（单字节版本 + 多字节 varint + 02 01 + 短页面 ID）----
{
  // 单字节 varint + 02 00
  const buf1 = Buffer.concat([
    Buffer.from([0x09, 0x16, 0x01, 0x04, 0x02, 0x00, 0x03, 0x01]),
    Buffer.from("\x010:123\x00\x02首页\x00", "utf8"),
  ]);
  const p1 = parsePageBlocks(buf1);
  check(p1.length === 1 && p1[0].id === "0:123" && p1[0].name === "首页", "parsePageBlocks: 单字节 varint + 02 00");

  // 3 字节 varint (e2 c1 02) + 02 01 + 短页面 ID "M"
  const buf2 = Buffer.concat([
    Buffer.from([0x09, 0xe2, 0xc1, 0x02, 0x01, 0x04, 0x02, 0x01, 0x03, 0x02]),
    Buffer.from("\x0132:0112\x00\x02页面 2\x00\x03a1\x00\x01M\x00\x02页面 1\x00", "utf8"),
  ]);
  const p2 = parsePageBlocks(buf2);
  check(
    p2.length === 2 && p2[0].id === "32:0112" && p2[1].id === "M" && p2[1].name === "页面 1",
    "parsePageBlocks: 3 字节 varint + 02 01 + 短页面 ID M"
  );
}

// ---- 4. inferFontWeight ----
{
  check(inferFontWeight("PingFangSC-Regular") === 400, "fontWeight: Regular -> 400");
  check(inferFontWeight("SourceHanSansCN-Medium") === 500, "fontWeight: Medium -> 500");
  check(inferFontWeight("PingFangSC-Semibold") === 600, "fontWeight: Semibold -> 600");
  check(inferFontWeight("Alimama-Bold") === 700, "fontWeight: Bold -> 700");
  check(inferFontWeight("PingFang SC 中黑体") === 500, "fontWeight: 中黑体 -> 500");
  check(inferFontWeight("UnknownFont") === undefined, "fontWeight: 无字重后缀 -> undefined");
}

console.log(failed === 0 ? "\nPASS: verify-unit 全部通过" : `\nFAIL: ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
