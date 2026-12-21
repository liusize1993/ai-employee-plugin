// 一键发版：bump 版本 -> build -> 签名 CRX -> 推 GitHub，Actions 自动部署 Pages 更新源。
// 用法：node scripts/release.mjs patch|minor|0.2.0
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = new URL("..", import.meta.url).pathname;
const arg = process.argv[2] || "patch";
const manifestPath = join(root, "public/manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
let [a,b,c] = manifest.version.split(".").map(Number);
const version = /^\d+\.\d+\.\d+$/.test(arg) ? arg : arg === "minor" ? `${a}.${b+1}.0` : `${a}.${b}.${c+1}`;
manifest.version = version;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
const pkgPath = join(root, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8")); pkg.version = version;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: "inherit" });
run("npm", ["run", "build"]);
run("node", ["scripts/package-crx.mjs"]);
console.log(`已打包 ${version}。推送走 GitHub 连接器快照，见 README 发布一节。`);
