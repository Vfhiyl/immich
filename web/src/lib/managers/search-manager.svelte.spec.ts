import { searchManager } from '#lib/managers/search-manager.svelte.ts';

describe('SearchManager', () => {
  beforeEach(() => {
    localStorage.clear();
    searchManager.reset();
  });

  it('defaults to a search in every way', () => {
    expect(searchManager.filter.queryType).toBe('all');
  });

  it('reads and writes the text of a search in every way', () => {
    searchManager.setQuery({ all: 'kite' });
    expect(searchManager.filter).toMatchObject({ query: 'kite', queryType: 'all' });

    searchManager.setQuery({ query: 'kite' });
    expect(searchManager.filter).toMatchObject({ query: 'kite', queryType: 'smart' });
  });

  it('remembers the selected query type', () => {
    searchManager.setQueryType('metadata');
    expect(searchManager.filter.queryType).toBe('metadata');

    searchManager.reset();
    expect(searchManager.filter.queryType).toBe('metadata');
  });

  it('overrides a previously stored query type', () => {
    localStorage.setItem('searchQueryType', 'metadata');
    searchManager.reset();

    searchManager.setQueryType('smart');
    searchManager.reset();
    expect(searchManager.filter.queryType).toBe('smart');
  });

  it('ignores an invalid stored query type', () => {
    localStorage.setItem('searchQueryType', 'invalid');
    searchManager.reset();
    expect(searchManager.filter.queryType).toBe('all');
  });
});
