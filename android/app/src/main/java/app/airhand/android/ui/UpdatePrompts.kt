package app.airhand.android.ui

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import app.airhand.android.AirhandApp
import app.airhand.android.BuildConfig
import app.airhand.android.R
import app.airhand.android.core.Updates
import kotlinx.coroutines.launch
import java.io.File

/**
 * 启动时的更新提示（挂在主界面根上）：
 * * 低于后台设的最低版本 → 挡住，只能更新或退出；
 * * 自动检查发现新版 → 弹一次，可以「稍后」或「忽略此版本」，忽略后同版本不再弹（设置里还能手动装）。
 */
@Composable
fun UpdatePrompts() {
    val ctx = LocalContext.current
    val app = AirhandApp.instance
    val scope = rememberCoroutineScope()
    var result by remember { mutableStateOf<Updates.CheckResult?>(null) }
    var dismissed by remember { mutableStateOf(false) }
    var ignored by remember { mutableStateOf(Updates.ignoredVersion(ctx)) }
    var busy by remember { mutableStateOf(false) }
    var pct by remember { mutableIntStateOf(-1) }
    var file by remember { mutableStateOf<File?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val main = remember { Handler(Looper.getMainLooper()) }

    fun base(): String = app.accounts.value?.base?.ifBlank { BuildConfig.ACCOUNT_API }.orEmpty()

    LaunchedEffect(Unit) {
        val b = base()
        if (b.isBlank()) return@LaunchedEffect
        val r = runCatching {
            Updates.check(b, BuildConfig.VERSION_NAME, BuildConfig.BUILD_ID)
        }.getOrNull() ?: return@LaunchedEffect
        // 后台关了自动检查时只有「强制」才主动打扰
        if (r.force || (r.policy.autoCheck && r.release != null)) result = r
    }

    val r = result ?: return
    val release = r.release
    if (!r.force && (release == null || Updates.releaseKey(release) == ignored || dismissed)) return

    fun startUpdate() {
        if (release == null || busy) return
        busy = true
        error = null
        pct = 0
        scope.launch {
            val b = base()
            val got = runCatching {
                Updates.download(ctx, b, release) { received, total ->
                    val p = if (total > 0) ((received * 100) / total).toInt() else 0
                    main.post { pct = p }
                }
            }
            got.onSuccess { f ->
                file = f
                pct = -1
                Updates.install(ctx, f)
            }.onFailure { error = it.message ?: it.javaClass.simpleName }
            busy = false
        }
    }

    val dismissible = !r.force
    AlertDialog(
        onDismissRequest = { if (dismissible && !busy) dismissed = true },
        title = {
            Text(
                stringResource(if (r.force) R.string.update_force_title else R.string.update_available, release?.version ?: ""),
            )
        },
        text = {
            Column {
                if (release?.notes?.isNotBlank() == true) {
                    Text(release.notes, style = MaterialTheme.typography.bodyMedium)
                    Spacer(Modifier.height(10.dp))
                }
                val line = when {
                    error != null -> error!!
                    pct >= 0 && file == null -> ctx.getString(R.string.update_downloading, release?.version ?: "", pct)
                    file != null -> ctx.getString(R.string.update_downloaded)
                    r.force -> ctx.getString(R.string.update_force_body, r.policy.minVersion)
                    else -> ctx.getString(R.string.update_install_hint)
                }
                Text(line, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        confirmButton = {
            TextButton(enabled = !busy, onClick = { startUpdate() }) {
                Text(stringResource(if (file != null) R.string.update_install else R.string.update_download))
            }
        },
        dismissButton = {
            if (r.force) {
                TextButton(enabled = !busy, onClick = { (ctx as? Activity)?.finishAffinity() }) {
                    Text(stringResource(R.string.update_quit))
                }
            } else {
                Column {
                    TextButton(enabled = !busy, onClick = { dismissed = true }) {
                        Text(stringResource(R.string.update_later))
                    }
                    TextButton(
                        enabled = !busy,
                        onClick = {
                            release?.let {
                                val key = Updates.releaseKey(it)
                                Updates.setIgnoredVersion(ctx, key)
                                ignored = key
                            }
                            dismissed = true
                        },
                    ) {
                        Text(stringResource(R.string.update_ignore))
                    }
                }
            }
        },
    )
}
