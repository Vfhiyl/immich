import { authManager } from '#lib/managers/auth-manager.svelte.ts';
import TrashOfflineModal from '#lib/modals/TrashOfflineModal.svelte';
import { handleError } from '#lib/utils/handle-error.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import { emptyTrash, restoreAssets, restoreTrash, searchAssets } from '@immich/sdk';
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
The ids of the user's assets in the trash that are offline: of an external library, their files no longer found by the
server, which keeps them in the trash when it is restored or emptied. Searched with partners' assets too, whose are
left out; undefined where it cannot be told
*/
const getOfflineInTrash = async (): Promise<Set<string> | undefined> => {
  const ids = new Set<string>();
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
      for (const asset of assets.items) {
        if (asset.ownerId === authManager.user.id) {
          ids.add(asset.id);
        }
      }
      cursor = assets.nextCursor ?? undefined;
    } while (cursor);
  } catch (error) {
    console.warn('Could not tell the offline assets of the trash', error);
    return;
  }
  return ids;
};

/**
Restores the assets chosen in the trash, and returns the ids of those restored. Offline ones cannot be: when there are
some it tells so, why and what can be done, and asks whether to restore the others (if any)
*/
export const handleRestoreAssets = async (ids: string[]): Promise<string[]> => {
  const $t = await getFormatter();

  const offline = await getOfflineInTrash();
  const restorable = ids.filter((id) => !offline?.has(id));
  if (restorable.length < ids.length) {
    const confirmed = await modalManager.show(TrashOfflineModal, {
      offline: ids.length - restorable.length,
      others: restorable.length,
    });
    if (!confirmed) {
      return [];
    }
  }

  try {
    const { count } = await restoreAssets({ bulkIdsDto: { ids: restorable } });
    let restored = restorable;
    if (count < restorable.length) {
      // some went offline meanwhile, or it could not be told before
      const stillOffline = await getOfflineInTrash();
      restored = stillOffline ? restorable.filter((id) => !stillOffline.has(id)) : [];
    }
    if (restored.length === 0) {
      toastManager.warning($t('errors.unable_to_restore_assets'));
      return [];
    }
    toastManager.primary($t('assets_restored_count', { values: { count: restored.length } }));
    return restored;
  } catch (error) {
    handleError(error, $t('errors.unable_to_restore_assets'));
    return [];
  }
};

// the prompt, then what it is to tell of offline assets (only when there are some)
const withOfflineNote = (prompt: string, offline: number, note: string) => (offline > 0 ? `${prompt} ${note}` : prompt);

const handleEmptyTrash = async () => {
  const $t = await getFormatter();

  const offlineIds = await getOfflineInTrash();
  const offline = offlineIds?.size ?? 0;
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

  const offlineIds = await getOfflineInTrash();
  const offline = offlineIds?.size ?? 0;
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
