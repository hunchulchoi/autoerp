import fs from "node:fs";
import path from "node:path";

const p = path.join(process.cwd(), "lib/pi-receive.ts");
const raw = fs.readFileSync(p);
let enc = "utf-8";
if (raw[0] === 0xff && raw[1] === 0xfe) enc = "utf-16-le";
else if (raw[0] === 0xfe && raw[1] === 0xff) enc = "utf-16-be";
else if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) enc = "utf-8-sig";
const text = raw.toString(enc);
const lines = [
  `ENCODING: ${enc}`,
  `FIRST8_HEX: ${raw.subarray(0, 8).toString("hex")}`,
  `TS_TOOLING_REJECT: ${enc.startsWith("utf-16") ? "yes" : "no"}`,
  "---SOURCE---",
  ...text.split(/\r?\n/).map((l, i) => `${i + 1}|${l}`),
];
fs.writeFileSync(path.join(process.cwd(), ".decode-pi-out.txt"), lines.join("\n"));
