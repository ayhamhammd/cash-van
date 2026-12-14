import { decideSalesmanSync, normalizeSalesmanCode } from './customer-salesman-sync';

/**
 * A customer linked to a salesman in the ERP must reach VanFlow, and a link made
 * in VanFlow must not be wiped by the pull that brings the ERP's in.
 *
 * VanFlow → ERP already worked; the pull ignored `salesmanCode` entirely, so a
 * link made in the ERP never arrived and the office did it twice. These pin the
 * rules that let the pull take ERP CHANGES without trusting ERP STATE — which,
 * on one client, would have cleared 1,102 VanFlow assignments the ERP had never
 * been told about.
 */
const reps = new Set(['101', '102', '203']);
const base = {
  seenBefore: true,
  lastSeen: '101' as string | null,
  localCode: '101' as string | null,
  pushInFlight: false,
  repExists: (code: string) => reps.has(code),
};

describe('decideSalesmanSync', () => {
  describe('the ERP changed the salesman', () => {
    it('moves the customer to the salesman the ERP chose', () => {
      expect(decideSalesmanSync({ ...base, erpCode: '102' })).toEqual({ kind: 'apply', code: '102' });
    });

    it('clears the salesman when the ERP cleared it', () => {
      expect(decideSalesmanSync({ ...base, erpCode: null })).toEqual({ kind: 'apply', code: null });
    });
  });

  describe('nothing came from the ERP', () => {
    it('keeps a VanFlow change the ERP has not caught up with', () => {
      // VanFlow moved 101 → 203; the ERP still reports 101, as last time. That
      // is not news from the ERP, and taking it would undo the move.
      expect(decideSalesmanSync({ ...base, localCode: '203', erpCode: '101' }))
        .toEqual({ kind: 'keep', record: true });
    });

    it('records agreement', () => {
      expect(decideSalesmanSync({ ...base, erpCode: '101' })).toEqual({ kind: 'keep', record: true });
    });
  });

  describe('a VanFlow change is still on its way to the ERP', () => {
    it('does not overwrite it, even when the ERP reports something new', () => {
      // The race that lost edits: pull between a VanFlow change and its delivery
      // puts the old salesman back, and the push then sends that old one too.
      const d = decideSalesmanSync({ ...base, localCode: '203', erpCode: '102', pushInFlight: true });
      expect(d).toEqual({ kind: 'keep', record: false });
    });

    it('does not record what the ERP said, so the next pull re-decides after delivery', () => {
      const d = decideSalesmanSync({ ...base, localCode: '203', erpCode: '101', pushInFlight: true });
      expect(d).toEqual({ kind: 'keep', record: false });
    });
  });

  describe('the first pull, with nothing remembered', () => {
    const first = { ...base, seenBefore: false, lastSeen: null };

    it('takes the ERP salesman for a customer VanFlow has none for', () => {
      expect(decideSalesmanSync({ ...first, localCode: null, erpCode: '203' }))
        .toEqual({ kind: 'apply', code: '203' });
    });

    it('does NOT clear a VanFlow salesman the ERP was never told about — it sends it', () => {
      // The thousand-customer wipe this whole design exists to prevent.
      expect(decideSalesmanSync({ ...first, localCode: '101', erpCode: null })).toEqual({ kind: 'push' });
    });

    it('keeps VanFlow when the two disagree, and sends it', () => {
      expect(decideSalesmanSync({ ...first, localCode: '101', erpCode: '102' })).toEqual({ kind: 'push' });
    });

    it('records agreement', () => {
      expect(decideSalesmanSync({ ...first, localCode: '101', erpCode: '101' }))
        .toEqual({ kind: 'keep', record: true });
    });
  });

  describe('an ERP that cannot say', () => {
    it('touches nothing when the field is absent — absent is not "nobody"', () => {
      expect(decideSalesmanSync({ ...base, erpCode: undefined })).toEqual({ kind: 'ignore' });
      expect(decideSalesmanSync({ ...base, seenBefore: false, erpCode: undefined })).toEqual({ kind: 'ignore' });
    });

    it('leaves the customer alone when the ERP names a salesman VanFlow has no rep for', () => {
      expect(decideSalesmanSync({ ...base, erpCode: '999' })).toEqual({ kind: 'unknownRep', code: '999' });
      expect(decideSalesmanSync({ ...base, seenBefore: false, localCode: null, erpCode: '999' }))
        .toEqual({ kind: 'unknownRep', code: '999' });
    });
  });

  it('compares codes trimmed and case-insensitively, as the ERP does', () => {
    expect(normalizeSalesmanCode('  s-01 ')).toBe('S-01');
    expect(normalizeSalesmanCode('')).toBeNull();
    expect(normalizeSalesmanCode(null)).toBeNull();
    expect(decideSalesmanSync({ ...base, localCode: 's-01', lastSeen: 'S-01', erpCode: ' S-01' }))
      .toEqual({ kind: 'keep', record: true });
  });
});
