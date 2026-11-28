import { AppLogRepository } from 'src/repositories/app-log.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getTestKyselyDB } from 'test/utils.js';

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

const setup = async () => {
  const { ctx } = newMediumService(BaseService, {
    database: await getTestKyselyDB(),
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(AppLogRepository) };
};

describe(AppLogRepository.name, () => {
  it('should list the logs the newest first, with their user', async () => {
    const { ctx, sut } = await setup();
    const { user } = await ctx.newUser();
    const first = await sut.create({ userId: user.id, reason: 'manual', size: 10, path: '/a.log' });
    const second = await sut.create({ userId: user.id, reason: 'crash', size: 20, path: '/b.log', device: 'Pixel' });

    const logs = await sut.getAll();

    expect(logs.map(({ id }) => id)).toEqual([second.id, first.id]);
    expect(logs[0]).toEqual(
      expect.objectContaining({ reason: 'crash', device: 'Pixel', userName: user.name, userEmail: user.email }),
    );
  });

  it('should find the logs beyond what is kept: per user, in all, and by age', async () => {
    const { ctx, sut } = await setup();
    const { user: ann } = await ctx.newUser();
    const { user: bob } = await ctx.newUser();
    const log = (userId: string, days: number) =>
      sut.create({ userId, reason: 'manual', size: 10, path: `/${userId}-${days}.log`, createdAt: daysAgo(days) });
    const annNew = await log(ann.id, 1);
    const annOld = await log(ann.id, 2);
    const annOldest = await log(ann.id, 3);
    const bobAncient = await log(bob.id, 100);

    // two per user, everything older than 90 days
    const expired = await sut.getExpired(daysAgo(90), 2, 1000);
    expect(expired.map(({ id }) => id).toSorted()).toEqual([annOldest.id, bobAncient.id].toSorted());

    // at most 25 bytes in all: the newest two fit
    const tooMuch = await sut.getExpired(daysAgo(1000), 10, 25);
    expect(tooMuch.map(({ id }) => id).toSorted()).toEqual([annOldest.id, bobAncient.id].toSorted());
    expect([annNew.id, annOld.id]).not.toContain(tooMuch[0].id);

    await sut.delete([annOldest.id]);
    const left = await sut.getAll();
    expect(left.map(({ id }) => id)).not.toContain(annOldest.id);
  });
});
