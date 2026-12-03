import { Column, ForeignKeyColumn, Index, Table } from '@immich/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

@Table({ name: 'smart_search' })
@Index({
  name: 'clip_index',
  using: 'hnsw',
  expression: `embedding vector_cosine_ops`,
  with: `ef_construction = 300, m = 16`,
  synchronize: false,
})
@Index({ name: 'smart_search_categories_idx', using: 'gin', expression: '"categories"' })
export class SmartSearchTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'vector', length: 512, storage: 'external', synchronize: false })
  embedding!: string;

  /**
  How similar the photo is to queries in general: the mean similarity to its nearest words of a fixed bank
  (smart_search_bank, see SMART_SEARCH_DEBIAS); searches lower its similarity by it, so that a photo that comes up
  for any query (a card of a big word) does not. Null until worked out (the bank of the model is made first)
  */
  @Column({ type: 'real', nullable: true })
  bias!: number | null;

  /**
  The categories the photo is of, by its embedding (see src/utils/photo-categories.ts): those it is above the threshold
  of, and of them those it is surely of (a category is listed only with one). Null until worked out, or when the
  model of the embedding has no heads
  */
  @Column({ type: 'character varying', array: true, nullable: true })
  categories!: string[] | null;

  @Column({ type: 'character varying', array: true, nullable: true })
  sureCategories!: string[] | null;
}
