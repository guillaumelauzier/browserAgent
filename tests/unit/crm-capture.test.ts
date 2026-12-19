import { describe, expect, it } from 'vitest';
import { clampRetention, normalizeEmail, normalizePhone, normalizeWebsite, purgeExpired, suggestFromPaste, validateCapture, type CaptureInput } from '../../src/crm/capture';

const NOW = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;
const base: CaptureInput = { contactId: 'crm:c-1', fields: {}, source: 'manual_entry', lawfulBasis: 'legitimate_interest', ownerConfirmed: true };

describe('field validation (#72)', () => {
  it('emails', () => {
    expect(normalizeEmail(' Ada@Example.TEST ')).toBe('Ada@example.test');
    expect(normalizeEmail('mailto:ada@example.test')).toBe('ada@example.test');
    for (const bad of ['ada', 'ada@', '@example.test', 'ada@example', 'a b@example.test', 'ada@exa_mple.test', `${'a'.repeat(65)}@example.test`]) expect(normalizeEmail(bad)).toBeUndefined();
  });

  it('phones', () => {
    expect(normalizePhone('+33 1 23 45 67 89')).toBe('+33 1 23 45 67 89');
    expect(normalizePhone('tel:(555) 010-0199 ext 12')).toBe('(555) 010-0199 ext. 12');
    for (const bad of ['12345', '+1 555 +2', 'call me', '1'.repeat(16), '555-0100; DROP']) expect(normalizePhone(bad)).toBeUndefined();
  });

  it('websites', () => {
    expect(normalizeWebsite('example.test/about')).toBe('https://example.test/about');
    expect(normalizeWebsite('http://example.test#x')).toBe('http://example.test/');
    for (const bad of ['javascript:alert(1)', 'ftp://example.test', 'https://u:p@example.test', 'localhost', '']) expect(normalizeWebsite(bad)).toBeUndefined();
  });
});

describe('validateCapture (#72)', () => {
  it('normalizes allowed fields, leaves unknown values blank and records provenance and expiry', () => {
    const r = validateCapture(
      { ...base, source: 'manual_paste', fields: { name: '  Ada\u200b  Example ', company: 'Example Analytics', email: 'ADA@EXAMPLE.TEST', phone: '', website: undefined, role: '   ' } },
      { now: NOW, retention: { days: 30 } },
    );
    expect(r).toEqual({
      ok: true,
      capture: {
        contactId: 'crm:c-1',
        fields: { name: 'Ada Example', company: 'Example Analytics', email: 'ADA@example.test' },
        provenance: { source: 'manual_paste', capturedOn: '2026-12-01', lawfulBasis: 'legitimate_interest', ownerConfirmed: true },
        capturedAt: NOW,
        expiresAt: NOW + 30 * DAY,
      },
    });
  });

  it('minimization: fields outside the allowed list are refused', () => {
    const r = validateCapture({ ...base, fields: { name: 'Ada', birthday: '1990-01-01', homeAddress: '1 Example St' } }, { now: NOW, retention: { days: 30 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.field)).toEqual(['birthday', 'homeAddress']);
  });

  it('requires a recorded processing basis and the owner confirmation', () => {
    const r = validateCapture({ ...base, lawfulBasis: undefined, ownerConfirmed: false, fields: { email: 'bad' } }, { now: NOW, retention: { days: 30 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.field).sort()).toEqual(['email', 'lawfulBasis', 'ownerConfirmed']);
  });

  it('rejects non-text and oversized values', () => {
    const r = validateCapture({ ...base, fields: { name: 42, company: 'x'.repeat(201) } }, { now: NOW, retention: { days: 30 } });
    expect(r.ok).toBe(false);
  });
});

describe('retention (#72)', () => {
  it('clamps the policy and purges expired captures', () => {
    expect(clampRetention({ days: 0 })).toEqual({ days: 1 });
    expect(clampRetention({ days: 99_999 })).toEqual({ days: 3650 });
    expect(clampRetention({ days: Number.NaN })).toEqual({ days: 90 });
    const caps = [
      { id: 'a', expiresAt: NOW - 1 },
      { id: 'b', expiresAt: NOW },
      { id: 'c', expiresAt: NOW + 1 },
    ];
    const r = purgeExpired(caps, NOW);
    expect(r.kept.map((x) => x.id)).toEqual(['c']);
    expect(r.purged.map((x) => x.id)).toEqual(['a', 'b']);
  });
});

describe('suggestFromPaste (#72)', () => {
  it('offers emails, phones and websites from text the owner pasted, never LinkedIn links', () => {
    const s = suggestFromPaste('Contact\nada@example.test\nPhone +33 1 23 45 67 89 (Work)\nWebsite example-analytics.test/team\nProfile linkedin.com/in/ada-example');
    expect(s.emails).toEqual(['ada@example.test']);
    expect(s.phones).toEqual(['+33 1 23 45 67 89']);
    expect(s.websites).toEqual(['https://example-analytics.test/team']);
  });

  it('does not suggest dates, times or year ranges as phone numbers', () => {
    const s = suggestFromPaste('Connected 2026-12-19\nBirthday 19/12/2026 14:30\nAt Example Labs 2019 - 2023\nUpdated 2026.12.01\nPhone +33 1 23 45 67 89\nMobile 555 010 0000');
    expect(s.phones).toEqual(['+33 1 23 45 67 89', '555 010 0000']);
    expect(suggestFromPaste('Member since 2026-12-19').phones).toEqual([]);
    expect(suggestFromPaste('12/19/2026').phones).toEqual([]);
    // Real numbers with dots or dashes are still offered.
    expect(suggestFromPaste('Tel 06.12.34.56.78').phones).toEqual(['06.12.34.56.78']);
    expect(suggestFromPaste('Tel 555-010-0000').phones).toEqual(['555-010-0000']);
  });
});
