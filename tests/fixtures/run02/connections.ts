/**
 * RUN-02 (#373) connections export and expected results. Synthetic data only.
 *
 * The expected tables were written by hand from the acceptance text of #358:
 * one disposition per input row, blank cells only, nothing inferred. Never
 * derive them from the export or from `src/crm`.
 */

export const WORKSHEET_HEADERS = ['CRM ID', 'Name', 'URL', 'Email Address', 'Phone', 'Company', 'Notes', 'Source'];
const url = (slug: string) => `https://www.linkedin.com/in/run02-${slug}`;

/** The worksheet before the import. The contact in row 6 is deleted from the CRM, and row 6 cleared, before the import. */
export const WORKSHEET_BEFORE: readonly (readonly string[])[] = [
  ['', 'Ana Example', url('ana'), '', '', 'Owner Company', 'owner note', ''],
  ['', 'Ben Example', url('ben'), 'ben@example.test', '', 'Example Labs', '', ''],
  ['X-7', 'Cleo Example', url('cleo'), '', '', '', '', ''],
  ['', 'Dan Example', url('dan'), '', '', 'Example Works', '', ''],
  ['', 'Eve Example', url('eve'), '', '', '', '', ''],
];
export const DELETED_ROW = 6;

/** Localized headers, notes above them, a BOM, CRLF line ends, semicolons. */
export const EXPORT = '\uFEFF' + [
  'Remarques :',
  '"Certaines adresses manquent, par exemple ""masquées""."',
  '',
  'Identifiant CRM;Prénom;Nom;URL;Adresse e-mail;Entreprise',
  `;Ana;Example;${url('ana')}/?trk=synthetic;ana@example.test;Export Company`,
  `;Ben;Example;${url('ben')};other@example.test;Example Labs`,
  `;Zoé;"Söbre; ""Zed""";${url('zo%C3%A9')};;"Example\r\nTwo Lines"`,
  `;Zoé;Söbre;${url('zoé')};zoe@example.test;`,
  `X-7;Cleo;Example;${url('other-cleo')};;`,
  `;Dan;Example;${url('other-dan')};;Example Works`,
  `;Eve;Example;${url('eve')};eve@example.test;`,
  ';No;Link;;nolink@example.test;',
  ';Bad;Link;https://www.linkedin.com/company/example;;',
  `;"Open;Quote;${url('open')};;`,
  `;Fay;Example;${url('fay')};not-an-address;=1+1`,
  '',
].join('\r\n');

/**
 * Known gap: the last row has the CRM ID of Cleo and the profile of Ben, two
 * different worksheet contacts, so it should be a question for the owner.
 */
export const HIDDEN_CONFLICT = ['CRM ID;Name;URL', `;Ben Example;${url('ben')}`, `X-7;Ben Example;${url('ben')}`].join('\n');

/** Input rows in file order: what each one is, and why. */
export const EXPECTED_ROWS: readonly (readonly [string, string, string?])[] = [
  ['Ana', 'update'],
  ['Ben', 'unchanged'],
  ['Zoé', 'new'],
  ['Zoé again', 'duplicate'],
  ['Cleo, CRM ID with another profile', 'ambiguous', 'keys_conflict_in_worksheet'],
  ['Dan, other profile', 'ambiguous', 'same_name'],
  ['Eve, deleted by the owner', 'excluded', 'excluded_by_owner'],
  ['No link', 'rejected', 'no_identity'],
  ['Company link', 'rejected', 'invalid_profile_url'],
  ['Open quote', 'rejected', 'unterminated_quote'],
  ['Fay', 'new'],
];

/** The worksheet after the import, every cell of every row. */
export const WORKSHEET_AFTER: readonly (readonly string[])[] = [
  ['', 'Ana Example', url('ana'), 'ana@example.test', '', 'Owner Company', 'owner note', ''],
  ['', 'Ben Example', url('ben'), 'ben@example.test', '', 'Example Labs', '', ''],
  ['X-7', 'Cleo Example', url('cleo'), '', '', '', '', ''],
  ['', 'Dan Example', url('dan'), '', '', 'Example Works', '', ''],
  ['', 'Zoé Söbre; "Zed"', url('zo%C3%A9'), '', '', 'Example Two Lines', '', 'connections export 2026-11-30'],
  ['', 'Fay Example', url('fay'), '', '', '=1+1', '', 'connections export 2026-11-30'],
];
