import { Injectable } from '@nestjs/common';
import { Insertable, Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { AppLogTable } from 'src/schema/tables/app-log.table.js';

/** The logs users sent from the mobile app (files on the server's disk, see AppLogTable) */
@Injectable()
export class AppLogRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  create(log: Insertable<AppLogTable>) {
    return this.db.insertInto('app_log').values(log).returningAll().executeTakeFirstOrThrow();
  }

  /** All of them, the newest first, with their user */
  @GenerateSql()
  getAll() {
    return this.db
      .selectFrom('app_log')
      .innerJoin('user', 'user.id', 'app_log.userId')
      .select([
        'app_log.id',
        'app_log.createdAt',
        'app_log.reason',
        'app_log.device',
        'app_log.appVersion',
        'app_log.size',
        'app_log.path',
        'app_log.userId',
        'user.name as userName',
        'user.email as userEmail',
      ])
      .orderBy('app_log.createdAt', 'desc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string) {
    return this.db.selectFrom('app_log').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /** Those beyond what is kept: older than `before`, past the newest `perUser` of each user, or past `totalBytes` */
  @GenerateSql({ params: [DummyValue.DATE, 10, 1024] })
  async getExpired(before: Date, perUser: number, totalBytes: number) {
    const rows = await this.db
      .selectFrom('app_log')
      .select((eb) => [
        'id',
        'path',
        'createdAt',
        eb.fn
          .agg<number>('row_number')
          .over((ob) => ob.partitionBy('userId').orderBy('createdAt', 'desc'))
          .as('rank'),
        eb.fn
          .sum<string>('size')
          .over((ob) => ob.orderBy('createdAt', 'desc'))
          .as('total'),
      ])
      .execute();
    return rows.filter(
      ({ createdAt, rank, total }) =>
        new Date(createdAt) < before || Number(rank) > perUser || Number(total) > totalBytes,
    );
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  async delete(ids: string[]) {
    if (ids.length === 0) {
      return;
    }
    await this.db.deleteFrom('app_log').where('id', 'in', ids).execute();
  }
}
