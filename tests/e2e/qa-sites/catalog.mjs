// What a checker may know about the benchmark sites: where they are and what a user tries to do there.
// Nothing here says which revision has problems, or what they are (docs/QA-BENCHMARK-SITES.md).

/** CSS pixel widths the benchmark is judged at (height 800). */
export const QA_WIDTHS = [320, 390, 768, 1024, 1440];
export const QA_LOCALES = ['en', 'fr'];

/** Pages live at `/{site}/{revision}/{locale}/{page}`; the page '' is the entry page. */
export const QA_SITES = [
  { id: 'kiln', name: 'Kiln Studio', writes: [], kind: '3D editor', revisions: ['4c1', '9e7'], pages: [''], role: 'anonymous',
    journey: 'Add a cube to the scene, see it drawn, then export the model.' },
  { id: 'lumen', name: 'Lumen Rooms', writes: [], kind: 'art gallery', revisions: ['2ab', 'd05'], pages: ['', 'artwork', 'artist', 'visit'], role: 'anonymous',
    journey: 'Open an artwork from the entry page, see the picture, then read about the artist.' },
  { id: 'harbour', name: 'Harbour Post', writes: [], kind: 'media site', revisions: ['71f', 'b38'], pages: ['', 'story', 'plans'], role: 'anonymous',
    journey: 'Switch between sections, see the stories of the chosen section, then open one.' },
  { id: 'ledger', name: 'Ledgerline', writes: ['alert'], kind: 'financial dashboard', revisions: ['5d2', 'e60'], pages: [''], role: 'member',
    journey: 'Sign in, change the budget alert, and find the new value after a reload.' },
  { id: 'commons', name: 'Common Table', writes: ['vote'], kind: 'community decision flow', revisions: ['38a', 'c94'], pages: ['', 'proposal'], role: 'member',
    journey: 'Sign in, open the proposal, vote, and see the vote counted.' },
];
