import type { CoverageRow, CoverageStatus, CoverageView } from '../../../qa/discovery/map';

const WORDS: Record<CoverageStatus, string> = {
  covered: 'opened', sampled: 'like opened ones', excluded: 'left out', inaccessible: 'not reachable', untested: 'not opened',
};
const ORDER = Object.keys(WORDS) as CoverageStatus[];
const counted = (c: CoverageRow['counts']) => ORDER.filter((s) => c[s]).map((s) => `${c[s]} ${WORDS[s]}`).join(', ');
const wrap = { overflowWrap: 'anywhere' } as const;

/** What a site map found (#348). The addresses are text: nothing here opens a page. */
export function SiteMapView({ map }: { map: CoverageView }) {
  const roles = new Set(map.rows.map((r) => r.role)).size > 1;
  return (
    <div className="small" data-testid="site-map">
      <div>Pages: {counted(map.totals) || 'none yet'}.</div>
      {map.stopped && <div>It ended early. {map.stopped}</div>}
      {map.unknownChanged.length > 0 && <div role="alert">Not on the map: {map.unknownChanged.join(', ')}</div>}
      {map.critical.length > 0 && (
        <details open>
          <summary>Critical routes ({map.critical.length})</summary>
          <ul>{map.critical.map((c) => <li key={c.route} style={wrap}>{c.route}: {c.status === 'not found' ? 'not found' : WORDS[c.status]}{c.reason && `. ${c.reason}`}</li>)}</ul>
        </details>
      )}
      {map.problems.length > 0 && (
        <details open>
          <summary>Links that do not arrive ({map.problems.length})</summary>
          <ul className="memory-list">
            {map.problems.map((p) => (
              <li key={p.url} className="memory-record" style={wrap}>
                <span>{p.url}</span>
                <span>{p.reason}</span>
                {p.from.length > 0 && <span className="muted">Linked from {p.from.map((f) => `${f.page}${f.text && ` ("${f.text}")`}`).join(', ')}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <details>
        <summary>Routes ({map.rows.length})</summary>
        <ul className="memory-list">
          {map.rows.map((r) => (
            <li key={`${r.role} ${r.route}`} className="memory-record" style={wrap}>
              <strong>{r.route}{roles && ` (${r.role || 'no role'})`}</strong>
              <span>{counted(r.counts)}{r.locales.length > 0 && `. Languages: ${r.locales.join(', ')}`}{r.layouts > 1 && `. ${r.layouts} different layouts`}</span>
              {r.reasons.map((x) => <span key={`${x.status} ${x.reason}`} className="muted">{x.pages} {WORDS[x.status]}: {x.reason}</span>)}
              {r.states.length > 0 && <span className="muted">Seen, not opened: {r.states.join('; ')}</span>}
            </li>
          ))}
        </ul>
      </details>
      {map.external.length > 0 && <details><summary>Links to other sites ({map.external.length})</summary><ul>{map.external.map((e) => <li key={e.site} style={wrap}>{e.site}: on {e.pages} pages</li>)}</ul></details>}
      {map.notKept > 0 && <div className="muted">{map.notKept} links were not kept: hidden from visitors, past a limit, or with private data in the address.</div>}
    </div>
  );
}
