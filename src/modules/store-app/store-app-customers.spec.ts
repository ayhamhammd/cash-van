import { isWalkInNumber, phoneDigits, STORE_WALKIN_NUMBER, walkInNumber, worthCreating } from './store-app-customers.service';

describe('store-app customers (§10–§11)', () => {
  it('compares Jordan phones however they were typed', () => {
    for (const p of ['+962 79 999 9901', '00962799999901', '962799999901', '0799999901', '799999901', '079-999-9901']) {
      expect(phoneDigits(p)).toBe('799999901');
    }
  });

  it('keeps nothing for an empty phone', () => {
    expect(phoneDigits(null)).toBe('');
    expect(phoneDigits('  ')).toBe('');
  });

  it('gives every salesman his own walk-in customer number', () => {
    expect(STORE_WALKIN_NUMBER).toBe('STORE-APP');
    expect(walkInNumber('202')).toBe('STORE-APP-202');
    expect(walkInNumber(' R 7/1 ')).toBe('STORE-APP-R71');
  });

  it('knows a walk-in customer (cash only) from a real one', () => {
    expect(isWalkInNumber('STORE-APP')).toBe(true);
    expect(isWalkInNumber('STORE-APP-202')).toBe(true);
    expect(isWalkInNumber('CUST-000104')).toBe(false);
    expect(isWalkInNumber('STORE-APPLE')).toBe(false);
    expect(isWalkInNumber(null)).toBe(false);
  });

  it('suggests creating an app customer after enough orders or enough spent', () => {
    const rule = { orders: 3, total: 100 };
    expect(worthCreating({ orders: 2, total: 40 }, rule)).toBe(false);
    expect(worthCreating({ orders: 3, total: 10 }, rule)).toBe(true);
    expect(worthCreating({ orders: 1, total: 100 }, rule)).toBe(true);
    // a rule at 0 is off
    expect(worthCreating({ orders: 9, total: 0 }, { orders: 0, total: 100 })).toBe(false);
    expect(worthCreating({ orders: 0, total: 999 }, { orders: 3, total: 0 })).toBe(false);
  });
});
