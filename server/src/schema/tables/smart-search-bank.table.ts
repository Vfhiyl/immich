import { Column, PrimaryColumn, Table } from '@immich/sql-tools';

/**
The embeddings of a fixed bank of common words (src/utils/smart-search-bank.ts) by the model of smart search, which
the bias of each photo is worked out against (see SmartSearchTable.bias); made once for each model
*/
@Table({ name: 'smart_search_bank' })
export class SmartSearchBankTable {
  @PrimaryColumn({ type: 'character varying' })
  model!: string;

  @PrimaryColumn({ type: 'character varying' })
  word!: string;

  // of the dimension of its model
  @Column({ type: 'vector', storage: 'external', synchronize: false })
  embedding!: string;
}
