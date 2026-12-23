/** Accessibility checks (#351), built as qa-a11y.js and injected only when a check runs. Defines one object in the isolated world; no listener. */
import { createPageApi, type PageApi } from '../../src/qa/a11y/page';

(globalThis as unknown as { __biaQaA11y?: PageApi }).__biaQaA11y = createPageApi(document);
