package app.airhand.android.data

import android.content.Context
import android.util.Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** 账号登录态（account-api 签发的 token 不会过期，退出登录才删） */
data class AccountSession(
    /** 账号服务地址，形如 http://192.168.110.176:8080，不带结尾斜杠 */
    val base: String,
    val token: String,
    val user: String,
    /** 本机在账号服务里的 id（只是主键，不是密钥） */
    val uuid: String,
)

/**
 * 账号登录态与本机 uuid：`filesDir/account.json`。
 *
 * 和桌面端一样，token 不放在 SharedPreferences 之外的地方；本机 uuid 即使没登录也要持久化——
 * 不存的话每次启动都是新的，服务器上同一台机器会被登记成好几条。
 */
class AccountStore(context: Context) {
    private val file = File(context.filesDir, "account.json")
    private val _flow = MutableStateFlow(load())
    val flow: StateFlow<AccountSession?> = _flow.asStateFlow()
    val value: AccountSession? get() = _flow.value

    private fun load(): AccountSession? {
        val text = JsonFile.read(file) ?: return null
        return runCatching {
            val o = JSONObject(text)
            val base = o.optString("base", "")
            val token = o.optString("token", "")
            val user = o.optString("user", "")
            val uuid = o.optString("uuid", "")
            if (uuid.isBlank()) return null
            // 没有 token 也算"没登录"，但 uuid 要留着
            if (token.isBlank() || base.isBlank() || user.isBlank()) {
                AccountSession("", "", "", uuid)
            } else {
                AccountSession(base, token, user, uuid)
            }
        }.getOrNull()
    }

    /** 本机的 uuid：没有就生成一个存下来（不依赖登录） */
    @Synchronized
    fun uuid(): String {
        val cur = _flow.value
        if (cur != null && cur.uuid.isNotBlank()) return cur.uuid
        val uuid = UUID.randomUUID().toString()
        persist(cur?.copy(uuid = uuid) ?: AccountSession("", "", "", uuid))
        return uuid
    }

    /** 登录成功：记下登录态 */
    @Synchronized
    fun save(base: String, token: String, user: String) {
        persist(AccountSession(base, token, user, uuid()))
    }

    /** 退出登录：只清 token，uuid 留着（同一台机器重新登录还是同一条记录） */
    @Synchronized
    fun clear() {
        val uuid = _flow.value?.uuid ?: uuid()
        persist(AccountSession("", "", "", uuid))
    }

    private fun persist(s: AccountSession) {
        _flow.value = s
        runCatching {
            JsonFile.write(
                file,
                JSONObject()
                    .put("base", s.base)
                    .put("token", s.token)
                    .put("user", s.user)
                    .put("uuid", s.uuid)
                    .toString(),
            )
        }.onFailure { Log.w("airhand", "can't write account.json: $it") }
    }
}
