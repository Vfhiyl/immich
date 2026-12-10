import TrashOfflineModal from '#lib/modals/TrashOfflineModal.svelte';
import { handleRestoreAssets } from '#lib/services/trash.service.ts';
import { restoreAssets, searchAssets } from '@immich/sdk';
import { modalManager, toastManager } from '@immich/ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@immich/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@immich/sdk')>()),
  restoreAssets: vi.fn(),
  searchAssets: vi.fn(),
}));

vi.mock('#lib/managers/auth-manager.svelte.ts', () => ({ authManager: { user: { id: 'me' } } }));

const offlineInTrash = (...ids: string[]) =>
  ({ assets: { items: ids.map((id) => ({ id, ownerId: 'me' })), nextCursor: null } }) as never;

describe('restoring assets chosen in the trash', () => {
  const show = vi.spyOn(modalManager, 'show');
  const restored = vi.spyOn(toastManager, 'primary');
  const warned = vi.spyOn(toastManager, 'warning');

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(restoreAssets).mockImplementation(({ bulkIdsDto }) => Promise.resolve({ count: bulkIdsDto.ids.length }));
  });

  it('should restore them without asking when none is offline', async () => {
    vi.mocked(searchAssets).mockResolvedValue(offlineInTrash('another'));

    await expect(handleRestoreAssets(['a', 'b'])).resolves.toEqual(['a', 'b']);

    expect(show).not.toHaveBeenCalled();
    expect(restored).toHaveBeenCalledOnce();
  });

  it('should tell of offline ones, and restore the others if the user wants to', async () => {
    vi.mocked(searchAssets).mockResolvedValue(offlineInTrash('offline'));
    show.mockResolvedValue(true as never);

    await expect(handleRestoreAssets(['a', 'offline'])).resolves.toEqual(['a']);

    expect(show).toHaveBeenCalledWith(TrashOfflineModal, { offline: 1, others: 1 });
    expect(restoreAssets).toHaveBeenCalledWith({ bulkIdsDto: { ids: ['a'] } });
  });

  it('should restore nothing when the user does not, or all are offline', async () => {
    vi.mocked(searchAssets).mockResolvedValue(offlineInTrash('offline'));
    show.mockResolvedValue(undefined as never);

    await expect(handleRestoreAssets(['a', 'offline'])).resolves.toEqual([]);
    await expect(handleRestoreAssets(['offline'])).resolves.toEqual([]);

    expect(show).toHaveBeenLastCalledWith(TrashOfflineModal, { offline: 1, others: 0 });
    expect(restoreAssets).not.toHaveBeenCalled();
    expect(restored).not.toHaveBeenCalled();
  });

  it('should tell only of what the server restored, when one went offline meanwhile', async () => {
    vi.mocked(searchAssets).mockResolvedValueOnce(offlineInTrash()).mockResolvedValueOnce(offlineInTrash('b'));
    vi.mocked(restoreAssets).mockResolvedValue({ count: 1 });

    await expect(handleRestoreAssets(['a', 'b'])).resolves.toEqual(['a']);
  });

  it('should not say they are restored when they are not, and it cannot be told why', async () => {
    vi.mocked(searchAssets).mockRejectedValue(new Error('unavailable'));
    vi.mocked(restoreAssets).mockResolvedValue({ count: 0 });

    await expect(handleRestoreAssets(['a'])).resolves.toEqual([]);

    expect(restored).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledOnce();
  });
});
