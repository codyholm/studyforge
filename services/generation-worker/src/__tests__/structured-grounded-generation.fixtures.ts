export const disagreeingSearchAndInspectionFixture = {
  search: {
    title: 'Incorrect cached title',
    snippet: 'SEARCH_SNIPPET_FALSE_CLAIM says SQL WHERE sorts rows.',
    url: 'https://example.test/sql',
  },
  inspection: {
    finalUrl: 'https://example.test/sql-reference',
    title: 'SQL filtering reference',
    excerpt: 'INSPECTED_PAGE_TRUE_CLAIM says WHERE filters rows before ordering.',
  },
} as const;
