import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import {
  DEFAULT_MASTER_TEMPLATE,
  MemoryPromptStore,
  PromptLibrary,
  parsePromptScope,
  promptPins,
  sha256Hex,
  type PromptActivation,
  type PromptCreateResult,
  type PromptLibraryView,
  type PromptVersion,
} from '../../src/research/orchestration/promptLibrary';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { PromptVersionTable, shortDigest } from '../../src/ui/components/loop/PromptLibraryEditor';
import { T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

// Synthetic templates only: no real prompts, conversation links or Drive IDs.
const TPL_A = 'Synthetic coordinator brief A.\n{{roster}}\n{{protocol.example}}';
const TPL_B = 'Synthetic coordinator brief B for {{project.name}}.\n{{roster}}\n{{protocol.example}}';
const TPL_C = 'Synthetic coordinator brief C.\n{{roster}}\n{{protocol.example}}\nWave: {{wave.current}}';

async function setup() {
  const registry = new MemoryRegistryStore();
  const project = await registry.save(fixtureProject({ id: 'prj-a', perplexity: 1, gemini: 1, tag: 'a' }), null);
  const store = new MemoryPromptStore();
  let t = T0;
  const d: OrchestrationDeps = { registry, loops: new MemoryLoopRepository(), prompts: new PromptLibrary(store), now: () => t++ };
  const call = <T,>(req: Parameters<typeof routeOrchestration>[0]) => routeOrchestration(req, d) as Promise<T>;
  const create = async (scope: string, template: string, note?: string) => {
    const r = await call<PromptCreateResult>({ type: 'orchPromptCreate', scope, template, ...(note && { note }) });
    if (!r.ok) throw new Error(r.problems.join('; '));
    return r.version;
  };
  return { d, store, registry, project, call, create };
}

describe('master prompt routes (#30)', () => {
  it('lists an empty library with the built-in default and the placeholders', async () => {
    const { call } = await setup();
    const v = await call<PromptLibraryView>({ type: 'orchPromptList' });
    expect(v.global).toEqual({ scope: 'global', versions: [], activationHistory: [] });
    expect(v.project).toBeUndefined();
    expect(v.defaultTemplate).toBe(DEFAULT_MASTER_TEMPLATE);
    expect(v.placeholders.filter((p) => p.required).map((p) => p.name)).toEqual(['roster', 'protocol.example']);
  });

  it('creates new immutable versions, activates and rolls back without changing history', async () => {
    const { call, create, store } = await setup();
    const v1 = await create('global', TPL_A, 'first');
    const v2 = await create('global', TPL_B);
    expect(v1).toMatchObject({ id: 'global#1', version: 1, digest: await sha256Hex(TPL_A), note: 'first' });
    expect(v2).toMatchObject({ id: 'global#2', parentId: 'global#1' });

    await call<PromptActivation>({ type: 'orchPromptActivate', scope: 'global', versionId: v1.id });
    await call<PromptActivation>({ type: 'orchPromptActivate', scope: 'global', versionId: v2.id });
    // Activating an older version is recorded as a rollback.
    const back = await call<PromptActivation>({ type: 'orchPromptActivate', scope: 'global', versionId: v1.id });
    expect(back.activeVersionId).toBe(v1.id);
    expect(back.history.map((h) => h.reason)).toEqual(['activate', 'activate', 'rollback']);
    // The rollback route returns to the previously active version.
    const rolled = await call<PromptActivation>({ type: 'orchPromptRollback', scope: 'global' });
    expect(rolled.activeVersionId).toBe(v2.id);

    const view = await call<PromptLibraryView>({ type: 'orchPromptList' });
    expect(view.global.activeVersionId).toBe(v2.id);
    expect(view.global.versions.map((v) => [v.id, v.template, v.digest])).toEqual([
      [v1.id, TPL_A, v1.digest],
      [v2.id, TPL_B, v2.digest],
    ]);
    expect(view.global.activationHistory).toHaveLength(4);
    // Stored records are the originals.
    expect(await store.getVersion(v1.id)).toEqual(v1);
  });

  it('keeps per-project overrides separate and lists pins of coordinator generations', async () => {
    const { call, create, registry, project } = await setup();
    const g1 = await create('global', TPL_A);
    const o1 = await create(`project:${project.id}`, TPL_C);
    expect(o1.id).toBe(`project:${project.id}#1`);
    await call({ type: 'orchPromptActivate', scope: `project:${project.id}`, versionId: o1.id });

    // A coordinator generation pinned to the override keeps its reference after a newer version is activated.
    const pinned = structuredClone(project);
    pinned.coordinator.active.promptVersionId = o1.id;
    await registry.save(pinned, project.revision);
    const o2 = await create(`project:${project.id}`, TPL_B);
    await call({ type: 'orchPromptActivate', scope: `project:${project.id}`, versionId: o2.id });

    const view = await call<PromptLibraryView>({ type: 'orchPromptList', projectId: project.id });
    expect(view.global.versions.map((v) => v.id)).toEqual([g1.id]);
    expect(view.project!.versions.map((v) => v.id)).toEqual([o1.id, o2.id]);
    expect(view.project!.activeVersionId).toBe(o2.id);
    expect(view.pins).toEqual([{ versionId: o1.id, projectId: project.id, projectName: project.name, generation: 1, state: 'active' }]);
    expect(view.project!.versions[0]!.template).toBe(TPL_C);
    expect((await registry.get(project.id))!.coordinator.active.promptVersionId).toBe(o1.id);
  });

  it('rejects invalid templates without creating a version', async () => {
    const { call } = await setup();
    for (const [template, re] of [
      ['', /empty/],
      ['{{roster}} only', /must include \{\{protocol.example\}\}/],
      ['{{roster}} {{protocol.example}} {{secret.token}}', /Unknown placeholder/],
      ['{{roster}} {{protocol.example}} {{ project.name }', /Unbalanced/],
      [`{{roster}} {{protocol.example}} ${chatgptUrl('tpl')}`, /must not contain conversation or Google Drive links/],
      ['{{roster}}{{protocol.example}}' + 'x'.repeat(200_000), /longer than/],
    ] as const) {
      const r = await call<PromptCreateResult>({ type: 'orchPromptCreate', scope: 'global', template });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problems.join(' ')).toMatch(re);
      expect(await call<string[]>({ type: 'orchPromptValidate', template })).not.toEqual([]);
    }
    expect(await call<string[]>({ type: 'orchPromptValidate', template: TPL_A })).toEqual([]);
    expect(await call<string[]>({ type: 'orchPromptValidate', template: 42 as never })).toEqual(['The master prompt must be text.']);
    expect((await call<PromptCreateResult>({ type: 'orchPromptCreate', scope: 'global', template: null as never })).ok).toBe(false);
    expect((await call<PromptLibraryView>({ type: 'orchPromptList' })).global.versions).toEqual([]);
  });

  it('refuses unknown scopes, foreign versions, empty rollbacks and a missing library', async () => {
    const { call, create, d } = await setup();
    const g1 = await create('global', TPL_A);
    for (const scope of ['project:prj-missing', 'project:', 'Global', 'active:global', '']) {
      await expect(call({ type: 'orchPromptCreate', scope, template: TPL_A })).rejects.toThrow(/Unknown master prompt scope/);
      await expect(call({ type: 'orchPromptActivate', scope, versionId: g1.id })).rejects.toThrow(/Unknown master prompt scope/);
    }
    await expect(call({ type: 'orchPromptActivate', scope: 'project:prj-a', versionId: g1.id })).rejects.toThrow(/does not belong/);
    await expect(call({ type: 'orchPromptActivate', scope: 'global', versionId: 'global#99' })).rejects.toThrow(/does not belong/);
    await expect(call({ type: 'orchPromptRollback', scope: 'global' })).rejects.toThrow(/Nothing to roll back/);
    await call({ type: 'orchPromptActivate', scope: 'global', versionId: g1.id });
    await expect(call({ type: 'orchPromptRollback', scope: 'global' })).rejects.toThrow(/only one version/);
    await expect(call({ type: 'orchPromptList', projectId: 'prj-missing' })).rejects.toThrow(/No such project/);
    await expect(routeOrchestration({ type: 'orchPromptList' }, { ...d, prompts: undefined } as never)).rejects.toThrow(/not available/);
  });

  it('a tampered stored version cannot be activated', async () => {
    const { call, create, store } = await setup();
    const v1 = await create('global', TPL_A);
    store.records.set(v1.id, { ...v1, template: TPL_A + ' changed' });
    await expect(call({ type: 'orchPromptActivate', scope: 'global', versionId: v1.id })).rejects.toThrow(/altered/);
  });
});

describe('prompt scope and pins (#30)', () => {
  it('parses only global and stored project scopes', () => {
    expect(parsePromptScope('global', [])).toBe('global');
    expect(parsePromptScope('project:prj-a', ['prj-a'])).toBe('project:prj-a');
    expect(parsePromptScope('project:prj-b', ['prj-a'])).toBeUndefined();
    expect(parsePromptScope(7, ['prj-a'])).toBeUndefined();
  });

  it('lists active and archived generation pins only for the given versions', () => {
    const p = fixtureProject({ id: 'prj-p', perplexity: 1, gemini: 0, tag: 'p' });
    p.coordinator.archived = [{ generation: 1, conversationUrl: chatgptUrl('p-old'), state: 'archived', promptVersionId: 'global#1', activatedAt: T0, archivedAt: T0 + 1 }];
    p.coordinator.active = { ...p.coordinator.active, generation: 2, promptVersionId: 'global#2' };
    expect(promptPins([p], new Set(['global#1']))).toEqual([{ versionId: 'global#1', projectId: 'prj-p', projectName: p.name, generation: 1, state: 'archived' }]);
    expect(promptPins([p], new Set(['global#1', 'global#2'])).map((x) => x.generation)).toEqual([2, 1]);
  });
});

describe('PromptVersionTable (#30)', () => {
  const version = (n: number, template: string, digest: string): PromptVersion => ({ kind: 'version', id: `global#${n}`, scope: 'global', version: n, schema: 1, template, digest, createdAt: T0 + n });

  it('shows short digests, the active marker, pins and a rollback action for older versions', () => {
    const v1 = version(1, TPL_A, 'a'.repeat(64));
    const v2 = version(2, TPL_B, 'b'.repeat(64));
    const html = renderToStaticMarkup(
      <PromptVersionTable
        scope={{ scope: 'global', versions: [v1, v2], activeVersionId: v2.id, activationHistory: [] }}
        pins={[{ versionId: v1.id, projectId: 'prj-a', projectName: 'Synthetic project', generation: 1, state: 'archived' }]}
        onActivate={() => undefined}
        onView={() => undefined}
      />,
    );
    expect(shortDigest(v1.digest)).toBe('aaaaaaaaaaaa');
    expect(html).toContain('>aaaaaaaaaaaa<');
    expect(html).not.toContain('>' + 'a'.repeat(64) + '<');
    expect(html).toContain('Active');
    expect(html).toContain('Pinned: Synthetic project gen 1');
    expect(html).toContain('Roll back to this');
    // The active version has no activate button; templates are not rendered in the table.
    expect(html.match(/Roll back to this|>Activate</g)).toHaveLength(1);
    expect(html).not.toContain('Synthetic coordinator brief');
  });
});
