import { createHash } from "node:crypto";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const configuration = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
if (version !== configuration.version || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error("前端和 Tauri 的正式版本号必须一致。");
}

const directory = join(root, "artifacts", `release-v${version}`);
const windows = `RawAudio-${version}-windows-x64-setup.exe`;
const android = `RawAudio-${version}-android-arm64.apk`;
const signatureName = windows + ".sig";
const notes = readFileSync(join(directory, "notes.txt"), "utf8").trim();
const signature = readFileSync(join(directory, signatureName), "utf8").trim();
const androidSignature = readFileSync(join(directory, android + ".sig"), "utf8").trim();
if (!notes || !signature || !androidSignature) throw new Error("缺少发布说明或平台更新签名。");

async function sha256(name) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(join(directory, name))) digest.update(chunk);
  return digest.digest("hex");
}

const androidDigest = await sha256(android);
const url = `https://github.com/GhostlyTadpole/RawAudio/releases/download/v${version}/`;
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": { signature, url: url + windows },
    "android-aarch64": { signature: androidSignature, sha256: androidDigest, url: url + android },
  },
};
writeFileSync(join(directory, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
const files = [
  [windows, await sha256(windows)], [signatureName, await sha256(signatureName)],
  [android, androidDigest], ["latest.json", await sha256("latest.json")],
];
writeFileSync(join(directory, "SHA256SUMS.txt"), files.map(([name, digest]) => `${digest}  ${name}\n`).join(""));
