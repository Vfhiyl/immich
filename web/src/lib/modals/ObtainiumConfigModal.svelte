<script lang="ts">
  import { appReleasesUrl, getObtainiumLink } from '#lib/constants.ts';
  import { Link, Modal, ModalBody, Text, obtainiumBadge } from '@immich/ui';
  import { t } from 'svelte-i18n';

  type Props = {
    onClose: () => void;
  };

  let { onClose }: Props = $props();
</script>

<Modal title={$t('obtainium_configurator')} size="medium" {onClose}>
  <ModalBody>
    <Text color="muted" size="small">{$t('obtainium_app_releases')}</Text>
    <Text color="muted" size="small" class="mt-2">
      <Link href={appReleasesUrl} target="_blank" rel="noreferrer">{appReleasesUrl}</Link>
    </Text>

    <div class="flex place-content-center place-items-center">
      <a href={getObtainiumLink()} target="_blank" rel="noreferrer" id="obtainium-link">
        <img class="h-20 pt-2" alt="Get it on Obtainium" src={obtainiumBadge} />
      </a>
    </div>
  </ModalBody>
</Modal>
