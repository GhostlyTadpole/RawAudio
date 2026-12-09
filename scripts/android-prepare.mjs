import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const project = join(root, "src-tauri", "gen", "android");
const app = join(project, "app");
const packagePath = join(app, "src", "main");
const binaries = resolve(process.env.RAWAUDIO_ANDROID_FFMPEG_DIR || join(root, "artifacts", "android-ffmpeg"));
const tools = ["librawaudio_ffmpeg.so", "librawaudio_ffprobe.so"];
for (const tool of tools) {
  if (!existsSync(join(binaries, tool))) throw new Error("请先运行 scripts/build-android-ffmpeg.sh，或设置 RAWAUDIO_ANDROID_FFMPEG_DIR。");
}

if (!existsSync(join(project, "gradlew"))) {
  const result = spawnSync(process.execPath, [cli, "android", "init", "--ci", "--skip-targets-install"], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const manifest = join(packagePath, "AndroidManifest.xml");
const permissions = [
  "android.permission.INTERNET",
  "android.permission.RECORD_AUDIO",
  "android.permission.MODIFY_AUDIO_SETTINGS",
  "android.permission.CAMERA",
  "android.permission.REQUEST_INSTALL_PACKAGES",
];
let xml = readFileSync(manifest, "utf8");
for (const permission of permissions) {
  if (!xml.includes(`android:name="${permission}"`)) {
    xml = xml.replace("<application", `<uses-permission android:name="${permission}" />\n    <application`);
  }
}
for (const feature of ["android.hardware.camera", "android.hardware.microphone"]) {
  if (!xml.includes(`android:name="${feature}"`)) {
    xml = xml.replace("<application", `<uses-feature android:name="${feature}" android:required="false" />\n    <application`);
  }
}
if (!xml.includes("@xml/rawaudio_update_paths")) {
  const provider = [
    '<provider android:name="app.rawaudio.editor.RawUpdateFileProvider"',
    '    android:authorities="${applicationId}.updates" android:exported="false" android:grantUriPermissions="true">',
    '    <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/rawaudio_update_paths" />',
    '</provider>',
  ].join("\n        ");
  xml = xml.replace("</application>", `    ${provider}\n    </application>`);
}
writeFileSync(manifest, xml);

const gradle = join(app, "build.gradle.kts");
let config = readFileSync(gradle, "utf8");
if (!config.includes("useLegacyPackaging = true")) {
  config = config.replace(/\bandroid \{/, "android {\n    packaging { jniLibs { useLegacyPackaging = true } }");
}
config = config.replace(/compileSdk\s*=\s*\d+/, "compileSdk = 36")
  .replace(/targetSdk\s*=\s*\d+/, "targetSdk = 36");
writeFileSync(gradle, config);
writeFileSync(join(app, "rawaudio.pro"), [
  "-keep class app.rawaudio.editor.RawMediaPlugin { *; }",
  "-keep class app.rawaudio.editor.SaveFileArgs { *; }",
  "-keep class app.rawaudio.editor.InstallUpdateArgs { *; }",
  "",
].join("\n"));

const kotlin = join(packagePath, "java", "app", "rawaudio", "editor");
mkdirSync(kotlin, { recursive: true });
copyFileSync(join(root, "src-tauri", "android", "RawMediaPlugin.kt"), join(kotlin, "RawMediaPlugin.kt"));
const xmlResources = join(packagePath, "res", "xml");
mkdirSync(xmlResources, { recursive: true });
copyFileSync(join(root, "src-tauri", "android", "update-paths.xml"), join(xmlResources, "rawaudio_update_paths.xml"));
const nativeLibraries = join(packagePath, "jniLibs", "arm64-v8a");
mkdirSync(nativeLibraries, { recursive: true });
for (const tool of tools) copyFileSync(join(binaries, tool), join(nativeLibraries, tool));
const icons = join(project, "generated-icons");
const iconResult = spawnSync(process.execPath, [cli, "icon", "src-tauri/icons/manifest.json", "--output", icons],
  { cwd: root, stdio: "inherit" });
if (iconResult.error) throw iconResult.error;
if (iconResult.status !== 0) process.exit(iconResult.status ?? 1);
cpSync(join(icons, "android"), join(packagePath, "res"), { recursive: true });
console.log("Android 工程及 ARM64 媒体组件已准备。");

if (process.argv.includes("--build")) {
  const pageSize = "-C link-arg=-Wl,-z,max-page-size=16384";
  const env = { ...process.env, RUSTFLAGS: [process.env.RUSTFLAGS, pageSize].filter(Boolean).join(" ") };
  const profile = process.argv.includes("--release") ? [] : ["--debug"];
  const result = spawnSync(process.execPath, [cli, "android", "build", ...profile, "--target", "aarch64", "--apk"], { cwd: root, env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
