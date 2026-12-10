<script lang="ts">
  import MenuOption from '#lib/components/shared-components/context-menu/MenuOption.svelte';
  import { AssetAction } from '#lib/constants.ts';
  import { handleRestoreAssets } from '#lib/services/trash.service.ts';
  import { toTimelineAsset } from '#lib/utils/timeline-util.ts';
  import type { AssetResponseDto } from '@immich/sdk';
  import { mdiHistory } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  interface Props {
    asset: AssetResponseDto;
    onAction: OnAction;
  }

  let { asset = $bindable(), onAction }: Props = $props();

  const handleRestoreAsset = async () => {
    const restoredIds = await handleRestoreAssets([asset.id]);
    if (restoredIds.length === 0) {
      return;
    }
    asset.isTrashed = false;
    onAction({ type: AssetAction.RESTORE, asset: toTimelineAsset(asset) });
  };
</script>

<MenuOption icon={mdiHistory} onClick={handleRestoreAsset} text={$t('restore')} />
