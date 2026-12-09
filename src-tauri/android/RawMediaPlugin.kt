package app.rawaudio.editor

import android.app.Activity
import android.content.Intent
import android.provider.DocumentsContract
import androidx.activity.result.ActivityResult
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

@TauriPlugin
class RawMediaPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun runtimePaths(invoke: Invoke) {
        invoke.resolve(JSObject().put("nativeLibraryDir", activity.applicationInfo.nativeLibraryDir))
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
