import { authenticate } from '#lib/utils/auth.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import { getCategories } from '@immich/sdk';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);
  const [categories, $t] = await Promise.all([getCategories(), getFormatter()]);

  return {
    categories,
    meta: {
      title: $t('things'),
    },
  };
}) satisfies PageLoad;
