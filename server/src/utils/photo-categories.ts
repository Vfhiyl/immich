import { PHOTO_CATEGORY_HEADS, type PhotoCategoryHead } from 'src/utils/photo-categories.data.js';

/**
The categories photos are browsed by (a cat, fireworks, a screenshot, a receipt), told from the image embedding of
smart search by a small head for each (a logistic regression, as Apple's Photos tells its own on a shared embedding):
no other model run on the photos. The heads are trained for some models only, of some categories each (misc/measure/train-categories.py, on photos
of sources whose licences let them be shipped: Open Images' training split, CORD, DocLayNet, MobileViews, and photos
made by synthetic.py); the photos of a model without them have none.
Measured (misc/measure/categories.py): a category is listed in a library when LISTED_MINIMUM of its photos are above
its threshold and one above that of being sure, which in libraries of 500 photos listed one with none of its photos
in about 7% of them, rather than 37% without; only the categories that were told well enough are here (cos-design
research/photo-categories.md).
*/
export const PHOTO_CATEGORIES = Object.freeze([
  'cat',
  'dog',
  'bird',
  'horse',
  'baby',
  'fireworks',
  'waterfall',
  'snow',
  'swimming-pool',
  'train',
  'airplane',
  'boat',
  'bus',
  'motorcycle',
  'cake',
  'pizza',
  'moon',
  'screenshot',
  'document',
  'receipt',
  'identity-document',
] as const);

export type PhotoCategory = (typeof PHOTO_CATEGORIES)[number];

/** A category is listed in a library with at least this many photos of it, one of them surely of it */
export const LISTED_MINIMUM = 3;

type Head = { category: string; weights: Float32Array; bias: number; threshold: number; sure: number };

const decoded = new Map<string, Head[] | null>();

/** The heads of a model (null: none trained for it) */
const getHeads = (model: string): Head[] | null => {
  if (!decoded.has(model)) {
    const heads = PHOTO_CATEGORY_HEADS[model];
    decoded.set(
      model,
      heads
        ? Object.entries(heads.categories).map(([category, head]: [string, PhotoCategoryHead]) => {
            const bytes = Buffer.from(head.weights, 'base64');
            const weights = new Float32Array(bytes.length / 4);
            for (let index = 0; index < weights.length; index++) {
              weights[index] = bytes.readFloatLE(index * 4);
            }
            return { category, weights, bias: head.bias, threshold: head.threshold, sure: head.sure };
          })
        : null,
    );
  }
  return decoded.get(model)!;
};

export const hasPhotoCategories = (model: string) => getHeads(model) !== null;

/**
The categories of a photo by its embedding of `model` (as pgvector writes it, "[0.1,0.2,...]"), and those it is surely
of; null when the model has no heads or the embedding is not of its size
*/
export const getPhotoCategories = (
  model: string,
  embedding: string,
): { categories: string[]; sureCategories: string[] } | null => {
  const heads = getHeads(model);
  if (!heads) {
    return null;
  }
  const values = embedding.slice(1, -1).split(',').map(Number);
  if (values.length !== heads[0].weights.length || values.some((value) => !Number.isFinite(value))) {
    return null;
  }
  const norm = Math.hypot(...values) || 1;
  const categories: string[] = [];
  const sureCategories: string[] = [];
  for (const head of heads) {
    let logit = head.bias;
    for (const [index, value] of values.entries()) {
      logit += (value / norm) * head.weights[index];
    }
    if (logit < head.threshold) {
      continue;
    }
    categories.push(head.category);
    if (logit >= head.sure) {
      sureCategories.push(head.category);
    }
  }
  return { categories, sureCategories };
};
