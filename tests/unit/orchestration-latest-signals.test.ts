/**
 * Milestone 03 latest-response signals, wording level (#33, #34): text-level
 * confirmation requests and interruption notices (notices.ts). Synthetic
 * wording approximating the public UIs; not live-verified.
 */
import { describe, expect, it } from 'vitest';
import { CHAT_SIGNAL_BOUNDS, findConfirmationRequest, findInterruption } from '../../src/research/orchestration/adapters/notices';

const REPORT = [
  '## Findings',
  'The market grew 12% year over year. Should regulators require stress tests for every lender? Analysts disagree.',
  'Key sources are listed below.',
].join('\n\n');

describe('text-level confirmation requests', () => {
  const positives: [string, string, string[]][] = [
    ['explicit yes/no after an operation', `${REPORT}\n\nI will create a Google Doc named "SYN-001-Perplexity-Research" in the folder "Synthetic Folder" with 12 rows.\n\nShall I create it? (yes/no)`, ['yes', 'no']],
    ['would you like me to create the Google Doc', `${REPORT}\n\nWould you like me to create the Google Doc "SYN-001-Report" in your Drive folder "Synthetic Folder" now?`, ['Yes', 'No']],
    ['reply yes to confirm', 'The spreadsheet "SYN-002-Evidence" will get 40 rows.\n\nReply "yes" to confirm.', ['Yes', 'No']],
    ['shall I proceed', 'I am ready to write the evidence log to the register tab. Shall I proceed?', ['Yes', 'No']],
    ['please confirm before', 'Please confirm before I upload the file report.docx to Drive.', ['Yes', 'No']],
    ['do you want me to go ahead', 'This will overwrite the existing sheet. Do you want me to go ahead?', ['Yes', 'No']],
    ['French', 'Voulez-vous que je crée le document Google « SYN-003 » dans le dossier « Synthétique » ? (oui/non)', ['oui', 'non']],
    ['French, no format', 'Souhaitez-vous que je crée le fichier dans le dossier partagé ?', ['Oui', 'Non']],
    ['German', 'Soll ich das Dokument „SYN-004“ im Ordner „Synthetisch“ erstellen?', ['Ja', 'Nein']],
    ['German, explicit', 'Soll ich fortfahren? (ja/nein)', ['ja', 'nein']],
    ['Spanish', '¿Quieres que cree el documento «SYN-005» en la carpeta «Sintética»?', ['Sí', 'No']],
    ['Spanish, explicit', 'Responde «sí» para confirmar.', ['Sí', 'No']],
    ['y/n format', 'Create SYN-006.xlsx in the project folder? [y/n]', ['y', 'n']],
  ];
  for (const [name, reply, options] of positives) {
    it(`asks: ${name}`, () => {
      const c = findConfirmationRequest(reply);
      expect(c, name).toBeDefined();
      expect(c!.options).toEqual(options);
      expect(c!.text.length).toBeLessThanOrEqual(CHAT_SIGNAL_BOUNDS.confirmationChars);
    });
  }

  const negatives: [string, string][] = [
    ['an optional offer', `${REPORT}\n\nLet me know if you'd like more detail.`],
    ['a polite offer to continue', `${REPORT}\n\nLet me know if you would like me to continue with the next section.`],
    ['an "if you would like" offer', `${REPORT}\n\nIf you would like me to proceed with a deeper dive, just say so.`],
    ['an extra deliverable offered "as well"', `${REPORT}\n\nWould you like me to also create a spreadsheet version of these findings?`],
    ['an extra table offer about files', `${REPORT}\n\nWould you like me to generate a comparison table for these files?`],
    ['a research report that merely contains questions', REPORT],
    ['a report that ends with an open research question', `${REPORT}\n\nOpen question: should the company create a new document retention policy?`],
    ['a reader instruction', `${REPORT}\n\nPlease confirm the figures with the official filings.`],
    ['a yes/no mentioned in passing', `${REPORT}\n\nThe survey used yes/no answers for every lender.`],
    ['a quoted question', `${REPORT}\n\n> Shall I proceed? (yes/no)`],
    ['a question in code', `${REPORT}\n\n\`\`\`\nShall I proceed? (yes/no)\n\`\`\``],
    ['a confirmation earlier in the reply, not at its end', 'Shall I proceed? (yes/no)\n\nYes — proceeding as planned.\n\nThe document was created and contains 12 rows of findings for the register.'],
    ['French offer', `${REPORT}\n\nN'hésitez pas si vous souhaitez plus de détails.`],
    ['German offer', `${REPORT}\n\nSag Bescheid, falls du mehr Details möchtest.`],
    ['Spanish offer', `${REPORT}\n\nAvísame si quieres más detalles.`],
    ['empty', ''],
  ];
  for (const [name, reply] of negatives) {
    it(`does not ask: ${name}`, () => {
      expect(findConfirmationRequest(reply), name).toBeUndefined();
    });
  }

  it('bounds the decision text to its tail, starting at a paragraph', () => {
    const long = `${'Background paragraph with findings. '.repeat(30)}\n\n`.repeat(5) + 'Shall I create the Google Doc now? (yes/no)';
    const c = findConfirmationRequest(long)!;
    expect(c.text.length).toBeLessThanOrEqual(CHAT_SIGNAL_BOUNDS.confirmationChars);
    expect(c.text.endsWith('(yes/no)')).toBe(true);
  });
});

describe('interruption notices', () => {
  it.each([
    ['Partial answer…\n\nYou stopped this response'],
    ['Partial answer\nResponse stopped.'],
    ['Generation interrupted'],
    ['Réponse interrompue'],
    ['Vous avez interrompu cette réponse'],
    ['Antwort wurde abgebrochen'],
    ['Has detenido esta respuesta'],
  ])('finds %j', (text) => {
    expect(findInterruption(text)).toBeDefined();
  });

  it.each([
    ['A report on why the response was stopped by regulators in 2024 and what followed.'],
    ['Users sometimes see "You stopped this response" in chat apps.\n\nThis section explains why.'],
    ['Generation stopped being the bottleneck after 2020, according to the survey.'],
    [''],
  ])('ignores %j', (text) => {
    expect(findInterruption(text)).toBeUndefined();
  });
});
