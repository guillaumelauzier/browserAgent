/**
 * Synthetic Perplexity thread pages (Milestone 03, #33).
 *
 * Synthetic, approximating the public UI; NOT live-verified. Every title,
 * filename, folder, ID and link below is invented (example.test hosts,
 * SYN-* IDs); none comes from a real conversation, project or Drive.
 */

export const PPLX_FOLDER_ID = '1SyntheticFolderAbCdEf';

const header = (mode = 'Research', model = 'Synthetic Model') => `
  <header>
    <span data-testid="thread-title">Synthetic thread title</span>
    <button aria-label="Choose a model">${model}</button>
    <div role="radiogroup" aria-label="Search mode">
      <button role="radio" aria-checked="${mode === 'Search'}">Search</button>
      <button role="radio" aria-checked="${mode === 'Research'}">Research</button>
      <button role="radio" aria-checked="${mode === 'Labs'}">Labs</button>
    </div>
  </header>`;

/** The "Ask a follow-up" composer, identified by its accessible name only (no #ask-input). */
export const followUpComposer = (contentEditable = false) =>
  contentEditable
    ? `<div contenteditable="true" role="textbox" aria-label="Ask a follow-up"></div><button aria-label="Submit">→</button>`
    : `<textarea aria-label="Ask a follow-up" placeholder="Ask a follow-up"></textarea><button aria-label="Submit">→</button>`;

const olderEntry = `
  <div data-testid="thread-entry">
    <div data-testid="user-query">Synthetic first question</div>
    <div data-testid="sources"><a href="https://old.example.test/a" title="Old source">1</a></div>
    <div id="markdown-content-0"><div class="prose">Older synthetic answer.</div></div>
    <div data-testid="related-questions"><button>Old related question</button></div>
    <div data-testid="confirmation-request">Create Google Doc "SYN-OLD" in folder "Old"? <button>Yes</button><button>No</button></div>
  </div>`;

/** A finished answer with sources above it and related questions under it. */
export function pplxAnswerPage(opts: { mode?: string; model?: string; latest?: string; contentEditable?: boolean } = {}): string {
  return `${header(opts.mode, opts.model)}
  <main>
    ${olderEntry}
    <div data-testid="thread-entry">
      <div data-testid="user-query">Synthetic second question</div>
      <div data-testid="sources-list">
        <a href="https://src.example.test/one" title="Synthetic source one">1</a>
        <a href="https://src.example.test/two" title="Synthetic source two">2</a>
        <a href="javascript:void(0)">bad</a>
      </div>
      ${
        opts.latest ??
        `<div id="markdown-content-1"><div class="prose">Synthetic findings with a <a href="https://ref.example.test/r">reference</a>.</div></div>
      <div data-testid="related-questions"><button>Synthetic related A</button><div role="button">Synthetic related B</div></div>`
      }
    </div>
  </main>
  ${followUpComposer(opts.contentEditable)}`;
}

/** The latest answer ends with a confirmation card (buttons) asking to create a Google Doc. */
export const confirmationCard = (text = `Shall I create the Google Doc "SYN-001-A1-Report" in the folder https://drive.google.com/drive/folders/${PPLX_FOLDER_ID} for assignment SYN-001-A1?`, buttons = '<button>Yes</button><button>No</button>') => `
  <div id="markdown-content-1"><div class="prose">Synthetic findings are ready.</div>
    <div data-testid="action-confirmation"><p>${text}</p>${buttons}</div>
  </div>
  <div data-testid="related-questions"><button>Yes, and more</button></div>`;

/** A stopped answer. */
export const stoppedAnswer = `
  <div id="markdown-content-1"><div class="prose">Synthetic partial findings</div></div>
  <div data-testid="answer-stopped">You stopped this response</div>`;
