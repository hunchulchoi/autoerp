import { readFileSync, writeFileSync } from "fs";
const p = new URL("./lib/pi-receive.ts", import.meta.url);
const b = readFileSync(p);
const first8 = Buffer.from(b.subarray(0, 8)).toString("hex");
let enc;
if (b[0] === 0xff && b[1] === 0xfe) enc = "utf16le";
else if (b[0] === 0xfe && b[1] === 0xff) enc = "utf16be";
else if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) enc = "utf8";
else {
  const sample = b.subarray(0, Math.min(200, b.length));
  let nulls = 0;
  for (const x of sample) if (x === 0) nulls++;
  enc = nulls > 50 ? (b[1] === 0 ? "utf16le" : "utf16be") : "utf8";
}
let text;
if (enc === "utf16be") {
  const swapped = Buffer.alloc(b.length - (b[0] === 0xfe ? 2 : 0));
  const start = b[0] === 0xfe && b[1] === 0xff ? 2 : 0;
  for (let i = start; i + 1 < b.length; i += 2) {
    swapped[(i - start)] = b[i + 1];
    swapped[(i - start) + 1] = b[i];
  }
  text = swapped.toString("utf16le");
} else if (enc === "utf16le") {
  text = b.toString("utf16le");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
} else {
  text = b.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
}
const lines = text.split(/\r?\n/);
const out = [
  `ENCODING: ${enc}`,
  `FIRST8_HEX: ${first8}`,
  `TS_TOOLING_REJECT: ${enc.startsWith("utf16") ? "yes" : "no"}`,
  "---SOURCE---",
  ...lines.map((line, i) => `${i + 1}|${line}`),
].join("\n");
writeFileSync(new URL("./.decode-pi-out.txt", import.meta.url), out);
console.log(out);
