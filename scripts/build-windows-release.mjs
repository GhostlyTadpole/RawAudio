import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { RAWAUDIO_FFMPEG_DIR, TAURI_SIGNING_PRIVATE_KEY } = process.env;
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("请在 Windows x64 上构建安装包。");
if (!RAWAUDIO_FFMPEG_DIR) throw new Error("请将 RAWAUDIO_FFMPEG_DIR 指向带有许可证和源代码说明的 FFmpeg 目录。");
if (!TAURI_SIGNING_PRIVATE_KEY) throw new Error("请配置 TAURI_SIGNING_PRIVATE_KEY。");

const resources = Object.fromEntries(["ffmpeg.exe", "ffprobe.exe", "LICENSE.txt", "SOURCE.txt"].map(name => {
  const path = resolve(RAWAUDIO_FFMPEG_DIR, name);
  if (!statSync(path).isFile()) throw new Error(`缺少 FFmpeg 文件 ${name}`);
  return [path, `ffmpeg/${name}`];
}));
const config = { bundle: { createUpdaterArtifacts: true, resources } };
const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const build = spawnSync(process.execPath, [cli, "build", "--bundles", "nsis", "--config", JSON.stringify(config)], {
  cwd: root, stdio: "inherit",
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

const directory = join(root, "artifacts", `release-v${version}`);
mkdirSync(directory, { recursive: true });
const source = join(root, "src-tauri", "target", "release", "bundle", "nsis", `RawAudio_${version}_x64-setup.exe`);
const destination = join(directory, `RawAudio-${version}-windows-x64-setup.exe`);
copyFileSync(source, destination);
copyFileSync(source + ".sig", destination + ".sig");
console.log(directory);
