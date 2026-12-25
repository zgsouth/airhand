package app.airhand.android.core

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest

/**
 * 自建更新（见 account-api/releases.js）：版本清单和安装包都在自己的 account-api 上。
 *
 * 只在「设置 → 关于 → 检查更新」里手动触发，没有后台自动检查。
 */
object Updates {
    /** 后台配的策略（管理台「更新策略」）：只在启动时检查，所以没有「间隔」 */
    data class Policy(val autoCheck: Boolean, val minVersion: String)

    /** 一次检查的结果：策略 + 是否强制 + 有没有新版 */
    data class CheckResult(val policy: Policy, val force: Boolean, val release: Release?)

    data class Release(
        val id: Long,
        val version: String,
        val build: Int,
        val buildId: String,
        val filename: String,
        val size: Long,
        val sha256: String,
        val notes: String,
        val mandatory: Boolean,
        val path: String,
    )

    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 60_000

    /** 查一次：策略、是否强制、有没有新版（服务端 `/release/check`，永远 200） */
    suspend fun check(base: String, current: String, buildId: String): CheckResult = withContext(Dispatchers.IO) {
        val b = base.trim().trimEnd('/')
        if (b.isEmpty()) throw IOException("还没配置账号服务地址")
        val q = URLEncoder.encode(current, "UTF-8")
        val qb = URLEncoder.encode(buildId.trim(), "UTF-8")
        val buildQuery = if (buildId.isBlank()) "" else "&build_id=$qb"
        val conn = (URL("$b/release/check?platform=android&channel=stable&current=$q$buildQuery").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            setRequestProperty("Accept", "application/json")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                val body = conn.errorStream?.bufferedReader()?.use { it.readText() }?.trim().orEmpty()
                throw IOException("更新服务器返回 $code${if (body.isEmpty()) "" else "：$body"}")
            }
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            val o = JSONObject(text)
            val p = o.optJSONObject("policy")
            val policy = Policy(
                autoCheck = p?.optBoolean("auto_check", true) ?: true,
                minVersion = p?.optString("min_version").orEmpty(),
            )
            val r = o.optJSONObject("release")
            CheckResult(
                policy = policy,
                force = o.optBoolean("force"),
                release = r?.let {
                    Release(
                        id = it.optLong("id"),
                        version = it.optString("version"),
                        build = it.optInt("build"),
                        buildId = it.optString("build_id"),
                        filename = it.optString("filename"),
                        size = it.optLong("size"),
                        sha256 = it.optString("sha256"),
                        notes = it.optString("notes"),
                        mandatory = it.optBoolean("mandatory"),
                        path = it.optString("path"),
                    )
                },
            )
        } finally {
            conn.disconnect()
        }
    }

    // ---- 本地记的：忽略过的版本 ----

    private fun prefs(context: Context) = context.getSharedPreferences("airhand.updates", Context.MODE_PRIVATE)

    /** 用户点过「忽略此版本」的版本号：同一个版本不再弹窗，设置里还能手动装 */
    fun releaseKey(release: Release): String =
        if (release.buildId.isBlank()) release.version else "${release.version}@${release.buildId}"

    fun ignoredVersion(context: Context): String? = prefs(context).getString("ignored", null)

    fun setIgnoredVersion(context: Context, version: String?) {
        prefs(context).edit().apply {
            if (version == null) remove("ignored") else putString("ignored", version)
        }.apply()
    }


    /**
     * 下载安装包到缓存目录，边下边算 sha256，下完校验。返回本地文件。
     * `onProgress(已下载, 总大小)` 在 IO 线程上调用，界面自己切主线程。
     */
    suspend fun download(
        context: Context,
        base: String,
        release: Release,
        onProgress: (Long, Long) -> Unit,
    ): File = withContext(Dispatchers.IO) {
        val b = base.trim().trimEnd('/')
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val target = File(dir, safeName(release.filename))
        val part = File(dir, "${safeName(release.filename)}.part")
        val conn = (URL(b + release.path).openConnection() as HttpURLConnection).apply {
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("下载失败：HTTP $code")
            val total = if (conn.contentLengthLong > 0) conn.contentLengthLong else release.size
            val digest = MessageDigest.getInstance("SHA-256")
            var received = 0L
            var lastEmit = 0L
            conn.inputStream.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        digest.update(buf, 0, n)
                        out.write(buf, 0, n)
                        received += n
                        if (received - lastEmit >= 256 * 1024) {
                            lastEmit = received
                            onProgress(received, total)
                        }
                    }
                }
            }
            onProgress(received, total)
            val hex = digest.digest().joinToString("") { "%02x".format(it) }
            if (release.sha256.isNotBlank() && !hex.equals(release.sha256, ignoreCase = true)) {
                part.delete()
                throw IOException("下载的文件校验不对（sha256 不匹配），请重试")
            }
            if (release.size > 0 && received != release.size) {
                part.delete()
                throw IOException("下载不完整（$received/${release.size} 字节），请重试")
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) throw IOException("保存安装包失败")
            target
        } finally {
            conn.disconnect()
        }
    }

    /**
     * 拉起系统安装器。Android 8 起必须允许「安装未知来源应用」，没允许就先把用户带到那个开关。
     * 返回 false 表示这次没装上（去设置里开权限了），界面提示用户再点一次。
     */
    fun install(context: Context, file: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            return false
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(intent)
        return true
    }

    /** 文件名只留安全字符，避免服务端给个带路径的名字写到别处 */
    private fun safeName(name: String): String {
        val cleaned = name.map { c ->
            if (c.isLetterOrDigit() || c in ".-_+") c else '_'
        }.joinToString("").trim('.')
        return cleaned.ifEmpty { "airhand-update.apk" }
    }
}
