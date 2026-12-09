package app.airhand.android.data

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import java.io.File

/**
 * 账号设备的置顶列表（设备 uuid）：`filesDir/pinned.json`。
 *
 * **只存在本机**，不同步到账号服务——从另一台手机登录看到的是它自己的顺序。
 */
class PinnedStore(context: Context) {
    private val file = File(context.filesDir, "pinned.json")
    private val _flow = MutableStateFlow(load())
    val flow: StateFlow<List<String>> = _flow.asStateFlow()
    val value: List<String> get() = _flow.value

    private fun load(): List<String> {
        val text = JsonFile.read(file) ?: return emptyList()
        return runCatching {
            val a = JSONArray(text)
            (0 until a.length()).mapNotNull { a.optString(it).takeIf(String::isNotBlank) }
        }.getOrDefault(emptyList())
    }

    private fun save(list: List<String>) {
        _flow.value = list
        runCatching { JsonFile.write(file, JSONArray(list).toString()) }
    }

    /** 置顶 / 取消置顶，返回之后是不是置顶状态 */
    @Synchronized
    fun toggle(uuid: String): Boolean {
        val cur = _flow.value
        return if (uuid in cur) {
            save(cur - uuid)
            false
        } else {
            save(cur + uuid)
            true
        }
    }
}

/** 置顶的排在前面（两组内部都保持服务器给的顺序） */
internal fun pinFirst(devices: List<app.airhand.android.core.AccountDevice>, pinned: List<String>): List<app.airhand.android.core.AccountDevice> {
    if (pinned.isEmpty()) return devices
    val set = pinned.toSet()
    return devices.filter { it.uuid in set } + devices.filter { it.uuid !in set }
}
