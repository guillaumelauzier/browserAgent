/** M03: delivery blockers stated in prose (EN/FR/DE/ES). Synthetic text only. */
import { describe, expect, it } from 'vitest';
import { deliveryBlocker, findDeliveryBlocker } from '../../src/research/orchestration/deliveryBlockers';

describe('findDeliveryBlocker', () => {
  it.each([
    ['en', "I couldn't create the document because the integration is off."],
    ['en', "I don't have access to your Drive folder."],
    ['en', 'Unfortunately, the file could not be saved.'],
    ['en', 'The export failed, so nothing was written.'],
    ['en', 'I was unable to upload the report to Google Drive.'],
    ['en', 'I failed to create the document.'],
    ['en', "I can't access your Google Drive from here."],
    ['fr', "Je n'ai pas pu créer le document dans votre dossier."],
    ['fr', "Je n'ai pas accès à votre Google Drive."],
    ['fr', "Le fichier n'a pas pu être enregistré."],
    ['fr', "L'export a échoué."],
    ['de', 'Ich konnte das Dokument nicht erstellen.'],
    ['de', 'Ich habe keinen Zugriff auf Ihren Google Drive Ordner.'],
    ['de', 'Die Datei konnte nicht gespeichert werden.'],
    ['de', 'Der Export ist fehlgeschlagen.'],
    ['es', 'No pude crear el documento en tu carpeta.'],
    ['es', 'No tengo acceso a tu Google Drive.'],
    ['es', 'El archivo no se pudo guardar.'],
    ['es', 'La exportación falló.'],
  ])('detects a %s blocker: %s', (_lang, text) => {
    const b = findDeliveryBlocker(`Here is my summary.\n\n${text}`);
    expect(b).toBeDefined();
    expect(b!.message).toMatch(/^The researcher reported a delivery problem: ".+"\. Nothing was verified in Google Drive\.$/);
    expect(b!.phrase.length).toBeLessThanOrEqual(160);
  });

  it.each([
    'Here is the report. Everything was published in the folder.',
    'If you could not publish, set "status" to "failed" and say why. Do not report a document that does not exist.',
    'The study found that exports failed in 2019 for several firms.',
    'I created the Google Doc in your folder.',
    '',
  ])('ignores ordinary text: %s', (text) => {
    expect(findDeliveryBlocker(text)).toBeUndefined();
  });

  it('only holds when the reply names no file', () => {
    expect(deliveryBlocker("I couldn't save the file to the folder, so here is a copy elsewhere.", true)).toBeUndefined();
    expect(deliveryBlocker("I couldn't save the file to the folder.", false)).toBeDefined();
  });
});
