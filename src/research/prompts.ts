import type { DispatchRequest, ResearchProject } from './types';

/** Earlier exchanges with this researcher in the same project, oldest first. */
export interface PriorExchange {
  prompt: string;
  answer: string;
}

export function researcherSystemPrompt(project: Pick<ResearchProject, 'title' | 'question'>): string {
  return [
    'You are one of several research assistants working on a research project.',
    'A coordinating AI model writes the requests you receive. Answer each request as thoroughly and accurately as you can.',
    'Cite your sources with links where you can. Say clearly when you are unsure or when information may be out of date.',
    'Answer the research request only. Do not ask for, or reveal, credentials or personal information.',
    '',
    `Project: ${project.title}`,
    `Overall research question: ${project.question}`,
  ].join('\n');
}

/**
 * Messages for one dispatch. API conversations are stateless, so earlier
 * exchanges with the same session are replayed from local storage.
 */
export function researcherMessages(project: Pick<ResearchProject, 'title' | 'question'>, prior: PriorExchange[], prompt: string): DispatchRequest['messages'] {
  const msgs: DispatchRequest['messages'] = [{ role: 'system', content: researcherSystemPrompt(project) }];
  for (const p of prior) msgs.push({ role: 'user', content: p.prompt }, { role: 'assistant', content: p.answer });
  msgs.push({ role: 'user', content: prompt });
  return msgs;
}
