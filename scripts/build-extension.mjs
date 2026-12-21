// 把 content script 和 background 打成单文件，塞进 dist，manifest 由 public 复制。
import { build } from "esbuild";

await build({
  entryPoints: ["src/content/doubao.ts"],
  outfile: "dist/content.js",
  bundle: true,
  format: "iife",
  target: "chrome110",
});
await build({
  entryPoints: ["src/background.ts"],
  outfile: "dist/background.js",
  bundle: true,
  format: "iife",
  target: "chrome110",
});
await build({
  entryPoints: ["src/content/baidu.ts"],
  outfile: "dist/baidu.js",
  bundle: true,
  format: "iife",
  target: "chrome110",
});
console.log("content.js + baidu.js + background.js done");

// icon 二进制不进仓库快照，仓库里存 base64，构建时还原。
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
if (existsSync("public/icon.png.b64")) {
  writeFileSync("dist/icon.png", Buffer.from(readFileSync("public/icon.png.b64", "utf8"), "base64"));
}

rmSync("dist/icon.png.b64", { force: true });
