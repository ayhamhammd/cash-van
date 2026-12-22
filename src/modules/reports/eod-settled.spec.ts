import { eodTotalDue } from './reports.service';

/**
 * BE-6: after «تسوية» the End of Day stops showing the settled amount as due.
 *
 * Rep 103 on 22/12: 28.500 expected, 28.500 received in a settlement of that day.
 * The previous balance used to be that very settlement's new balance (which
 * already contains the day), with the day's 28.500 added on top again.
 */
describe('End of Day total due (BE-6)', () => {
  it('a fully settled day owes nothing', () => {
    expect(eodTotalDue(0, 28_500, 28_500)).toBe(0);
  });

  it('a short settlement leaves the shortfall due', () => {
    expect(eodTotalDue(0, 28_500, 20_000)).toBe(8_500);
  });

  it('a day not settled yet owes its expected cash plus what was carried in', () => {
    expect(eodTotalDue(1_500, 28_500, 0)).toBe(30_000);
  });
});
