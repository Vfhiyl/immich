<script lang="ts">
  import { appReleasesUrl } from '#lib/constants.ts';
  import { BasicModal, Button, Constants, Text, appStoreBadge } from '@immich/ui';
  import { mdiOpenInNew } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    onClose: () => void;
  };
  let { onClose }: Props = $props();
</script>

<!-- The Android app of this build is signed with its own key: Immich's app from Google Play or F-Droid could not be
updated to it -->
<BasicModal title={$t('app_download_links')} size="tiny" {onClose}>
  <div class="mx-auto flex max-w-50 flex-col gap-4">
    <Button href={appReleasesUrl} target="_blank" id="android-releases-link" trailingIcon={mdiOpenInNew}>
      Android (GitHub)
    </Button>
    <Text size="tiny" color="muted">{$t('app_download_android_note')}</Text>

    <a href={Constants.Get.iOS} target="_blank" id="app-store-link">
      <img class="mt-2 w-full" alt="Download on the App Store" src={appStoreBadge} />
    </a>
  </div>
</BasicModal>
