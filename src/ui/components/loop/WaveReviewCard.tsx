import { useState } from 'react';
import type { WaveReview } from '../../../research/loop/waveReview';
import { request } from '../../api/client';
import { Badge, Button, Card } from '../primitives';
import { errText } from '../research/labels';

/**
 * Compares the newest wave's documents when the owner asks (#62). The result
 * stays in this card: it is not stored or sent, and "Next" does not depend on it.
 */
export function WaveReviewCard({ loopId }: { loopId: string }) {
  const [review, setReview] = useState<WaveReview>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();

  const run = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      setReview(await request({ type: 'loopReviewWave', id: loopId }));
    } catch (e) {
      setMessage({ error: true, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(review!.questions.join('\n\n'));
      setMessage({ error: false, text: 'Questions copied.' });
    } catch {
      setMessage({ error: true, text: 'Could not copy to the clipboard.' });
    }
  };

  return (
    <Card
      title="Evidence check"
      actions={
        <Button size="sm" disabled={busy} onClick={() => void run()}>
          {busy ? 'Comparing…' : 'Compare the latest documents'}
        </Button>
      }
    >
      <div data-testid="loop-wave-review">
        <p className="muted small">Reads the verified documents of the latest wave and compares their wording, figures and links on this computer. It shows what to check, not what is true. Nothing is stored or sent.</p>
        {message && (
          <div className={message.error ? 'tl-error' : 'muted'} role={message.error ? 'alert' : 'status'}>
            {message.text}
          </div>
        )}
        {review && (
          <>
            <p>
              Wave {review.round} · {review.documents.filter((d) => d.state === 'read').length} of {review.documents.length} documents read{review.truncated ? ' · only part of the text was compared' : ''}
            </p>
            {review.documents.some((d) => d.note) && (
              <ul>
                {review.documents
                  .filter((d) => d.note)
                  .map((d, i) => (
                    <li key={i}>
                      <Badge tone={d.state === 'read' ? 'neutral' : 'warning'}>{d.state === 'read' ? 'Read' : 'Not read'}</Badge> {d.researcher}: {d.note}
                    </li>
                  ))}
              </ul>
            )}
            {review.counts.length > 0 && (
              <ul>
                {review.counts.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            )}
            {review.openPoints.length > 0 && (
              <details open>
                <summary>Open points</summary>
                <ol>
                  {review.openPoints.map((g, i) => (
                    <li key={i}>{g}</li>
                  ))}
                </ol>
              </details>
            )}
            {review.questions.length > 0 && (
              <details>
                <summary>Suggested follow-up questions ({review.questions.length})</summary>
                <ol>
                  {review.questions.map((q, i) => (
                    <li key={i}>{q}</li>
                  ))}
                </ol>
                <Button size="sm" variant="ghost" onClick={() => void copy()}>
                  Copy questions
                </Button>
              </details>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
