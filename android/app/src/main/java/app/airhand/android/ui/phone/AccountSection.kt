package app.airhand.android.ui.phone

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DevicesOther
import androidx.compose.material.icons.outlined.Logout
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import app.airhand.android.AirhandApp
import app.airhand.android.BuildConfig
import app.airhand.android.R
import app.airhand.android.core.AccountDevice
import app.airhand.android.core.AccountException
import app.airhand.android.core.AccountManager
import app.airhand.android.core.Code
import app.airhand.android.data.pinFirst
import app.airhand.android.ui.ConfirmDialog
import app.airhand.android.ui.SectionTitle
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * 账号：没登录时是登录卡片，登录后是同账号的设备列表（account-api，见 docs/account.zh-CN.md）。
 *
 * 这是连接页上唯一的设备列表——这个 fork 去掉了本机记录的「我的设备」，
 * 换台手机也能看到同样的列表，配对码在连接时才从服务器取。
 *
 * 设备行左滑露出「置顶 / 删除」；置顶只存在本机（见 PinnedStore）。
 */
@Composable
fun AccountSection(
    onConnect: (code: String, pairing: String?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val app = AirhandApp.instance
    val state by AccountManager.state.collectAsState()
    val pinned by app.pinned.flow.collectAsState()
    val scope = rememberCoroutineScope()
    var pendingDelete by remember { mutableStateOf<AccountDevice?>(null) }

    SectionTitle(stringResource(R.string.account_devices), modifier)
    if (!state.signedIn) {
        SignInCard(modifier)
        return
    }

    Row(
        modifier = modifier.fillMaxWidth().padding(bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            state.user,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f),
        )
        if (state.busy) {
            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            Spacer(Modifier.width(8.dp))
        }
        IconButton(onClick = { scope.launch { AccountManager.refresh() } }) {
            Icon(Icons.Outlined.Refresh, contentDescription = stringResource(R.string.account_refresh))
        }
        IconButton(onClick = { AccountManager.signOut() }) {
            Icon(Icons.Outlined.Logout, contentDescription = stringResource(R.string.account_logout))
        }
    }

    state.error?.let {
        Text(
            accountErrorText(it, state.errorDetail, signedIn = true),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = modifier.padding(bottom = 6.dp),
        )
    }
    state.self?.takeIf { it != "ok" }?.let {
        Text(
            if (it == "hostOffline") stringResource(R.string.account_self_offline) else it,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = modifier.padding(bottom = 6.dp),
        )
    }

    if (state.devices.isEmpty()) {
        Text(
            stringResource(if (state.loaded) R.string.account_empty else R.string.account_loading),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = modifier.padding(vertical = 12.dp),
        )
        return
    }

    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        pinFirst(state.devices, pinned).forEach { d ->
            AccountDeviceCard(
                d = d,
                pinned = d.uuid in pinned,
                busy = state.busy,
                onConnect = {
                    scope.launch {
                        // 配对码按需从服务器取；取不到就让 Airhand 自己问用户要
                        val pairing = AccountManager.credential(d)
                        onConnect(d.code, pairing)
                    }
                },
                onTogglePin = { app.pinned.toggle(d.uuid) },
                onDelete = { pendingDelete = d },
            )
        }
    }

    pendingDelete?.let { d ->
        val name = d.name.ifBlank { Code.format(d.code) }
        ConfirmDialog(
            title = stringResource(R.string.account_delete_title),
            text = name,
            confirm = stringResource(R.string.account_delete_confirm),
            destructive = true,
            onDismiss = { pendingDelete = null },
            onConfirm = {
                pendingDelete = null
                scope.launch { AccountManager.delete(d) }
            },
        )
    }
}

@Composable
private fun SignInCard(modifier: Modifier) {
    val state by AccountManager.state.collectAsState()
    val scope = rememberCoroutineScope()
    var user by rememberSaveable { mutableStateOf("") }
    var pass by rememberSaveable { mutableStateOf("") }
    var server by rememberSaveable {
        mutableStateOf(AccountManager.state.value.base.ifBlank { BuildConfig.ACCOUNT_API })
    }

    Card(
        modifier = modifier.fillMaxWidth().padding(vertical = 4.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(
                stringResource(R.string.account_signed_out),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(
                value = user,
                onValueChange = { user = it },
                label = { Text(stringResource(R.string.account_username)) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = pass,
                onValueChange = { pass = it },
                label = { Text(stringResource(R.string.account_password)) },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = server,
                onValueChange = { server = it },
                label = { Text(stringResource(R.string.account_server)) },
                singleLine = true,
                placeholder = { Text("http://host:port") },
                modifier = Modifier.fillMaxWidth(),
            )
            state.error?.let {
                Text(
                    accountErrorText(it, state.errorDetail),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            Button(
                onClick = { scope.launch { runCatching { AccountManager.signIn(server, user.trim(), pass) } } },
                enabled = !state.busy && user.isNotBlank() && pass.isNotBlank() && server.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (state.busy) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.width(10.dp))
                }
                Text(stringResource(if (state.busy) R.string.account_signing_in else R.string.account_sign_in))
            }
        }
    }
}

/**
 * 一行账号设备：左滑露出「置顶 / 删除」。
 *
 * 不用 SwipeToDismissBox：那个是滑走就消失的语义，这里要的是露出按钮停在那儿。
 */
@Composable
private fun AccountDeviceCard(
    d: AccountDevice,
    pinned: Boolean,
    busy: Boolean,
    onConnect: () -> Unit,
    onTogglePin: () -> Unit,
    onDelete: () -> Unit,
) {
    val density = LocalDensity.current
    // 两个按钮加起来的宽度，滑到底就露出这么多
    val maxOffset = with(density) { 152.dp.toPx() }
    var offset by remember(d.uuid) { mutableFloatStateOf(0f) }
    val title = d.name.trim().ifBlank { Code.format(d.code) }

    Box(Modifier.fillMaxWidth()) {
        // 滑开后露出来的两个操作
        Row(
            modifier = Modifier
                .matchParentSize()
                .clip(RoundedCornerShape(14.dp))
                .background(MaterialTheme.colorScheme.surfaceVariant),
            horizontalArrangement = Arrangement.End,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(
                onClick = {
                    offset = 0f
                    onTogglePin()
                },
                modifier = Modifier.width(76.dp),
            ) {
                Text(
                    stringResource(if (pinned) R.string.account_unpin else R.string.account_pin),
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                )
            }
            TextButton(
                onClick = {
                    offset = 0f
                    onDelete()
                },
                modifier = Modifier.width(76.dp),
            ) {
                Text(
                    stringResource(R.string.account_delete_short),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.error,
                    maxLines = 1,
                )
            }
        }

        Card(
            modifier = Modifier
                .fillMaxWidth()
                .offset { IntOffset(offset.roundToInt(), 0) }
                .pointerInput(d.uuid) {
                    detectHorizontalDragGestures(
                        onDragEnd = {
                            // 滑过一半就停住，否则弹回去
                            offset = if (offset < -maxOffset / 2f) -maxOffset else 0f
                        },
                        onHorizontalDrag = { change, drag ->
                            change.consume()
                            offset = (offset + drag).coerceIn(-maxOffset, 0f)
                        },
                    )
                },
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(enabled = !busy) {
                        // 滑开时点一下先收回去，别直接连
                        if (offset != 0f) offset = 0f else onConnect()
                    }
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    Icons.Outlined.DevicesOther,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(22.dp),
                )
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(title, style = MaterialTheme.typography.titleSmall, maxLines = 1)
                    Text(
                        Code.format(d.code),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (pinned) {
                    Text(
                        stringResource(R.string.account_pinned_tag),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
        }
    }
}

/** `signedIn`：已经登录着时 401 是 token 失效，不是账号密码错 */
@Composable
private fun accountErrorText(
    kind: AccountException.Kind,
    detail: String?,
    signedIn: Boolean = false,
): String = when (kind) {
    AccountException.Kind.NETWORK -> stringResource(R.string.account_err_network)
    AccountException.Kind.NO_SERVER -> stringResource(R.string.account_err_no_server)
    AccountException.Kind.UNAUTHORIZED ->
        stringResource(if (signedIn) R.string.account_err_expired else R.string.account_err_auth)
    AccountException.Kind.SERVER -> stringResource(R.string.account_err_server, detail.orEmpty())
}
