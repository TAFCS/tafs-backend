import {
  latePayerDate,
  lateVoucherDates,
  nextWorkingDay,
} from './voucher-run-dates.util';

/**
 * TAFSD-729: a late payer gets the job's dates while 4+ days remain to its due
 * date, else today + 4 moved past Saturdays, Sundays and campus holidays.
 */
describe('voucher Run late-payer dates', () => {
  const none = new Set<string>();

  // 2027-01-04 is a Monday.
  it.each([
    ['2027-01-03', 'Sun', '2027-01-07'], // +4 Thu
    ['2027-01-04', 'Mon', '2027-01-08'], // +4 Fri
    ['2027-01-05', 'Tue', '2027-01-11'], // +4 Sat -> Mon
    ['2027-01-06', 'Wed', '2027-01-11'], // +4 Sun -> Mon
    ['2027-01-07', 'Thu', '2027-01-11'], // +4 Mon
    ['2027-01-08', 'Fri', '2027-01-12'], // +4 Tue
    ['2027-01-09', 'Sat', '2027-01-13'], // +4 Wed
  ])('paid %s (%s) -> due %s', (today, _dow, due) => {
    expect(latePayerDate(today, none)).toBe(due);
  });

  it('skips a campus holiday and the weekend after it', () => {
    // Paid Mon 4 Jan: +4 = Fri 8 Jan (holiday) -> Sat, Sun -> Mon 11 Jan.
    expect(latePayerDate('2027-01-04', new Set(['2027-01-08']))).toBe(
      '2027-01-11',
    );
    // A holiday on that Monday too -> Tue 12 Jan.
    expect(
      latePayerDate('2027-01-04', new Set(['2027-01-08', '2027-01-11'])),
    ).toBe('2027-01-12');
  });

  it('nextWorkingDay leaves a working day alone', () => {
    expect(nextWorkingDay('2027-01-06', none)).toBe('2027-01-06');
  });

  it('keeps the job dates while at least 4 days remain', () => {
    const d = lateVoucherDates(
      '2027-01-06',
      {
        due_date: new Date('2027-01-10'),
        validity_date: new Date('2027-01-20'),
      },
      none,
    );
    expect(d).toEqual({
      issue_date: '2027-01-06',
      due_date: '2027-01-10',
      validity_date: '2027-01-20',
      shifted: false,
    });
  });

  it('gives +4 when fewer than 4 days remain (the decided example: due Jan 10, paid Jan 9)', () => {
    // 9 Jan 2027 is a Saturday: +4 = Wed 13 Jan.
    const d = lateVoucherDates(
      '2027-01-09',
      {
        due_date: new Date('2027-01-10'),
        validity_date: new Date('2027-01-20'),
      },
      none,
    );
    expect(d).toEqual({
      issue_date: '2027-01-09',
      due_date: '2027-01-13',
      validity_date: '2027-01-13',
      shifted: true,
    });
  });

  it('gives +4 when the due date has passed', () => {
    const d = lateVoucherDates(
      '2027-01-25',
      { due_date: '2027-01-10', validity_date: '2027-01-20' },
      none,
    );
    expect(d.shifted).toBe(true);
    expect(d.due_date).toBe('2027-01-29');
    expect(d.validity_date).toBe('2027-01-29');
  });

  it('never gives an expiry before the due date', () => {
    const d = lateVoucherDates(
      '2027-01-01',
      { due_date: '2027-01-10', validity_date: null },
      none,
    );
    expect(d.validity_date).toBe('2027-01-10');
  });
});
