import type { AudienceProfile } from '../../../../src/qa/content/contract';
import { buildContentMap } from '../../../../src/qa/content/contentMap';
import { evaluate } from '../../../../src/qa/content/evaluate';
import { readPage } from '../../../../src/qa/content/pageReader';

export async function reviewPage(document: Document, audience: AudienceProfile) {
  const map = await buildContentMap(readPage(document));
  return { viewport: map.viewport, content: await evaluate(map, audience) };
}
