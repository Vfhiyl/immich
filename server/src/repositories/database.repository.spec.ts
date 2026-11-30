import {
  CompiledQuery,
  DatabaseConnection,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  QueryResult,
} from 'kysely';
import { VectorIndex } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

/** A database that runs nothing: it keeps the statements, and answers that pgvector is at `version` */
const recordingDatabase = (version: string) => {
  const statements: string[] = [];
  const connection: DatabaseConnection = {
    executeQuery: <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
      statements.push(query.sql);
      return Promise.resolve({ rows: (query.sql.includes('pg_extension') ? [{ version }] : []) as R[] });
    },
    streamQuery: () => {
      throw new Error('Not streamed');
    },
  };
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: () => Promise.resolve(),
        acquireConnection: () => Promise.resolve(connection),
        beginTransaction: () => Promise.resolve(),
        commitTransaction: () => Promise.resolve(),
        rollbackTransaction: () => Promise.resolve(),
        releaseConnection: () => Promise.resolve(),
        destroy: () => Promise.resolve(),
      }),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, statements };
};

/** What a search by vector for `rows` rows sets, with `extension` (pgvector at `version`) */
const settingsOf = async (extension: string, version: string, rows: number, options?: { exact?: boolean }) => {
  // the extension and pgvector's version are read once in a process: a module of its own for each
  vitest.resetModules();
  vitest.stubEnv('DB_VECTOR_EXTENSION', extension);
  try {
    const { setVectorSearch } = await import('src/repositories/database.repository.js');
    const { db, statements } = recordingDatabase(version);
    await setVectorSearch(db, VectorIndex.Clip, rows, options);
    return statements.filter((statement) => statement.startsWith('set'));
  } finally {
    vitest.unstubAllEnvs();
  }
};

describe('settings of a search by vector', () => {
  it('should scan the index of pgvector 0.8 on until the search has its rows, with as many candidates', async () => {
    await expect(settingsOf('pgvector', '0.8.1', 251)).resolves.toEqual([
      'set local hnsw.iterative_scan = relaxed_order',
      'set local hnsw.ef_search = 251',
    ]);
    // 100 to 1000
    await expect(settingsOf('pgvector', '0.8.0', 11)).resolves.toContain('set local hnsw.ef_search = 100');
    await expect(settingsOf('pgvector', '0.8.0', 5001)).resolves.toContain('set local hnsw.ef_search = 1000');
  });

  it('should compare every vector for smart search before pgvector 0.8, and keep the index for others', async () => {
    await expect(settingsOf('pgvector', '0.6.0', 251, { exact: true })).resolves.toEqual([
      'set local enable_indexscan = off',
    ]);
    await expect(settingsOf('pgvector', '0.7.4', 64)).resolves.toEqual(['set local hnsw.ef_search = 100']);
  });

  it('should set the probes of VectorChord', async () => {
    await expect(settingsOf('vectorchord', '', 251, { exact: true })).resolves.toEqual([
      'set local vchordrq.probes = 1',
    ]);
  });
});
