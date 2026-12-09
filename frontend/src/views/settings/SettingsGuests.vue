<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useFeaturesStore } from '@/stores/features';
import { useAppSettings } from '@/stores/appSettings';
import { FALLBACK_VIEW, VIEW_MODES } from '@/config/viewModes';

/**
 * What somebody with no account sees when they open a public share.
 *
 * A section of its own rather than a row under shares, because there is no
 * shares section among the administrator's pages to put it under, and because
 * what it holds is about the visitor and not the link: the view is the first
 * of the settings that apply to everybody without an account, and the next ones
 * belong beside it rather than inside whichever page happened to exist.
 *
 * The view is read from, and shown by, the features: that is the answer a
 * visitor is given, and the one this page changes. `GUEST_DEFAULT_VIEW`, when
 * set, decides for everybody and the control shows it and says so.
 */
const featuresStore = useFeaturesStore();
const appSettings = useAppSettings();
const { t } = useI18n();

// The same words the account's own preference uses for the same four views.
const LABELS = {
  grid: 'settings.userPreferences.viewGrid',
  list: 'settings.userPreferences.viewList',
  tab: 'settings.userPreferences.viewColumns',
  photos: 'settings.userPreferences.viewPhotos',
};

// What an administrator chose, null for nothing. The features answer with what
// is in force — the grid, for nothing — so they cannot tell "nothing chosen"
// from "the grid chosen"; what is stored can.
const chosen = computed(() => appSettings.systemSettings?.guest?.defaultView ?? null);
const lockedBy = computed(() => featuresStore.guestDefaultViewLockedBy || null);
// With a variable deciding, nothing here was chosen: what is in force is shown.
const shown = computed(() =>
  lockedBy.value ? featuresStore.guestDefaultView : (chosen.value ?? '')
);
const saving = ref(false);

const setView = async (next) => {
  // The empty choice is "nothing chosen", which the server accepts and answers
  // with the grid: a choice somebody made has to be one they can take back.
  const asked = next === '' ? null : next;
  if (lockedBy.value || saving.value) return;
  if (asked !== null && !VIEW_MODES.includes(asked)) return;
  if (asked === chosen.value) return;
  saving.value = true;
  try {
    await appSettings.save({ guest: { defaultView: asked } });
    featuresStore.guestDefaultView = asked ?? FALLBACK_VIEW;
  } catch {
    // The store keeps the error for the page; the choice stays where it was.
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <div class="space-y-6">
    <div>
      <h2 class="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
        {{ t('settings.guests.title') }}
      </h2>
      <p class="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {{ t('settings.guests.description') }}
      </p>
    </div>

    <div
      class="flex items-center justify-between rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
    >
      <div class="pr-6">
        <div class="font-medium text-zinc-900 dark:text-zinc-100">
          {{ t('settings.guests.defaultView') }}
        </div>
        <div class="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          {{ t('settings.guests.defaultViewHelp') }}
        </div>
        <p
          v-if="lockedBy"
          class="mt-2 text-sm text-zinc-600 dark:text-zinc-300"
          data-testid="guests-default-view-locked"
        >
          <i18n-t keypath="settings.featureOff.locked" tag="span" scope="global">
            <template #variable>
              <code class="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs dark:bg-zinc-800">{{
                lockedBy
              }}</code>
            </template>
          </i18n-t>
        </p>
      </div>
      <select
        class="rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
        :value="shown"
        :disabled="Boolean(lockedBy) || saving"
        :aria-label="t('settings.guests.defaultView')"
        data-testid="guests-default-view"
        @change="setView($event.target.value)"
      >
        <option v-if="!lockedBy" value="">{{ t('settings.guests.unset') }}</option>
        <option v-for="mode in VIEW_MODES" :key="mode" :value="mode">{{ t(LABELS[mode]) }}</option>
      </select>
    </div>
  </div>
</template>
