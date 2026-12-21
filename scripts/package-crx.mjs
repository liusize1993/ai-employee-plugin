// 把 dist 打成签名 CRX3 并生成 updates.xml。私钥只在本机 ~/.config，不进仓库。
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, "dist/manifest.json"), "utf8"));
const version = manifest.version;
const keyPath = process.env.EXTENSION_KEY_PATH || join(homedir(), ".config/ai-employee-plugin/extension.pem");
let privateKeyPem = process.env.EXTENSION_PRIVATE_KEY_PEM;
if (!privateKeyPem) {
  if (!existsSync(keyPath)) {
    if (!process.argv.includes("--generate-key")) throw new Error(`缺签名私钥 ${keyPath}，首次加 --generate-key`);
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });
    console.log(`已生成签名私钥 ${keyPath}，丢了就不能再更新同一扩展`);
  } else privateKeyPem = readFileSync(keyPath, "utf8");
}
const privateKey = createPrivateKey(privateKeyPem);
const publicKeyDer = createPublicKey(privateKey).export({ type: "spki", format: "der" });
const crxId = createHash("sha256").update(publicKeyDer).digest().subarray(0, 16);
const extensionId = [...crxId].map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join("");

const zipPath = join(root, "release", `ai-employee-plugin-${version}.zip`);
mkdirSync(join(root, "release"), { recursive: true });
rmSync(zipPath, { force: true });
execFileSync("zip", ["-qr", zipPath, "."], { cwd: join(root, "dist") });
const zip = readFileSync(zipPath);

const varint = (n) => { const out=[]; while(n>127){out.push((n&127)|128); n>>=7;} out.push(n); return Buffer.from(out); };
const field = (num, buf) => Buffer.concat([varint((num<<3)|2), varint(buf.length), buf]);
const signedData = field(1, crxId);
const len = Buffer.alloc(4); len.writeUInt32LE(signedData.length);
const toSign = Buffer.concat([Buffer.from("CRX3 SignedData\0"), len, signedData, zip]);
const signature = sign("sha256", toSign, privateKey);
if (!verify("sha256", toSign, createPublicKey(privateKey), signature)) throw new Error("CRX 签名自检失败");
const proof = Buffer.concat([field(1, publicKeyDer), field(2, signature)]);
const header = Buffer.concat([field(2, proof), field(10000, signedData)]);
const prefix = Buffer.alloc(12); prefix.write("Cr24",0,"ascii"); prefix.writeUInt32LE(3,4); prefix.writeUInt32LE(header.length,8);
const crx = Buffer.concat([prefix, header, zip]);
const crxName = `ai-employee-plugin-${version}.crx`;
writeFileSync(join(root,"release",crxName), crx);
writeFileSync(join(root,"release",crxName+".b64"), crx.toString("base64")+"\n");
const codebase = `https://liusize1993.github.io/ai-employee-plugin/${crxName}`;
const xml = `<?xml version='1.0' encoding='UTF-8'?>\n<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n  <app appid='${extensionId}'>\n    <updatecheck codebase='${codebase}' version='${version}' />\n  </app>\n</gupdate>\n`;
writeFileSync(join(root,"release/updates.xml"), xml);
writeFileSync(join(root,"release/extension-id.txt"), extensionId+"\n");
console.log(JSON.stringify({version, extensionId, crx: crxName, bytes: crx.length, updateUrl: manifest.update_url}, null, 2));
