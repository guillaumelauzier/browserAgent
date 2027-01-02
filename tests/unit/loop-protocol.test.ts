import { describe, expect, it } from 'vitest';
import { checkLoopConversationUrl, conversationIdentity, matchesChatWritePage, parseDriveFileId, parseDriveFolder, sameConversation } from '../../src/research/loop/identity';
import { agentPrompt, initPrompt, markerFor, parseCoordinatorReply, parseInitReply, parsePublicationReport, type DelegationContext } from '../../src/research/loop/protocol';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';

const COORD = 'https://chatgpt.com/g/g-p-abc123def/c/6751aa00-1111-2222-3333-444455556666';
const PPLX = 'https://www.perplexity.ai/search/defi-risk-AbCdEf123';
const GEM = 'https://gemini.google.com/app/1a2b3c4d5e6f';
const FOLDER = '1FolderIdAbCdEfGhIjKl';

describe('conversation identity (7.1)', () => {
  it('identifies existing conversations and refuses new-chat pages', () => {
    expect(conversationIdentity(COORD)).toEqual({ platform: 'chatgpt', key: 'g:g-p-abc123def/c:6751aa00-1111-2222-3333-444455556666' });
    expect(conversationIdentity('https://chatgpt.com/c/6751aa00-1111')?.key).toBe('c:6751aa00-1111');
    expect(conversationIdentity(PPLX)?.platform).toBe('perplexity');
    expect(conversationIdentity('https://gemini.google.com/u/1/app/1a2b3c4d5e6f')?.key).toBe('u1:app:1a2b3c4d5e6f');
    for (const bad of ['https://chatgpt.com/', 'https://chatgpt.com/g/g-p-abc123def/project', 'https://www.perplexity.ai/', 'https://gemini.google.com/app', 'http://chatgpt.com/c/6751aa00-1111', 'https://evil.example/c/6751aa00-1111']) {
      expect(conversationIdentity(bad)).toBeUndefined();
    }
  });

  it('treats a redirect to another chat, account or project as a different session', () => {
    expect(sameConversation(GEM, 'https://gemini.google.com/app/1a2b3c4d5e6f?hl=en')).toBe(true);
    expect(sameConversation(GEM, 'https://gemini.google.com/u/1/app/1a2b3c4d5e6f')).toBe(false);
    expect(sameConversation(COORD, 'https://chatgpt.com/c/6751aa00-1111-2222-3333-444455556666')).toBe(false);
    expect(sameConversation(COORD, 'https://chatgpt.com/')).toBe(false);
  });

  it('accepts persistent Perplexity session URLs without equating them to search threads', () => {
    const url = 'https://www.perplexity.ai/session/12345678-fixture';
    expect(conversationIdentity(url)).toEqual({ platform: 'perplexity', key: 'session:12345678-fixture' });
    expect(sameConversation(url, url + '?fixture=1')).toBe(true);
    expect(sameConversation(url, url.replace('/session/', '/search/'))).toBe(false);
    expect(conversationIdentity(url.replace('www.perplexity.ai', 'evil.example'))).toBeUndefined();
  });

  it('validates configured URLs per platform', () => {
    expect(checkLoopConversationUrl('perplexity', `${PPLX}#x`)).toEqual({ url: PPLX });
    expect('error' in checkLoopConversationUrl('perplexity', GEM)).toBe(true);
    expect('error' in checkLoopConversationUrl('chatgpt', 'https://chatgpt.com/')).toBe(true);
  });

  it('binds coordinator writes to the saved conversation or the approved plain new-chat page', () => {
    const newChat = 'https://chatgpt.com/';
    expect(matchesChatWritePage('chatgpt', COORD + '#latest', COORD)).toBe(true);
    expect(matchesChatWritePage('chatgpt', newChat, newChat)).toBe(true);
    expect(matchesChatWritePage('chatgpt', COORD, newChat)).toBe(false);
    expect(matchesChatWritePage('chatgpt', newChat, COORD)).toBe(false);
    expect(matchesChatWritePage('chatgpt', 'https://chat.openai.com/', newChat)).toBe(false);
    expect(matchesChatWritePage('chatgpt', 'https://chatgpt.com/auth/login', 'https://chatgpt.com/auth/login')).toBe(false);
    expect(matchesChatWritePage('gemini', newChat, newChat)).toBe(false);
  });

  it('parses Drive folder and file ids without fetching anything', () => {
    expect(parseDriveFolder(`https://drive.google.com/drive/u/0/folders/${FOLDER}`)).toBe(FOLDER);
    expect(parseDriveFolder(FOLDER)).toBe(FOLDER);
    expect(parseDriveFolder('https://evil.example/drive/folders/1FolderIdAbCdEfGhIjKl')).toBeUndefined();
    expect(parseDriveFileId('https://docs.google.com/document/d/1DocIdAbCdEfGhIjKlMn/edit')).toBe('1DocIdAbCdEfGhIjKlMn');
    expect(parseDriveFileId('https://drive.google.com/open?id=1DocIdAbCdEfGhIjKlMn')).toBe('1DocIdAbCdEfGhIjKlMn');
  });
});

describe('initialisation protocol (7.1)', () => {
  const config = buildConfig(undefined, { projectName: 'DeFi Scoring', coordinatorUrl: COORD, perplexity: { url: PPLX }, driveFolder: FOLDER });

  it('the setup prompt carries the marker and the URLs the user fixed', () => {
    const text = initPrompt(config, markerFor('k'));
    expect(text).toContain(markerFor('k'));
    expect(text).toContain(`Perplexity conversation (fixed, use exactly): ${PPLX}`);
    expect(text).toContain('research_config');
    expect(text).toContain('"Next"');
    expect(text).not.toContain('Gemini conversation (fixed');
  });

  it('extracts the configuration and validates every URL', () => {
    const reply = 'Sure!\n```json\n' + JSON.stringify({ type: 'research_config', project: 'DeFi Scoring', description: 'Scoring DeFi risk', perplexity_url: PPLX, gemini_url: GEM, drive_folder: `https://drive.google.com/drive/folders/${FOLDER}`, agent_roles: { perplexity: 'Market', gemini: 'Tech' }, document_format: 'Google Doc', completion_criteria: '3 rounds', objectives: ['a'], deliverables: ['b'] }) + '\n```';
    const r = parseInitReply(reply);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config).toMatchObject({ projectName: 'DeFi Scoring', perplexityUrl: PPLX, geminiUrl: GEM, driveFolderId: FOLDER, roles: { perplexity: 'Market', gemini: 'Tech' }, documentFormat: 'Google Doc', completionCriteria: '3 rounds' });
    expect(r.config.workflowInstructions).toContain('Objectives: a');
  });

  it('drops URLs on the wrong site with a warning, and rejects replies without the object', () => {
    const r = parseInitReply(JSON.stringify({ type: 'research_config', perplexity_url: 'https://evil.example/search/x', gemini_url: 'https://chatgpt.com/' }));
    expect(r.ok && r.config.perplexityUrl).toBeFalsy();
    expect(r.warnings.length).toBe(2);
    expect(parseInitReply('I will help you with that research!').ok).toBe(false);
  });
});

describe('delegation parsing (7.2)', () => {
  const config = buildConfig(undefined, { projectName: 'P', coordinatorUrl: COORD, perplexity: { url: PPLX }, gemini: { url: GEM }, driveFolder: FOLDER });
  const ctx: DelegationContext = { config, usedResearchIds: [], lastRound: 0 };
  const delegation = (over: Record<string, unknown> = {}, assignments?: unknown[]) =>
    '```json\n' +
    JSON.stringify({
      type: 'research_delegation',
      project: 'P',
      research_id: 'DFS-001',
      round: 1,
      assignments: assignments ?? [
        { agent: 'perplexity', session_url: 'USER_CONFIGURED_URL', objective: 'Market', prompt: 'Research the DeFi market.', deliverables: ['Market analysis'], drive_folder: 'PROJECT_FOLDER', expected_file: 'DFS-001-Perplexity-Research' },
        { agent: 'gemini', session_url: GEM, objective: 'Tech', prompt: 'Research the architecture.', deliverables: ['Architecture'], expected_file: 'DFS-001-Gemini-Research' },
      ],
      completion: false,
      ...over,
    }) +
    '\n```';

  it('extracts different prompts for each agent with every required field', () => {
    const r = parseCoordinatorReply(delegation(), ctx);
    expect(r.kind).toBe('delegation');
    if (r.kind !== 'delegation') return;
    expect(r.assignments).toHaveLength(2);
    expect(r.assignments[0]).toEqual({ agent: 'perplexity', researchId: 'DFS-001', round: 1, objective: 'Market', prompt: 'Research the DeFi market.', deliverables: ['Market analysis'], driveFolderId: FOLDER, expectedFile: 'DFS-001-Perplexity-Research', completionRequirements: [] });
    expect(r.assignments[1]!.prompt).toBe('Research the architecture.');
  });

  it('allows several assignments for one agent, but not two with the same file', () => {
    const two = [
      { agent: 'gemini', prompt: 'A', expected_file: 'DFS-001-Gemini-A' },
      { agent: 'gemini', prompt: 'B', expected_file: 'DFS-001-Gemini-B' },
    ];
    const r = parseCoordinatorReply(delegation({}, two), ctx);
    expect(r.kind === 'delegation' && r.assignments.map((a) => a.expectedFile)).toEqual(['DFS-001-Gemini-A', 'DFS-001-Gemini-B']);
    const dup = parseCoordinatorReply(delegation({}, [two[0], { ...two[1], expected_file: 'DFS-001-Gemini-A' }]), ctx);
    expect(dup.kind).toBe('invalid');
  });

  it('refuses another conversation or folder instead of following it (19)', () => {
    const other = parseCoordinatorReply(delegation({}, [{ agent: 'perplexity', session_url: 'https://www.perplexity.ai/search/other-thread-123', prompt: 'x' }]), ctx);
    expect(other.kind === 'invalid' && other.error).toMatch(/not the configured one/);
    const folder = parseCoordinatorReply(delegation({}, [{ agent: 'gemini', drive_folder: 'https://drive.google.com/drive/folders/1OtherFolderAbCdEfGh', prompt: 'x' }]), ctx);
    expect(folder.kind === 'invalid' && folder.error).toMatch(/Drive folder/);
  });

  it('rejects malformed replies: no JSON, bad round, reused research id, unknown agent (19)', () => {
    expect(parseCoordinatorReply('Here are some thoughts about DeFi.', ctx).kind).toBe('invalid');
    expect(parseCoordinatorReply(delegation({ round: 'one' }), ctx).kind).toBe('invalid');
    expect(parseCoordinatorReply(delegation(), { ...ctx, lastRound: 1 }).kind).toBe('invalid');
    expect(parseCoordinatorReply(delegation(), { ...ctx, usedResearchIds: ['dfs-001'] }).kind).toBe('invalid');
    expect(parseCoordinatorReply(delegation({}, [{ agent: 'grok', prompt: 'x' }]), ctx).kind).toBe('invalid');
    expect(parseCoordinatorReply(delegation() + '\n' + delegation(), ctx).kind).toBe('invalid');
  });

  it('never reads instructions outside the schema', () => {
    const r = parseCoordinatorReply(delegation({ run: 'rm -rf /', open_url: 'https://evil.example' }), ctx);
    expect(r.kind).toBe('delegation');
    expect(r.warnings.join(' ')).toMatch(/Ignored field\(s\): run, open_url/);
  });

  it('skips assignments for a disabled agent', () => {
    const cfg = buildConfig(config, { projectName: 'P', coordinatorUrl: COORD, gemini: { enabled: false } });
    const r = parseCoordinatorReply(delegation(), { ...ctx, config: cfg });
    expect(r.kind === 'delegation' && r.assignments.map((a) => a.agent)).toEqual(['perplexity']);
  });

  it('detects completion, and flags completion that also carries assignments (16, I)', () => {
    const done = parseCoordinatorReply(JSON.stringify({ type: 'research_complete', project: 'P', completion: true, final_summary: 'Done', final_deliverables: ['https://docs.google.com/document/d/1DocIdAbCdEfGhIjKlMn/edit'] }), ctx);
    expect(done).toMatchObject({ kind: 'complete', summary: 'Done', deliverables: ['https://docs.google.com/document/d/1DocIdAbCdEfGhIjKlMn/edit'] });
    const both = parseCoordinatorReply(delegation({ completion: true }), ctx);
    expect(both.kind === 'invalid' && both.error).toMatch(/complete but also gave new assignments/);
  });

  it('falls back to the human-readable format', () => {
    const text = ['Research ID: DFS-002', 'Round: 2', '', '## Perplexity', 'Objective: Competitors', 'Expected file: DFS-002-Perplexity-Research', 'Prompt:', 'List the competitors.', 'With sources.', '', '## Gemini', 'Objective: Risks', 'Prompt:', 'Analyse the risks.'].join('\n');
    const r = parseCoordinatorReply(text, ctx);
    expect(r.kind).toBe('delegation');
    if (r.kind !== 'delegation') return;
    expect(r.source).toBe('text');
    expect(r.assignments.map((a) => [a.agent, a.prompt, a.expectedFile])).toEqual([
      ['perplexity', 'List the competitors.\nWith sources.', 'DFS-002-Perplexity-Research'],
      ['gemini', 'Analyse the risks.', 'DFS-002-Gemini-Research'],
    ]);
    expect(parseCoordinatorReply('RESEARCH COMPLETE\nAll done.', ctx)).toMatchObject({ kind: 'complete', summary: 'All done.' });
  });
});

describe('agent prompts and publication reports (7.3, 7.5)', () => {
  it('wraps the coordinator prompt with the marker, folder, file name and report format', () => {
    const text = agentPrompt({ agent: 'gemini', researchId: 'DFS-001', round: 1, prompt: 'Research X.', deliverables: ['Doc'], driveFolderId: FOLDER, expectedFile: 'DFS-001-Gemini-Research', completionRequirements: [] }, 'bia-0123456789ab');
    expect(text.split('\n')[0]).toBe('[Research task DFS-001 · round 1 · Gemini · ref bia-0123456789ab]');
    expect(text).toContain('Research X.');
    expect(text).toContain(`named exactly "DFS-001-Gemini-Research" in this folder: https://drive.google.com/drive/folders/${FOLDER}`);
    expect(text).toContain('"type":"publication_report"');
  });

  it('reads the filled-in report (the last block) and ignores the template', () => {
    const reply = 'Template: ```json\n{"type":"publication_report","research_id":"DFS-001","drive_url":"https://docs.google.com/document/d/…","file_id":"…"}\n```\nDone.\n```json\n{"type":"publication_report","research_id":"DFS-001","agent":"Gemini","document_title":"DFS-001-Gemini-Research","drive_url":"https://docs.google.com/document/d/1DocIdAbCdEfGhIjKlMn/edit","file_id":"1DocIdAbCdEfGhIjKlMn","status":"published"}\n```';
    expect(parsePublicationReport(reply)).toEqual({ researchId: 'DFS-001', agent: 'gemini', title: 'DFS-001-Gemini-Research', url: 'https://docs.google.com/document/d/1DocIdAbCdEfGhIjKlMn/edit', fileId: '1DocIdAbCdEfGhIjKlMn', status: 'published' });
  });

  it('falls back to a single Docs link, and finds nothing in a plain claim (G)', () => {
    expect(parsePublicationReport('Uploaded: https://docs.google.com/document/d/1DocIdAbCdEfGhIjKlMn/edit')).toMatchObject({ fileId: '1DocIdAbCdEfGhIjKlMn', status: 'unstructured' });
    expect(parsePublicationReport('I uploaded the document to your Drive.')).toBeUndefined();
  });

  it('markers are stable per key and distinct across keys', () => {
    expect(markerFor('a')).toBe(markerFor('a'));
    expect(markerFor('a')).not.toBe(markerFor('b'));
    expect(markerFor('a')).toMatch(/^bia-[0-9a-f]{12}$/);
  });
});

describe('loop configuration (7.1)', () => {
  it('validates and remembers who set each URL', () => {
    const c = buildConfig(undefined, { projectName: '  DeFi   Scoring ', coordinatorUrl: COORD, perplexity: { url: PPLX }, driveFolder: `https://drive.google.com/drive/folders/${FOLDER}` });
    expect(c.projectName).toBe('DeFi Scoring');
    expect(c.agents.perplexity).toMatchObject({ url: PPLX, urlSource: 'user', enabled: true });
    expect(c.agents.gemini.url).toBeUndefined();
    expect(c.driveFolderId).toBe(FOLDER);
    expect(() => buildConfig(undefined, { projectName: 'P', coordinatorUrl: 'https://chatgpt.com/' })).toThrow(/existing ChatGPT conversation/);
    expect(() => buildConfig(undefined, { projectName: 'P', coordinatorUrl: COORD, gemini: { url: PPLX } })).toThrow(/Gemini/);
    expect(() => buildConfig(undefined, { projectName: 'P', coordinatorUrl: COORD, perplexity: { enabled: false }, gemini: { enabled: false } })).toThrow(/at least one/);
  });
});
