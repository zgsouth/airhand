package app.airhand.android.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** 账号服务里的一台设备（account-api 的 /device/list，不含配对码） */
data class AccountDevice(
    val uuid: String,
    val name: String,
    /** 6 位控制码 */
    val code: String,
    /** 最后一次登记（Unix 毫秒） */
    val lastSeen: Long,
    /** 管理台里起的备注名，空表示没起：有备注时列表主标题用它，设备名降到副标题 */
    val remark: String = "",
)

/** 账号服务的错误：`kind` 决定界面怎么提示 */
class AccountException(val kind: Kind, message: String) : Exception(message) {
    enum class Kind { NETWORK, NO_SERVER, UNAUTHORIZED, SERVER }
}

/**
 * account-api 的客户端（见 docs/account.zh-CN.md）。
 *
 * 只用 `HttpURLConnection`，不引第三方 HTTP 库：这个服务只有六个接口、都是小 JSON。
 * 全部在 IO 线程上跑；出错统一抛 [AccountException]，界面按 `kind` 显示。
 */
object AccountApi {
    private const val TIMEOUT_MS = 12_000

    suspend fun login(base: String, user: String, pass: String): String = withContext(Dispatchers.IO) {
        val r = call(base, "/auth/login", "POST", null, JSONObject().put("username", user).put("password", pass))
        r.optString("token").ifBlank { throw AccountException(AccountException.Kind.SERVER, "no token") }
    }

    suspend fun listDevices(base: String, token: String): List<AccountDevice> = withContext(Dispatchers.IO) {
        val a = callArray(base, "/device/list", token)
        (0 until a.length()).mapNotNull { i ->
            runCatching {
                val o = a.getJSONObject(i)
                AccountDevice(
                    uuid = o.optString("device_uuid"),
                    name = o.optString("device_name"),
                    code = o.optString("control_code"),
                    lastSeen = o.optLong("last_seen"),
                    remark = o.optString("remark"),
                )
            }.getOrNull()
        }.filter { it.uuid.isNotBlank() }
    }

    /** 取某台设备的配对码（平时不落在本机） */
    suspend fun credential(base: String, token: String, uuid: String): String? = withContext(Dispatchers.IO) {
        val q = URLEncoder.encode(uuid, "UTF-8")
        runCatching {
            val r = call(base, "/device/credential?device_uuid=$q", "GET", token, null)
            r.optString("pairing_code").ifBlank { null }
        }.getOrNull()
    }

    suspend fun register(
        base: String,
        token: String,
        uuid: String,
        name: String,
        controlCode: String,
        pairingCode: String,
        version: String,
    ): Unit = withContext(Dispatchers.IO) {
        call(
            base,
            "/device/register",
            "POST",
            token,
            JSONObject()
                .put("device_uuid", uuid)
                .put("device_name", name)
                .put("control_code", controlCode)
                .put("pairing_code", pairingCode)
                .put("os", "android")
                .put("app_version", version),
        )
        Unit
    }

    suspend fun heartbeat(base: String, token: String, uuid: String): Unit = withContext(Dispatchers.IO) {
        call(base, "/device/heartbeat", "POST", token, JSONObject().put("device_uuid", uuid))
        Unit
    }

    /** 从账号里删掉一台设备（服务端 `DELETE /device?device_uuid=`） */
    suspend fun deleteDevice(base: String, token: String, uuid: String): Unit = withContext(Dispatchers.IO) {
        val q = URLEncoder.encode(uuid, "UTF-8")
        call(base, "/device?device_uuid=$q", "DELETE", token, null)
        Unit
    }

    private fun open(base: String, path: String, method: String, token: String?): HttpURLConnection {
        val b = base.trim().trimEnd('/')
        if (b.isEmpty()) throw AccountException(AccountException.Kind.NO_SERVER, "no account server configured")
        val conn = (URL(b + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            setRequestProperty("Accept", "application/json")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
        }
        return conn
    }

    private fun read(conn: HttpURLConnection): String {
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.use { s ->
            BufferedReader(InputStreamReader(s, Charsets.UTF_8)).readText()
        } ?: ""
        when {
            code == 401 -> throw AccountException(AccountException.Kind.UNAUTHORIZED, "unauthorized")
            code !in 200..299 -> throw AccountException(AccountException.Kind.SERVER, "HTTP $code")
        }
        return text
    }

    private fun call(
        base: String,
        path: String,
        method: String,
        token: String?,
        body: JSONObject?,
    ): JSONObject = try {
        val conn = open(base, path, method, token)
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        }
        val text = read(conn)
        if (text.isBlank()) JSONObject() else JSONObject(text)
    } catch (e: AccountException) {
        throw e
    } catch (e: Exception) {
        throw AccountException(AccountException.Kind.NETWORK, e.message ?: e.javaClass.simpleName)
    }

    private fun callArray(base: String, path: String, token: String): JSONArray = try {
        val conn = open(base, path, "GET", token)
        val text = read(conn)
        if (text.isBlank()) JSONArray() else JSONArray(text)
    } catch (e: AccountException) {
        throw e
    } catch (e: Exception) {
        throw AccountException(AccountException.Kind.NETWORK, e.message ?: e.javaClass.simpleName)
    }
}
