import { phoneDigits, STORE_WALKIN_NUMBER } from './store-app-customers.service';

describe('store-app customers (§10)', () => {
  it('compares Jordan phones however they were typed', () => {
    for (const p of ['+962 79 999 9901', '00962799999901', '962799999901', '0799999901', '799999901', '079-999-9901']) {
      expect(phoneDigits(p)).toBe('799999901');
    }
  });

  it('keeps nothing for an empty phone', () => {
    expect(phoneDigits(null)).toBe('');
    expect(phoneDigits('  ')).toBe('');
  });

  it('has one fixed number for the shared store customer', () => {
    expect(STORE_WALKIN_NUMBER).toBe('STORE-APP');
  });
});
