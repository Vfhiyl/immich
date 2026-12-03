import { authenticate } from '#lib/utils/auth.ts';
import { getFormatter } from '#lib/utils/i18n.ts';
import { getCategoryName } from '#lib/utils/photo-categories.ts';
import { getCategories } from '@immich/sdk';
import type { PageLoad } from './$types';

export const load = (async ({ url, params }) => {
  await authenticate(url);
  const [categories] = await Promise.all([getCategories(), getFormatter()]);
  const category = params.category;

  return {
    category,
    count: categories.find((item) => item.category === category)?.count,
    meta: {
      title: getCategoryName(category),
    },
  };
}) satisfies PageLoad;
