import type { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetStatus } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

// Offline assets (of an external library, their files not found) stay in the trash when it is restored or emptied,
// whether the library's scan put them there or the user had before: restored, they could not be opened; once their
// files are found again they can be. Deleting them for good by id still does
export class TrashRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  getDeletedIds(): AsyncIterableIterator<{ id: string }> {
    return this.db.selectFrom('asset').select(['id']).where('status', '=', AssetStatus.Deleted).stream();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async restore(userId: string): Promise<number> {
    const { numUpdatedRows } = await this.db
      .updateTable('asset')
      .where('ownerId', '=', userId)
      .where('status', '=', AssetStatus.Trashed)
      .where('isOffline', '=', false)
      .set({ status: AssetStatus.Active, deletedAt: null })
      .executeTakeFirst();

    return Number(numUpdatedRows);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async empty(userId: string): Promise<number> {
    const { numUpdatedRows } = await this.db
      .updateTable('asset')
      .where('ownerId', '=', userId)
      .where('status', '=', AssetStatus.Trashed)
      .where('isOffline', '=', false)
      .set({ status: AssetStatus.Deleted })
      .executeTakeFirst();

    return Number(numUpdatedRows);
  }

  /** Returns the ids of those restored */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async restoreAll(ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }

    const restored = await this.db
      .updateTable('asset')
      .where('status', '=', AssetStatus.Trashed)
      .where('isOffline', '=', false)
      .where('id', 'in', ids)
      .set({ status: AssetStatus.Active, deletedAt: null })
      .returning('id')
      .execute();

    return restored.map(({ id }) => id);
  }
}
