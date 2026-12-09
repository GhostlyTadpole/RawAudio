package app.rawaudio.editor

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.Settings
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.IOException

@InvokeArg
class SaveFileArgs {
    lateinit var source: String
    lateinit var filename: String
    lateinit var mime: String
}

@InvokeArg
class InstallUpdateArgs {
    lateinit var source: String
}

class RawUpdateFileProvider : FileProvider()

@TauriPlugin
class RawMediaPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun runtimePaths(invoke: Invoke) {
        invoke.resolve(JSObject().put("nativeLibraryDir", activity.applicationInfo.nativeLibraryDir))
    }

    @Command
    @Suppress("DEPRECATION")
    fun installUpdate(invoke: Invoke) {
        val args = invoke.parseArgs(InstallUpdateArgs::class.java)
        Thread {
            try {
                val source = File(args.source).canonicalFile
                val updates = File(activity.cacheDir, "updates").canonicalFile
                if (source.parentFile != updates || !source.isFile || source.extension != "apk") {
                    throw IOException("无效的安装包路径")
                }
                val manager = activity.packageManager
                val flags = PackageManager.GET_SIGNING_CERTIFICATES
                val candidate = manager.getPackageArchiveInfo(source.absolutePath, flags)
                    ?: throw IOException("无法识别 Android 安装包")
                val installed = manager.getPackageInfo(activity.packageName, flags)
                val candidateSigners = candidate.signingInfo?.apkContentsSigners?.toSet()
                val installedSigners = installed.signingInfo?.apkContentsSigners?.toSet()
                if (candidate.packageName != activity.packageName
                    || candidate.longVersionCode <= installed.longVersionCode
                    || candidateSigners.isNullOrEmpty() || candidateSigners != installedSigners) {
                    throw IOException("安装包的应用标识、版本或签名与当前应用不匹配")
                }
                activity.runOnUiThread {
                    try {
                        if (!manager.canRequestPackageInstalls()) {
                            val permission = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
                                .setData(Uri.fromParts("package", activity.packageName, null))
                            activity.startActivity(permission)
                            invoke.resolve(JSObject().put("status", "permissionRequired"))
                        } else {
                            val uri = FileProvider.getUriForFile(activity, activity.packageName + ".updates", source)
                            val installer = Intent(Intent.ACTION_VIEW)
                                .setDataAndType(uri, "application/vnd.android.package-archive")
                                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            activity.startActivity(installer)
                            invoke.resolve(JSObject().put("status", "started"))
                        }
                    } catch (error: Exception) {
                        invoke.reject("无法打开系统安装器", error)
                    }
                }
            } catch (error: Exception) {
                invoke.reject(error.message ?: "安装包校验失败", error)
            }
        }.start()
    }

    @Command
    fun saveFile(invoke: Invoke) {
        val args = invoke.parseArgs(SaveFileArgs::class.java)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = args.mime
            putExtra(Intent.EXTRA_TITLE, args.filename)
        }
        activity.runOnUiThread {
            try {
                startActivityForResult(invoke, intent, "destinationSelected")
            } catch (error: Exception) {
                invoke.reject("无法打开系统保存面板", error)
            }
        }
    }

    @ActivityCallback
    fun destinationSelected(invoke: Invoke, result: ActivityResult) {
        val destination = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || destination == null) {
            invoke.resolve(JSObject().put("saved", false))
            return
        }
        val args = invoke.parseArgs(SaveFileArgs::class.java)
        Thread {
            val resolver = activity.contentResolver
            try {
                val source = File(args.source).canonicalFile
                val exports = File(activity.cacheDir, "exports").canonicalFile
                if (source.parentFile != exports || !source.isFile) {
                    throw IOException("无效的导出文件")
                }
                val output = resolver.openOutputStream(destination, "w")
                    ?: throw IOException("目标文件无法写入")
                output.use { sink -> source.inputStream().use { it.copyTo(sink) } }
                invoke.resolve(JSObject().put("saved", true))
            } catch (error: Exception) {
                runCatching { DocumentsContract.deleteDocument(resolver, destination) }
                invoke.reject("写入导出文件失败", error)
            }
        }.start()
    }
}
