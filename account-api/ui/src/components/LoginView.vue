<script setup>
import { nextTick, onMounted, ref } from 'vue';
import { KeyRound, LogIn } from 'lucide-vue-next';
import { login, state } from '../store';

const username = ref(state.username);
const password = ref('');
const busy = ref(false);
const error = ref(state.loginNote || '');
const passwordInput = ref(null);

async function submit() {
  const user = username.value.trim();
  if (!user || !password.value) {
    error.value = '用户名和密码都要填';
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    await login(user, password.value);
    password.value = '';
  } catch (err) {
    error.value = err.message || '登录失败';
  } finally {
    busy.value = false;
  }
}

async function focusPassword() {
  await nextTick();
  passwordInput.value?.focus();
}

onMounted(() => {
  if (state.username) passwordInput.value?.focus();
});
</script>

<template>
  <main class="page">
    <section class="card login-wrap">
      <div class="row" style="margin-bottom: 6px">
        <span class="brand-mark"><KeyRound :size="17" /></span>
        <h2 style="margin: 0">Airhand 管理台</h2>
      </div>
      <p class="hint">
        使用 account-api 的 <code>AUTH_USERNAME</code> / <code>AUTH_PASSWORD</code> 登录。
      </p>

      <div class="field">
        <label for="admin-user">用户名</label>
        <input
          id="admin-user"
          v-model="username"
          type="text"
          autocomplete="username"
          autofocus
          @keydown.enter="focusPassword"
        />
      </div>
      <div class="field">
        <label for="admin-pass">密码</label>
        <input
          id="admin-pass"
          ref="passwordInput"
          v-model="password"
          type="password"
          autocomplete="current-password"
          @keydown.enter="submit"
        />
      </div>

      <div class="row" style="margin-top: 14px">
        <button class="primary" :disabled="busy" @click="submit">
          <LogIn :size="16" />
          {{ busy ? '登录中…' : '登录' }}
        </button>
      </div>
      <p class="msg" :class="{ bad: error }">{{ error }}</p>
    </section>
  </main>
</template>
