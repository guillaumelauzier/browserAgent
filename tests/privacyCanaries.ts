/**
 * Synthetic privacy canaries (#47, #44), assembled at runtime by concatenation
 * so the repository never contains a literal secret or private URL. The ids
 * are random-looking with no synthetic marker, so the privacy scanner and the
 * redaction tests must treat them as real.
 */
export const j = (...parts: string[]) => parts.join('');
export const CANARY_ID = j('q7Zr', 'Kp2Lm', 'W9xTb', 'N4vC');
export const CANARY_LONG = j(CANARY_ID, CANARY_ID, CANARY_ID);
const ID = CANARY_ID;
const LONG = CANARY_LONG;

/** One canary per scanner rule id. */
export const CANARIES: Record<string, string> = {
  'private-key': j('-----BEGIN ', 'PRIVATE KEY', '-----'),
  'github-token': j('gh', 'p_', LONG.slice(0, 36)),
  'google-api-key': j('AI', 'za', LONG.slice(0, 35)),
  'google-oauth-token': j('ya', '29.', LONG.slice(0, 30)),
  'google-oauth-secret': j('GOC', 'SPX-', LONG.slice(0, 28)),
  'aws-access-key': j('AK', 'IA', 'QZ7RKP2LMW9XTBN4'),
  'anthropic-key': j('sk-', 'ant-', 'api03-', LONG.slice(0, 30)),
  'openai-key': j('sk-', 'proj-', LONG.slice(0, 30)),
  'provider-key': j('pp', 'lx-', LONG.slice(0, 30)),
  'bearer-token': j('Bear', 'er ', LONG.slice(0, 32)),
  'chatgpt-conversation': j('https://chat', 'gpt.com/c/', ID),
  'gemini-conversation': j('https://gemini.', 'google.com/app/', ID),
  'perplexity-thread': j('https://www.perplexity', '.ai/search/', 'market-notes-', ID),
  'claude-conversation': j('https://clau', 'de.ai/chat/', ID),
  'grok-conversation': j('https://gr', 'ok.com/c/', ID),
  'deepseek-conversation': j('https://chat.deep', 'seek.com/a/chat/s/', ID),
  'google-doc': j('https://docs.', 'google.com/spreadsheets/d/', LONG.slice(0, 40), '/edit'),
  'google-drive': j('https://drive.', 'google.com/drive/folders/', LONG.slice(0, 30)),
  // CRM and Google shapes (#44 G5).
  'linkedin-profile': j('https://www.linked', 'in.com/in/', 'jane-roe-', '8a1f3c27'),
  'google-oauth-client-id': j('48213', '9757-', LONG.slice(0, 32).toLowerCase(), '.apps.google', 'usercontent.com'),
  'sheets-api-url': j('https://sheets.', 'googleapis.com/v4/spreadsheets/', LONG.slice(0, 40)),
  'chrome-extension-id': j('chrome-', 'extension://', 'mbcdhgkjlnpaobji', 'kmepfhgkdlonbacd'),
  // Owner decision 2026-12-20 (#44): any address outside a reserved example domain.
  email: j('jane.', 'roe', '@', 'northwind-', 'mail', '.com'),
};
