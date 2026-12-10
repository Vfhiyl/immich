import { authManager } from '#lib/managers/auth-manager.svelte.ts';
import { handleError } from '#lib/utils/handle-error.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import { emptyTrash, restoreTrash, searchAssets } from '@immich/sdk';
import { modalManager, toastManager, type ActionItem } from '@immich/ui';
import { mdiDeleteForeverOutline, mdiHistory } from '@mdi/js';
import type { MessageFormatter } from 'svelte-i18n';

export const getTrashActions = ($t: MessageFormatter, assetCount: number) => {
  const RestoreAll: ActionItem = {
    title: $t('restore_all'),
    icon: mdiHistory,
    $if: () => assetCount > 0,
    onAction: () => handleRestoreTrash(),
  };

  const Empty: ActionItem = {
    title: $t('empty_trash'),
    icon: mdiDeleteForeverOutline,
    $if: () => assetCount > 0,
    onAction: () => handleEmptyTrash(),
  };

  return { RestoreAll, Empty };
};

/**
How many of the user's assets in the trash are offline: of an external library, their files no longer found by the
server, which put them there and keeps them when the trash is restored or emptied. Searched with partners' assets
too, whose are left out; none where it cannot be told (they are then only not mentioned)
*/
const countOfflineInTrash = async () => {
  let count = 0;
  try {
    let cursor: string | undefined;
    do {
      const { assets } = await searchAssets({
        metadataSearchDto: {
          // (in the trash: trashed at all)
          filter: { isOffline: { eq: true }, trashedAt: { gte: new Date(0).toISOString() } },
          size: 1000,
          cursor,
        },
      });
      count += assets.items.filter((asset) => asset.ownerId === authManager.user.id).length;
      cursor = assets.nextCursor ?? undefined;
    } while (cursor);
  } catch (error) {
    console.warn('Could not tell the offline assets of the trash', error);
  }
  return count;
};

// the prompt, then what it is to tell of offline assets (only when there are some)
const withOfflineNote = (prompt: string, offline: number, note: string) => (offline > 0 ? `${prompt} ${note}` : prompt);

const handleEmptyTrash = async () => {
  const $t = await getFormatter();

  const offline = await countOfflineInTrash();
  const confirmed = await modalManager.showDialog({
    prompt: withOfflineNote(
      $t('empty_trash_confirmation'),
      offline,
      $t('trash_offline_empty_note', { values: { count: offline } }),
    ),
  });
  if (!confirmed) {
    return;
  }

  try {
    const { count } = await emptyTrash();
    toastManager.primary($t('assets_permanently_deleted_count', { values: { count } }));
  } catch (error) {
    handleError(error, $t('errors.unable_to_empty_trash'));
  }
};

const handleRestoreTrash = async () => {
  const $t = await getFormatter();

  const offline = await countOfflineInTrash();
  const confirmed = await modalManager.showDialog({
    prompt: withOfflineNote(
      $t('trash_restore_all_confirmation'),
      offline,
      $t('trash_offline_restore_note', { values: { count: offline } }),
    ),
  });
  if (!confirmed) {
    return;
  }

  try {
    const { count } = await restoreTrash();
    toastManager.primary($t('assets_restored_count', { values: { count } }));
  } catch (error) {
    handleError(error, $t('errors.unable_to_restore_trash'));
  }
};
