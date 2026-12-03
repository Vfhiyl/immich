import { t, type Translations } from 'svelte-i18n';
import { get } from 'svelte/store';

/** The name of a category of photos (of the server's PHOTO_CATEGORIES), in the language of the app */
export const getCategoryName = (category: string) => {
  const key = `photo_category_${category.replaceAll('-', '_')}` as Translations;
  const name = get(t)(key);
  return name === key ? category : name;
};
