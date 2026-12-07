import { deliveryPoint } from './store-app.service';

describe('deliveryPoint (§12)', () => {
  it('keeps a real point, rounded to 7 places', () => {
    expect(deliveryPoint(32.0727811234, 36.0879)).toEqual({ deliveryLatitude: '32.0727811', deliveryLongitude: '36.0879000' });
  });

  it('drops a half point, the 0,0 of an unset GPS, and impossible values', () => {
    const none = { deliveryLatitude: null, deliveryLongitude: null };
    expect(deliveryPoint(32.07, undefined)).toEqual(none);
    expect(deliveryPoint(undefined, 36.08)).toEqual(none);
    expect(deliveryPoint(0, 0)).toEqual(none);
    expect(deliveryPoint(91, 36)).toEqual(none);
    expect(deliveryPoint(32, 181)).toEqual(none);
    expect(deliveryPoint(Number.NaN, 36)).toEqual(none);
    expect(deliveryPoint(null, null)).toEqual(none);
  });
});
