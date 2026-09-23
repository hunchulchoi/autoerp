import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const path =
  "/Users/choi/.codex/sessions/2026/09/23/rollout-2026-09-23T22-15-32-01a0ce68-3b62-79b1-95f6-00c7e988b100.jsonl";

let n = 0;
const rl = createInterface({
  input: createReadStream(path, { encoding: "utf8" }),
  crlfDelay: Infinity,
});

for await (const line of rl) {
  n += 1;
  if (n !== 16) continue;
  const o = JSON.parse(line);
  const parts = o.payload.output;
  let text = "";
  for (const part of parts) {
    if (part.type === "input_text") text += part.text;
  }
  // Strip the Script completed header; keep raw command output
  const idx = text.indexOf("git: warning");
  const out = idx >= 0 ? text.slice(idx) : text;
  writeFileSync(
    "/Users/choi/projects/workspace/myside/wishket/autoerp/.tmp-git-show-9d4469d.txt",
    out,
    "utf8",
  );
  console.log("wrote", out.length, "chars");
  break;
}
