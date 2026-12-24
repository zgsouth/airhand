<script setup>
defineProps({
  apps: { type: Array, default: () => [] },
  selected: { type: String, default: '' },
});

const emit = defineEmits(['select']);
</script>

<template>
  <div class="app-tabs">
    <button
      v-for="app in apps"
      :key="app.slug"
      type="button"
      :class="{ on: app.slug === selected }"
      :title="[app.name, app.slug, app.summary].filter(Boolean).join(' · ')"
      @click="emit('select', app.slug)"
    >
      {{ app.name }}
      <span v-if="app.release_count" class="ver">{{ app.release_count }} 个版本</span>
    </button>
  </div>
</template>
