import { PHOTO_CATEGORY_HEADS } from 'src/utils/photo-categories.data.js';
import { PHOTO_CATEGORIES, getPhotoCategories, hasPhotoCategories } from 'src/utils/photo-categories.js';
import { headDirection } from 'test/fixtures/photo-category.stub.js';

describe('photo categories', () => {
  it.each(Object.keys(PHOTO_CATEGORY_HEADS))('should have heads of categories only for %s', (model) => {
    // (some of the categories each: those it tells well enough)
    expect(PHOTO_CATEGORIES).toEqual(expect.arrayContaining(Object.keys(PHOTO_CATEGORY_HEADS[model].categories)));
    expect(hasPhotoCategories(model)).toBe(true);
  });

  it('should tell a category of an embedding of it, and be sure of it, whatever its length', () => {
    const embedding = headDirection('ViT-B-32__openai', 'cat');
    const scaled = `[${(JSON.parse(embedding) as number[]).map((value) => value * 7).join(',')}]`;

    for (const vector of [embedding, scaled]) {
      const result = getPhotoCategories('ViT-B-32__openai', vector);
      expect(result?.categories).toContain('cat');
      expect(result?.sureCategories).toContain('cat');
      expect(result?.categories).not.toContain('receipt');
    }
  });

  it('should tell none for a model without heads, or an embedding of another size', () => {
    expect(hasPhotoCategories('XLM-Roberta-Large-Vit-B-32')).toBe(false);
    expect(getPhotoCategories('XLM-Roberta-Large-Vit-B-32', '[0.1,0.2]')).toBeNull();
    expect(getPhotoCategories('ViT-B-32__openai', '[0.1,0.2]')).toBeNull();
    expect(getPhotoCategories('ViT-B-16-SigLIP2__webli', headDirection('ViT-B-32__openai', 'cat'))).toBeNull();
  });
});
