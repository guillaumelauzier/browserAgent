import { useBackground, type PageId } from '../hooks/useBackground';

const TABS: { id: PageId; label: string }[] = [
  { id: 'control', label: 'Control' },
  { id: 'inspector', label: 'Inspector' },
  { id: 'timeline', label: 'Timeline' },
];

/** Sub-navigation of the Browser tab (manual control tools). */
export function BrowserTabs() {
  const { page, setPage } = useBackground();
  return (
    <div className="segmented" role="tablist" aria-label="Browser tools">
      {TABS.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={page === t.id} className={page === t.id ? 'active' : ''} onClick={() => setPage(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}
