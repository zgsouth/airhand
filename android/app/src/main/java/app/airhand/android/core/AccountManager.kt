package app.airhand.android.core

import app.airhand.android.AirhandApp
import app.airhand.android.data.AccountSession
import app.airhand.android.data.AccountStore
import app.airhand.android.data.Pairing
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * 账号（account-api）的运行时状态：登录态、同账号的设备、本机登记情况。
 *
 * 和桌面端 `client/src/lib/actions.ts` 里那套对应：登录后每 45 秒把本机登记一次并拉一次列表。
 * 状态放在这里（而不是 Compose 里），换标签页不会丢，后台也能继续心跳。
 */
object AccountManager {
    data class State(
        /** 登录态（`session.token` 为空表示没登录） */
        val session: AccountSession? = null,
        val devices: List<AccountDevice> = emptyList(),
        val busy: Boolean = false,
        /** 拉到过一次列表（区分"还没拉到"和"一台都没有"） */
        val loaded: Boolean = false,
        /** 本机登记：null = 还不知道，"ok" = 已登记，其余是没登记上的原因（hostOffline / notHosting / 错误文本） */
        val self: String? = null,
        val error: AccountException.Kind? = null,
        val errorDetail: String? = null,
    ) {
        val signedIn: Boolean get() = session?.token?.isNotBlank() == true
        val user: String get() = session?.user.orEmpty()
        val base: String get() = session?.base.orEmpty()
    }

    private const val SYNC_MS = 45_000L

    private lateinit var store: AccountStore
    private lateinit var app: AirhandApp
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var syncJob: Job? = null

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    /** 启动时调用（AirhandApp.onCreate）：恢复上次的登录态，有就起心跳 */
    fun init(app: AirhandApp) {
        this.app = app
        this.store = app.accounts
        _state.value = State(session = store.value, loaded = false)
        if (_state.value.signedIn) {
            startSync()
            scope.launch { refresh() }
        }
    }

    /** 本机 uuid（没登录也有，登记和心跳都用它） */
    fun uuid(): String = store.uuid()

    suspend fun signIn(base: String, user: String, pass: String) {
        _state.value = _state.value.copy(busy = true, error = null, errorDetail = null)
        try {
            val token = AccountApi.login(base.trim().trimEnd('/'), user, pass)
            store.save(base.trim().trimEnd('/'), token, user)
            _state.value = State(session = store.value, loaded = false)
            startSync()
            refresh()
        } catch (e: AccountException) {
            _state.value = _state.value.copy(busy = false, error = e.kind, errorDetail = e.message)
            throw e
        }
    }

    fun signOut() {
        stopSync()
        store.clear()
        _state.value = State(session = store.value)
    }

    /** 拉一次设备列表（token 失效就直接退出登录） */
    suspend fun refresh() {
        val s = _state.value.session ?: return
        if (s.token.isBlank()) return
        _state.value = _state.value.copy(busy = true)
        try {
            val list = AccountApi.listDevices(s.base, s.token)
            _state.value = _state.value.copy(devices = list, busy = false, loaded = true, error = null, errorDetail = null)
        } catch (e: AccountException) {
            if (e.kind == AccountException.Kind.UNAUTHORIZED) {
                signOut()
                return
            }
            _state.value = _state.value.copy(busy = false, loaded = true, error = e.kind, errorDetail = e.message)
        }
    }

    /** 从账号里删掉一台设备，删完立即重拉列表 */
    suspend fun delete(device: AccountDevice) {
        val s = _state.value.session ?: return
        if (s.token.isBlank()) return
        _state.value = _state.value.copy(busy = true)
        try {
            AccountApi.deleteDevice(s.base, s.token, device.uuid)
            refresh()
        } catch (e: AccountException) {
            if (e.kind == AccountException.Kind.UNAUTHORIZED) {
                signOut()
                return
            }
            _state.value = _state.value.copy(busy = false, error = e.kind, errorDetail = e.message)
        }
    }

    /** 取某台设备的配对码（连接时按需取，平时不落在本机） */
    suspend fun credential(device: AccountDevice): String? {
        val s = _state.value.session ?: return null
        if (s.token.isBlank()) return null
        return AccountApi.credential(s.base, s.token, device.uuid)
    }

    /** 把本机登记到账号（没在共享时只登记一次：一直刷 last_seen 会让别的设备以为这台一直在线） */
    private var registeredPaused: String? = null

    suspend fun registerSelf() {
        val s = _state.value.session ?: return
        if (s.token.isBlank()) return
        val code = app.hostCodes.load()
        val pairing: Pairing? = app.pairing.value
        if (code == null || pairing == null) {
            _state.value = _state.value.copy(self = "hostOffline")
            return
        }
        val text = code.code.toString().padStart(6, '0')
        // 没在共享时只登记一次：一直刷 last_seen 会让别的设备以为这台一直在线
        if (registeredPaused == text) return
        try {
            AccountApi.register(
                base = s.base,
                token = s.token,
                uuid = store.uuid(),
                name = app.settings.deviceName(),
                controlCode = text,
                pairingCode = pairing.code,
            )
            registeredPaused = text
            _state.value = _state.value.copy(self = "ok")
        } catch (e: AccountException) {
            _state.value = _state.value.copy(self = e.message ?: "error")
        }
    }

    private fun startSync() {
        stopSync()
        if (!_state.value.signedIn) return
        syncJob = scope.launch {
            while (isActive) {
                registerSelf()
                refresh()
                delay(SYNC_MS)
            }
        }
    }

    private fun stopSync() {
        syncJob?.cancel()
        syncJob = null
    }
}
