<script lang="ts">
  import { BasicModal, ConfirmModal } from '@immich/ui';
  import { mdiHistory } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    /** how many of the assets chosen to restore are offline: they cannot be */
    offline: number;
    /** how many are not: asks whether to restore those */
    others: number;
    onClose: (confirmed?: boolean) => void;
  };

  let { offline, others, onClose }: Props = $props();
</script>

{#if others === 0}
  <BasicModal
    title={$t('restore')}
    icon={mdiHistory}
    closeText={$t('ok')}
    closeColor="primary"
    onClose={() => onClose()}
  >
    <p>{$t('trash_offline_only_restore_note', { values: { count: offline } })}</p>
  </BasicModal>
{:else}
  <ConfirmModal
    title={$t('restore')}
    icon={mdiHistory}
    confirmText={$t('restore')}
    confirmColor="primary"
    onClose={(confirmed) => onClose(confirmed)}
  >
    {#snippet prompt()}
      <div class="flex flex-col gap-4">
        <p>{$t('trash_offline_selected_restore_note', { values: { count: offline } })}</p>
        <p>{$t('trash_restore_others_confirmation', { values: { count: others } })}</p>
      </div>
    {/snippet}
  </ConfirmModal>
{/if}
