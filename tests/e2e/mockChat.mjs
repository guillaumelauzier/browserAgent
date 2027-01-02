// Mock chat sites and a mock Drive folder for the research-loop e2e test
// (Milestone 7). Nothing here talks to ChatGPT, Perplexity, Gemini or Google:
// three local pages mimic the markup in src/browser/content-side/chat/profiles.ts,
// a scripted coordinator hands out two rounds, and the scripted agents
// "publish" their documents into an in-memory Drive folder that the
// extension's real verifier then reads through the mock Drive API.

export const LOOP_FOLDER = '1E2eLoopFolder0001';
const ORIGIN = `http://127.0.0.1:${Number(process.env.PORT ?? 4173)}`;
export const MOCK_URLS = {
  coordinator: `${ORIGIN}/mock-chat/chatgpt/c/coord-e2e-0001`,
  perplexity: `${ORIGIN}/mock-chat/perplexity/c/pplx-e2e-0001`,
  gemini: `${ORIGIN}/mock-chat/gemini/c/gem-e2e-0001`,
};

const fresh = (scenario = {}) => ({
  scenario: { rounds: 2, replyMs: 1200, claimOnly: {}, ...scenario },
  convs: {},
  files: [],
  claimed: new Set(),
  round: 0,
  log: [],
  answers: [],
});
let state = fresh();

/** Exact mode (P0): the coordinator writes the prompts itself, one labelled copyable block per researcher. */
export const exactPrompt = (n, platform) => `EXACT-E2E wave ${n} for ${platform}: survey the synthetic topic ${n}.\n    Keep this indented line.\n\nDeliver one document.`;
const exactWave = (n) => `Prompts for wave ${n}.\n\n### Perplexity 01\n\`\`\`text\n${exactPrompt(n, 'perplexity')}\n\`\`\`\n\n### Gemini 01\n\`\`\`text\n${exactPrompt(n, 'gemini')}\n\`\`\`\n\nReply Next when both documents are in Drive.`;

/** Exact-mode scenario: the coordinator conversation already holds the owner's request and its first reply. */
function seedExact() {
  if (!state.scenario.exact) return;
  state.round = 1;
  conv('chatgpt', 'coord-e2e-0001').messages.push({ role: 'user', text: 'Owner master prompt (synthetic).', at: Date.now() }, { role: 'assistant', text: exactWave(1), at: Date.now() });
}

const conv = (platform, id) => (state.convs[`${platform}/${id}`] ??= {
  platform, id, due: null,
  messages: state.scenario.rotateResearcherEditors && platform !== 'chatgpt'
    ? [{ role: 'user', text: 'Previous synthetic task' }, { role: 'assistant', text: 'Previous synthetic answer' }] : [],
});

/** Finishes a reply whose time has come (called on every read, so no timers). */
function settle(c) {
  if (!c.due || Date.now() < c.due.at) return;
  const d = c.due;
  c.due = null;
  // Scenario `confirm: { <platform>: '<request with {file} {folder} {id}>' }`: the first task is confirmed before the document is created.
  const ask = state.scenario.confirm?.[c.platform];
  const task = c.messages.at(-1)?.text ?? '';
  const file = task.match(/named exactly "([^"]+)"/)?.[1];
  if (ask && file && !c.asked) {
    c.asked = true;
    const id = task.match(/\[Research task ([^\s·]+)/)?.[1];
    c.messages.push({ role: 'assistant', confirm: true, produce: d.produce, at: Date.now(), text: ask.replace('{file}', file).replace('{folder}', `https://drive.google.com/drive/folders/${LOOP_FOLDER}`).replace('{id}', id) });
    return;
  }
  c.messages.push({ role: 'assistant', text: d.produce(), at: Date.now() });
}

const json = (o) => '```json\n' + JSON.stringify(o, null, 1) + '\n```';

// ---- researcher pool (#42) -------------------------------------------------
// Scenario `pool: { waves, holdRegister? }`: the coordinator reads the roster from
// the extension's own briefing, assigns one task per researcher per wave, and
// integrates the verified receipts into the mock register (the mock Google
// server's spreadsheet). `holdRegister`: it only claims to have done so, until the
// test calls /mock-chat-ctl/integrate.
// Each project (by the ID in the briefing or in a rollover handoff) has its own
// wave count and roster, so two projects can run at once and a successor
// conversation continues its predecessor's waves. Both use the same wave and
// assignment IDs on purpose. Evidence IDs start as the briefing asks;
// `evidence` is a prefix used instead, by every coordinator. `folders`: further Drive folders.
// Rows carry the project ID in a seventh column when the receipts message asks for it.
// `worksheets`: the register worksheet per coordinator conversation (default "Register"). `hold`:
// researcher conversations whose replies wait for POST /mock-chat-ctl/release.

let appendRegisterRows = () => undefined;
/** server.mjs owns the mock spreadsheets; it passes the function that appends rows to one. */
export const setRegisterWriter = (fn) => (appendRegisterRows = fn);

function integrateReceipts() {
  const pending = state.pendingReceipts ?? [];
  state.pendingReceipts = [];
  for (const m of pending) {
    appendRegisterRows(state.scenario.pool.worksheets?.[m.convId] ?? 'Register', m.receipts.flatMap((r) => r.evidence_ids.map((ev) => [ev, r.assignment_id, m.wave_id, r.file_id, 'integrated', new Date().toISOString(), ...(m.projectCell ? [m.projectCell] : [])])));
  }
}

/** The project a coordinator conversation works for; created when the extension first names it there. */
function poolProject(convId, pid) {
  const projects = (state.poolProjects ??= {});
  const byConv = (state.projectByConv ??= {});
  if (pid) byConv[convId] = pid;
  return (projects[byConv[convId]] ??= { pid: byConv[convId], round: 0, roster: [] });
}

function poolCoordinatorReply(text, convId) {
  if (text.includes('research loop setup')) return () => 'Setup.\n' + json({ type: 'research_config', project: 'E2E Pool Research', description: 'A synthetic pool wave' });
  if (text.includes('"verified_receipts"')) {
    const receipt = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```')));
    (state.pendingReceipts ??= []).push({ ...receipt, projectCell: text.match(/has a project_id column, write (\S+) in it/)?.[1], convId });
    return () => {
      if (!state.scenario.pool.holdRegister) integrateReceipts();
      return json({ type: 'coordinator_receipts_ack', project_id: receipt.project_id, wave_id: receipt.wave_id, status: 'integrated' });
    };
  }
  const nonce = text.match(/\[bia nonce (n-[a-z0-9]+)\]/)?.[1];
  if (!nonce) return () => 'Noted.';
  const pid = text.match(/"project_id": "([^"]+)"/)?.[1];
  const project = poolProject(convId, pid);
  // The first "Next" carries the briefing: the project and its researchers, by stable ID.
  if (pid) project.evidence = state.scenario.pool.evidence ?? text.match(/Start every new evidence ID with "([^"]+)"/)?.[1] ?? 'EV-';
  if (pid) project.roster = state.scenario.pool.roster.filter((r) => text.includes(r.id));
  const n = (project.round += 1);
  const head = { protocol: 'bia.assignments/v2', project_id: project.pid, nonce };
  if (n > state.scenario.pool.waves) return () => json({ type: 'research_complete', ...head, final_summary: 'Pool research successfully completed', final_deliverables: [] });
  const wave = `W-${String(n).padStart(3, '0')}`;
  const assignments = project.roster.map((r, i) => ({
    assignment_id: `${wave}-A${i + 1}`,
    agent_id: r.id,
    provider: r.provider,
    objective: `Synthetic objective ${i + 1}`,
    prompt: `Survey synthetic topic ${i + 1} of wave ${n}.`,
    deliverables: ['Doc'],
    expected_file: `${wave}-A${i + 1}-Report`,
    evidence_ids: [`${project.evidence}${n}-${i + 1}`],
    completion_requirements: [],
  }));
  return () => `Wave ${n}.\n` + json({ type: 'research_assignments', ...head, wave_id: wave, wave: n, assignments, completion: false });
}

function poolResearcherReply(platform, convId, text) {
  const assignmentId = text.match(/^\[Assignment (\S+)/)?.[1];
  const file = text.match(/named exactly "([^"]+)"/)?.[1];
  const waveId = text.match(/wave (W-\d+)/)?.[1];
  const report = text.match(/\{"type":"delivery_receipt"[^\n]*\}/)?.[0];
  if (!assignmentId || !file || !report) return () => 'I am not sure what to research.';
  const { agent_id, evidence_ids } = JSON.parse(report);
  const folder = text.match(/drive\.google\.com\/drive\/folders\/([A-Za-z0-9_-]+)/)?.[1];
  return () => {
    const id = `1E2ePoolDoc${String(state.files.length + 1).padStart(6, '0')}AbCd`;
    const now = new Date().toISOString();
    const url = `https://docs.google.com/document/d/${id}/edit`;
    state.files.push({ id, name: file, mimeType: 'application/vnd.google-apps.document', parents: [folder], trashed: false, modifiedTime: now, createdTime: now, webViewLink: url, text: `Report for ${assignmentId}. Evidence ${evidence_ids.join(' ')}. ${`Synthetic findings from ${convId}. `.repeat(20)}`, platform, researchId: waveId });
    return `Findings for ${assignmentId}.\n` + json({ type: 'delivery_receipt', assignment_id: assignmentId, agent_id, wave_id: waveId, document_title: file, drive_url: url, file_id: id, evidence_ids, status: 'published' });
  };
}

function coordinatorReply(text, convId) {
  // Automatic coordinator rollover (#31): the successor echoes the confirmation the handoff asks for.
  const ready = text.match(/\{"type":"coordinator_ready"[^\n]*\}/)?.[0];
  if (ready) {
    if (state.scenario.pool) poolProject(convId, JSON.parse(ready).project_id);
    return () => 'Taking over as coordinator.\n' + json(JSON.parse(ready));
  }
  if (state.scenario.pool) return poolCoordinatorReply(text, convId);
  if (text.includes('research loop setup')) {
    return () =>
      'Here is the project setup.\n' +
      json({
        type: 'research_config',
        project: 'E2E Research',
        description: 'A controlled end-to-end demonstration',
        perplexity_url: MOCK_URLS.perplexity,
        gemini_url: MOCK_URLS.gemini,
        drive_folder: `https://drive.google.com/drive/folders/${LOOP_FOLDER}`,
        agent_roles: { perplexity: 'Market research', gemini: 'Technical research' },
        document_format: 'Google Doc',
        completion_criteria: `${state.scenario.rounds} rounds`,
      });
  }
  // Protocol v2 (#35): "Next" carries a nonce (and, the first time, a briefing naming the project ID).
  const pid = text.match(/"project_id": "([^"]+)"/)?.[1];
  if (pid) state.projectId = pid;
  const nonce = text.match(/\[bia nonce (n-[a-z0-9]+)\]/)?.[1];
  if (nonce) {
    state.round += 1;
    const n = state.round;
    const head = { protocol: 'bia.assignments/v2', project_id: state.projectId, nonce };
    if (n > state.scenario.rounds) return () => json({ type: 'research_complete', ...head, final_summary: 'Research successfully completed', final_deliverables: [] });
    const id = `E2E-${String(n).padStart(3, '0')}`;
    return () =>
      `Round ${n} assignments.\n` +
      json({
        type: 'research_assignments',
        ...head,
        wave_id: id,
        wave: n,
        assignments: [
          { assignment_id: `${id}-A1`, agent_id: 'perplexity', provider: 'perplexity', objective: `Market scan ${n}`, prompt: `Survey the market for round ${n}.`, deliverables: ['Doc'], expected_file: `${id}-Perplexity-Research` },
          { assignment_id: `${id}-A2`, agent_id: 'gemini', provider: 'gemini', objective: `Architecture ${n}`, prompt: `Analyse the architecture for round ${n}.`, deliverables: ['Doc'], expected_file: `${id}-Gemini-Research` },
        ],
        completion: false,
      });
  }
  if (text.trim() === 'Next' && state.scenario.exact) {
    state.round += 1;
    const n = state.round;
    return () => (n > state.scenario.rounds ? 'The research is complete. There are no further prompts.' : exactWave(n));
  }
  if (text.trim() === 'Next') {
    state.round += 1;
    const n = state.round;
    if (n > state.scenario.rounds) {
      return () => json({ type: 'research_complete', project: 'E2E Research', completion: true, final_summary: 'Research successfully completed', final_deliverables: [] });
    }
    const id = `E2E-${String(n).padStart(3, '0')}`;
    return () =>
      `Round ${n} assignments.\n` +
      json({
        type: 'research_delegation',
        project: 'E2E Research',
        research_id: id,
        round: n,
        assignments: [
          { agent: 'perplexity', session_url: 'USER_CONFIGURED_URL', objective: `Market scan ${n}`, prompt: `Survey the market for round ${n}.`, deliverables: ['Doc'], drive_folder: 'PROJECT_FOLDER', expected_file: `${id}-Perplexity-Research` },
          { agent: 'gemini', session_url: 'USER_CONFIGURED_URL', objective: `Architecture ${n}`, prompt: `Analyse the architecture for round ${n}.`, deliverables: ['Doc'], drive_folder: 'PROJECT_FOLDER', expected_file: `${id}-Gemini-Research` },
        ],
        completion: false,
      });
  }
  return () => 'I could not understand that message.';
}

function agentReply(platform, text, convId) {
  if (state.scenario.pool) return poolResearcherReply(platform, convId, text);
  const exact = text.match(/^EXACT-E2E wave (\d+) for (\w+)/);
  if (exact) {
    // Exact mode: the researcher got the coordinator's prompt only; it publishes a document and says so in plain text.
    return () => {
      const id = `1E2eDoc${String(state.files.length + 1).padStart(6, '0')}AbCd`;
      const now = new Date().toISOString();
      state.files.push({ id, name: `Exact ${platform} wave ${exact[1]}`, mimeType: 'application/vnd.google-apps.document', parents: [LOOP_FOLDER], trashed: false, modifiedTime: now, createdTime: now, webViewLink: `https://docs.google.com/document/d/${id}/edit`, text: `Synthetic findings for ${platform}. `.repeat(30), platform, researchId: `X-${exact[1]}` });
      return `Research for wave ${exact[1]} is finished; the document is in Drive.`;
    };
  }
  const researchId = text.match(/\[Research task ([^\s·]+)/)?.[1];
  const assignmentId = text.match(/^\[Research task [^\s·]+ · assignment ([^\s·]+)/)?.[1];
  const file = text.match(/named exactly "([^"]+)"/)?.[1];
  if (!researchId || !file) return () => 'I am not sure what to research.';
  const firstAsk = text.includes('When the research is complete');
  if (firstAsk && state.scenario.claimOnly[platform] && !state.claimed.has(researchId)) {
    state.claimed.add(researchId);
    return () => `Findings for ${researchId}. I uploaded the document "${file}" to your Google Drive.`;
  }
  return () => {
    const id = `1E2eDoc${String(state.files.length + 1).padStart(6, '0')}AbCd`;
    state.files.push({
      id,
      name: file,
      mimeType: 'application/vnd.google-apps.document',
      parents: [LOOP_FOLDER],
      trashed: false,
      modifiedTime: new Date().toISOString(),
      createdTime: new Date().toISOString(),
      webViewLink: `https://docs.google.com/document/d/${id}/edit`,
      text: `Research document ${file}. `.repeat(30),
      platform,
      researchId,
    });
    const url = `https://docs.google.com/document/d/${id}/edit`;
    const report = assignmentId
      ? { type: 'delivery_receipt', assignment_id: assignmentId, agent_id: platform, wave_id: researchId, document_title: file, drive_url: url, file_id: id, evidence_ids: [], status: 'published' }
      : { type: 'publication_report', research_id: researchId, agent: platform, document_title: file, drive_url: url, file_id: id, status: 'published' };
    return `Findings for ${researchId}: three key points.\n${json(report)}`;
  };
}

// ---- pages ---------------------------------------------------------------

const LAYOUT = {
  chatgpt: {
    composer: '<form onsubmit="return false"><div id="prompt-textarea" contenteditable="true" role="textbox" aria-label="Message"></div><button type="button" data-testid="send-button" aria-label="Send prompt">↑</button><button type="button" data-testid="stop-button" aria-label="Stop streaming" hidden>■</button></form>',
    user: (t) => `<div data-message-author-role="user"><div class="msg">${t}</div></div>`,
    assistant: (t) => `<div data-message-author-role="assistant"><div class="markdown msg">${t}</div></div>`,
  },
  perplexity: {
    composer: '<textarea id="ask-input" placeholder="Ask a follow-up"></textarea><button type="button" data-testid="submit-button" aria-label="Submit">→</button><button type="button" data-testid="stop-generating-response-button" aria-label="Stop generating response" hidden>■</button>',
    user: (t) => `<div data-testid="user-query" class="msg">${t}</div>`,
    assistant: (t, i) => `<div id="markdown-content-${i}" class="msg">${t}</div>`,
  },
  // Synthetic, approximating the public Gemini UI (#34, Milestone 03): model picker pill, rich-text composer
  // labelled "Enter a prompt here", Send and Stop in the same slot, and a reply whose text sits in
  // message-content beside "Show drafts" and an icon toolbar (ligature text) that must never be read as the reply.
  gemini: {
    composer: '<bard-mode-switcher><button type="button" data-test-id="bard-mode-menu-button" aria-label="Open mode picker"><span class="logo-pill-label-container"><span>Synthetic Model</span></span><mat-icon aria-hidden="true">keyboard_arrow_down</mat-icon></button></bard-mode-switcher><rich-textarea><div class="ql-editor textarea" contenteditable="true" role="textbox" aria-label="Enter a prompt here" data-placeholder="Ask Gemini"></div></rich-textarea><button type="button" class="send-button" aria-label="Send message"><mat-icon aria-hidden="true">send</mat-icon></button><button type="button" class="send-button stop" aria-label="Stop response" hidden><mat-icon aria-hidden="true">stop</mat-icon></button>',
    user: (t) => `<user-query class="msg">${t}</user-query>`,
    assistant: (t) => `<model-response><button type="button" aria-label="Show drafts">Show drafts</button><message-content class="model-response-text msg"><div class="markdown">${t}</div></message-content><message-actions><button type="button" aria-label="Copy"><mat-icon aria-hidden="true">content_copy</mat-icon></button><button type="button" aria-label="Redo"><mat-icon aria-hidden="true">refresh</mat-icon></button></message-actions></model-response>`,
  },
};

/** `id` null: the new-chat page, which gets its /c/ address with the first message (as ChatGPT assigns one). */
function page(platform, id) {
  const L = LAYOUT[platform];
  const coordinatorLayout = platform === 'chatgpt' ? state.scenario.coordinatorLayout : undefined;
  // Model a provider SPA whose accessible editor is temporarily hidden while
  // the thread hydrates. Synthetic, no real provider identifiers.
  const composerDelay = platform === 'perplexity' ? Number(state.scenario.perplexityComposerDelayMs ?? 0) : 0;
  const composer = composerDelay > 0 ? L.composer.replace('<textarea id="ask-input" placeholder="Ask a follow-up"></textarea>',
    '<form><span id="follow-up-label">Ask a follow-up</span><div id="ask-input" class="composer-editable" contenteditable="true" role="textbox" aria-labelledby="follow-up-label"></div></form>') : L.composer;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Mock ${platform} · ${id ?? 'new chat'}</title>
<style>body{font:14px system-ui;margin:16px}.msg{white-space:pre-wrap;border:1px solid #ccc;margin:6px 0;padding:6px}
[data-message-author-role=user] .msg,[data-testid=user-query],user-query{display:block;background:#eef}model-response{display:block}
#prompt-textarea,.ql-editor,#ask-input{display:block;min-height:40px;width:90%;border:1px solid #888;padding:4px;white-space:pre-wrap}</style></head>
<body><h3>Mock ${platform} ${id ? `conversation ${id}` : 'new chat'} (test fixture)</h3><main><div id="thread"></div><div id="composer"${composerDelay > 0 ? ' data-testid="follow-up-composer" style="visibility:hidden"' : ''}>${composer}</div></main>
<script>
const PLATFORM=${JSON.stringify(platform)};let ID=${JSON.stringify(id)};
const COORDINATOR_LAYOUT=${JSON.stringify(coordinatorLayout)};
if(${composerDelay}>0)setTimeout(()=>document.getElementById('composer').style.visibility='visible',${composerDelay});
const esc=(s)=>s.replace(/[&<>]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;'})[c]);
const T={user:${L.user.toString()},assistant:${L.assistant.toString()}};
let box=document.querySelector('#prompt-textarea,#ask-input,.ql-editor');
const sendBtn=document.querySelector('[data-testid=send-button],[data-testid=submit-button],.send-button');
const stopBtn=document.querySelector('[data-testid=stop-button],[data-testid=stop-generating-response-button],button.stop');
let last='',sending=false;
const rotateResearchers=${!!state.scenario.rotateResearcherEditors}&&PLATFORM!=='chatgpt';
function replaceEditor(){
 const editing=box;
 setTimeout(()=>{
   if(box!==editing)return;
   const next=editing.cloneNode(true);
   if(editing instanceof HTMLTextAreaElement)next.value=editing.value;
   editing.replaceWith(next); box=next;
   box.addEventListener('input',replaceEditor,{once:true});
 },20);
}
if(rotateResearchers)box.addEventListener('input',replaceEditor,{once:true});
const CONFIRM=(t)=>'<div data-testid="confirmation-request"><p>'+t+'</p> <button type="button" data-answer="Yes">Yes</button> <button type="button" data-answer="No">No</button></div>';
document.getElementById('thread').addEventListener('click',async(e)=>{const a=e.target.closest('[data-answer]')?.dataset.answer;if(a)render(await (await fetch('/mock-chat-api/'+PLATFORM+'/'+ID+'?answer='+a,{method:'POST'})).json());});
function render(s){const k=JSON.stringify(s);if(k===last)return;last=k;
 let ai=0;const thread=document.getElementById('thread');
 thread.innerHTML=s.messages.map((m,i)=>{
   const text=esc(m.text);
   if(COORDINATOR_LAYOUT){
     const body=COORDINATOR_LAYOUT==='mixed'&&i<2
       ? T[m.role](text)
       : '<h5 class="sr-only" style="position:absolute;width:1px;height:1px;overflow:hidden">'+(m.role==='user'?'You said:':'ChatGPT said:')+'</h5><div class="msg">'+text+'</div>';
     return '<section data-testid="conversation-turn-'+i+'">'+body+'</section>';
   }
   return m.role==='user'?T.user(text):T.assistant(m.confirm?CONFIRM(text):text,ai++);
 }).join('');
 if(rotateResearchers&&s.generating){
   const status=PLATFORM==='gemini'?'data-test-id="research-in-progress"':'data-testid="research-progress"';
   thread.insertAdjacentHTML('beforeend',T.assistant('A synthetic working draft',ai)+'<div '+status+'>Researching in the background</div>');
 }
 stopBtn.hidden=!s.generating||rotateResearchers;sendBtn.hidden=s.generating;}
async function poll(){if(sending||!ID)return;try{const r=await fetch('/mock-chat-api/'+PLATFORM+'/'+ID);if(!sending)render(await r.json());}catch{}}
function draftText(){
 if(box instanceof HTMLTextAreaElement)return box.value;
 // Chromium's innerText adds layout line breaks inside empty editor blocks.
 // Read the native selected text as the mock provider's plain-text payload.
 const range=document.createRange();range.selectNodeContents(box);
 const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
 const text=selection.toString();selection.removeAllRanges();return text;
}
sendBtn.addEventListener('click',async()=>{
 const text=draftText();
 if(!text.trim())return;
 sending=true;
 if(box instanceof HTMLTextAreaElement)box.value='';else box.textContent='';
 try{if(!ID){const n=await (await fetch('/mock-chat-new/'+PLATFORM,{method:'POST'})).json();ID=n.id;history.replaceState(null,'','/mock-chat/'+PLATFORM+'/c/'+ID);}
 const r=await fetch('/mock-chat-api/'+PLATFORM+'/'+ID,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text})});render(await r.json());}
 finally{sending=false;}
});
poll();setInterval(poll,400);
</script></body></html>`;
}

const view = (c) => {
  settle(c);
  return { messages: c.messages.map(({ role, text, confirm }) => ({ role, text, ...(confirm && { confirm }) })), generating: !!c.due };
};

/** Returns true when it handled the request. */
export function handleMockChat(req, res, url, readJson) {
  const send = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  const p = url.pathname;
  const pageM = p.match(/^\/mock-chat\/(chatgpt|perplexity|gemini)\/c\/([A-Za-z0-9_-]+)$/);
  if (pageM) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(pageM[1], pageM[2]));
    return true;
  }
  if (p === '/mock-chat/chatgpt/new') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('chatgpt', null));
    return true;
  }
  if (p === '/mock-chat-new/chatgpt' && req.method === 'POST') {
    state.newChats = (state.newChats ?? 0) + 1;
    send(200, { id: `coord-auto-${String(state.newChats).padStart(4, '0')}` });
    return true;
  }
  const apiM = p.match(/^\/mock-chat-api\/(chatgpt|perplexity|gemini)\/([A-Za-z0-9_-]+)$/);
  if (apiM) {
    const c = conv(apiM[1], apiM[2]);
    if (url.searchParams.has('answer')) {
      // Provider confirmation (#33): the answer pressed on the page.
      const asked = c.messages.at(-1);
      if (asked?.confirm) {
        state.answers.push({ platform: apiM[1], id: apiM[2], answer: url.searchParams.get('answer'), request: asked.text });
        c.messages.pop();
        c.due = { at: Date.now() + state.scenario.replyMs, produce: asked.produce };
      }
      send(200, view(c));
      return true;
    }
    if (req.method === 'GET') {
      send(200, view(c));
      return true;
    }
    void readJson(req).then(({ text }) => {
      settle(c);
      c.messages.push({ role: 'user', text, at: Date.now() });
      state.log.push({ platform: apiM[1], id: apiM[2], text, at: Date.now() });
      if (!c.due) {
        const produce = apiM[1] === 'chatgpt' ? coordinatorReply(text, apiM[2]) : agentReply(apiM[1], text, apiM[2]);
        const held = state.scenario.pool?.hold?.includes(apiM[2]);
        c.due = { at: held ? Infinity : Date.now() + state.scenario.replyMs, produce };
      }
      send(200, view(c));
    });
    return true;
  }
  if (p === '/mock-chat-ctl/reset') {
    void readJson(req).then((scenario) => {
      state = fresh(scenario);
      seedExact();
      send(200, {});
    });
    return true;
  }
  if (p === '/mock-chat-ctl/integrate') {
    integrateReceipts();
    send(200, {});
    return true;
  }
  if (p === '/mock-chat-ctl/release') {
    // The held researchers finish now, and answer at the usual pace from here on.
    state.scenario.pool.hold = [];
    for (const c of Object.values(state.convs)) if (c.due?.at === Infinity) c.due.at = Date.now();
    send(200, {});
    return true;
  }
  if (p === '/mock-chat-ctl/state') {
    for (const c of Object.values(state.convs)) settle(c);
    send(200, { newChats: state.newChats ?? 0, log: state.log, answers: state.answers, files: state.files.map(({ text, ...f }) => f), convs: Object.keys(state.convs) });
    return true;
  }
  return false;
}

/** The read-only Drive API calls the loop verifier makes. Returns true when it handled the request. */
export function handleLoopDrive(req, res, p, url) {
  if (req.method !== 'GET') return false;
  const send = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  const meta = ({ text, platform, researchId, ...f }) => f;
  if (p === '/drive/v3/files') {
    const q = url.searchParams.get('q') ?? '';
    const m = /^'([^']+)' in parents and trashed = false(?: and modifiedTime > '([^']+)')?$/.exec(q);
    if (!m) return false;
    const after = m[2] ? Date.parse(m[2]) : 0;
    const files = state.files.filter((f) => !f.trashed && f.parents.includes(m[1]) && Date.parse(f.modifiedTime) > after).reverse();
    send(200, { files: files.map(meta) });
    return true;
  }
  const one = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(p);
  if (!one) return false;
  const id = decodeURIComponent(one[1]);
  if ((id === LOOP_FOLDER || state.scenario.pool?.folders?.includes(id)) && !one[2]) {
    send(200, { id, name: 'E2E Research', mimeType: 'application/vnd.google-apps.folder', trashed: false });
    return true;
  }
  const f = state.files.find((x) => x.id === id);
  if (!f) return false;
  if (one[2]) res.writeHead(200, { 'content-type': 'text/plain' }).end(f.text);
  else send(200, meta(f));
  return true;
}
