<script lang="ts">
  import { assetMultiSelectManager } from '#lib/managers/asset-multi-select-manager.svelte.ts';
  import { handleRestoreAssets } from '#lib/services/trash.service.ts';
  import type { OnRestore } from '#lib/utils/actions.ts';
  import { Button } from '@immich/ui';
  import { mdiHistory } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    onRestore: OnRestore | undefined;
  }

  let { onRestore }: Props = $props();

  let loading = $state(false);

  const handleRestore = async () => {
    loading = true;

    try {
      const restoredIds = await handleRestoreAssets(assetMultiSelectManager.assets.map((a) => a.id));
      if (restoredIds.length > 0) {
        onRestore?.(restoredIds);
        assetMultiSelectManager.clear();
      }
    } finally {
      loading = false;
    }
  };
</script>

<Button
  leadingIcon={mdiHistory}
  disabled={loading}
  size="medium"
  color="secondary"
  variant="ghost"
  onclick={handleRestore}
>
  {$t('restore')}
</Button>
