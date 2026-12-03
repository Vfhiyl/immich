import { PHOTO_CATEGORY_HEADS } from 'src/utils/photo-categories.data.js';

/** An embedding as much of a category as can be for a model: the direction its head points to */
export const headDirection = (model: string, category: string) => {
  const bytes = Buffer.from(PHOTO_CATEGORY_HEADS[model].categories[category].weights, 'base64');
  return `[${Array.from({ length: bytes.length / 4 }, (_, index) => bytes.readFloatLE(index * 4)).join(',')}]`;
};
