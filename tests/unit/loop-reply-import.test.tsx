import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ReplyImportCard } from '../../src/ui/components/loop/ReplyImportCard';
import { exactLoop, waveReply } from '../integration/exactHarness';

it('keeps pasted text local, invalidates preview on edit, and only submits the reviewed original', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const h = await exactLoop();
  const view = await h.engine.view(h.id);
  view.importPoolRevision = h.rp.revision;
  const send = vi.fn().mockResolvedValue(undefined);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ReplyImportCard view={view} busy={false} act={send} />));
    const input = host.querySelector('textarea')!;
    const paste = (s: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, s);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const preview = () => act(() => host.querySelector('button')!.click());
    const reply = waveReply(1, h.rp.researchers.map(r => r.id));
    await paste(reply);
    await preview();
    expect(host.querySelectorAll('pre')).toHaveLength(8);
    await paste('Incomplete');
    expect(host.querySelectorAll('pre')).toHaveLength(0);
    await preview();
    expect(host.querySelector('[role=alert]')).toBeTruthy();
    expect(host.querySelectorAll('button')).toHaveLength(1);
    await paste(reply);
    await preview();
    expect(send).not.toHaveBeenCalled();
    await act(async () => host.querySelectorAll('button')[1]!.click());
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'loopImportReply', id: h.id,
      input: { expectedUpdatedAt: view.project.updatedAt, registryRevision: h.rp.revision, reply } });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('binds eight local fields to saved IDs, blocks partial inputs, and clears review on mode changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const h = await exactLoop();
  const view = await h.engine.view(h.id);
  view.importPoolRevision = h.rp.revision;
  const send = vi.fn().mockResolvedValue(undefined);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ReplyImportCard view={view} busy={false} act={send} />));
    const toggle = () => act(() => host.querySelector('input')!.click());
    await toggle();
    const fields = host.querySelectorAll('textarea');
    expect(fields).toHaveLength(8);
    const assignments = h.rp.researchers.map((r, i) => ({
      researcher_id: r.id, prompt: '  Task ' + i + '\n\n    Keep this.  ',
    }));
    const preview = () => host.querySelector('button')!;
    for (const [i, field] of fields.entries()) {
      expect(preview().disabled).toBe(true);
      expect(field.parentElement!.textContent).toContain(assignments[i]!.researcher_id);
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, assignments[i]!.prompt);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await act(() => preview().click());
    expect([...host.querySelectorAll('pre')].map(p => p.textContent)).toEqual(assignments.map(x => x.prompt));
    await toggle();
    await toggle();
    expect(host.querySelectorAll('button')).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    await act(() => preview().click());
    await act(async () => host.querySelectorAll('button')[1]!.click());
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'loopImportReply', id: h.id,
      input: { expectedUpdatedAt: view.project.updatedAt, registryRevision: h.rp.revision, reply: JSON.stringify({ assignments }) } });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
