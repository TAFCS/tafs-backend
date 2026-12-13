import { BadRequestException } from '@nestjs/common';
import {
  RUN_LATE_JOB_TYPE,
  resolveJobVoucherRun,
  runMonthLabel,
} from './voucher-run-ledger';

/** TAFSD-729: a month with a Run is issued only from inside it. */
describe('resolveJobVoucherRun', () => {
  const db = (
    runs: Array<{ id: number; fee_date: string; status: string }>,
  ) => ({
    $executeRaw: jest.fn(),
    voucher_runs: {
      findMany: jest.fn().mockResolvedValue(
        runs.map((r) => ({
          ...r,
          fee_date: new Date(`${r.fee_date}T00:00:00.000Z`),
        })),
      ),
    },
  });
  const jan = { id: 7, fee_date: '2027-01-01', status: 'OPEN' };

  it('a month with no Run is unaffected', async () => {
    await expect(
      resolveJobVoucherRun(db([]), {
        fee_date_from: '2026-12-01',
        fee_date_to: '2026-12-01',
      }),
    ).resolves.toBeNull();
  });

  it('a job for the open Run month joins it', async () => {
    await expect(
      resolveJobVoucherRun(db([jan]), {
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-01-01',
      }),
    ).resolves.toBe(7);
  });

  it('a range inside the Run month joins it too (the 1st to the 31st)', async () => {
    await expect(
      resolveJobVoucherRun(db([jan]), {
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-01-31',
      }),
    ).resolves.toBe(7);
  });

  it('refuses a range that bills the Run month and another', async () => {
    await expect(
      resolveJobVoucherRun(db([jan]), {
        fee_date_from: '2026-12-01',
        fee_date_to: '2027-01-01',
      }),
    ).rejects.toThrow(/must bill January 2027 only/);
  });

  it('refuses a job for a closed Run month', async () => {
    await expect(
      resolveJobVoucherRun(db([{ ...jan, status: 'CLOSED' }]), {
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-01-01',
      }),
    ).rejects.toThrow(/January 2027 voucher Run is closed/);
  });

  it('refuses a job naming another Run', async () => {
    await expect(
      resolveJobVoucherRun(db([jan]), {
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-01-01',
        voucher_run_id: 3,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a Run id for a month with no Run', async () => {
    await expect(
      resolveJobVoucherRun(db([]), {
        fee_date_from: '2026-12-01',
        fee_date_to: '2026-12-01',
        voucher_run_id: 7,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('nobody can start a RUN_LATE job by hand', async () => {
    await expect(
      resolveJobVoucherRun(db([]), {
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-01-01',
        job_type: RUN_LATE_JOB_TYPE,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("the Run's own late job skips the checks, even for its closed month", async () => {
    const d = db([{ ...jan, status: 'CLOSED' }]);
    await expect(
      resolveJobVoucherRun(
        d,
        {
          fee_date_from: '2027-01-01',
          fee_date_to: '2027-01-01',
          job_type: RUN_LATE_JOB_TYPE,
        },
        { runLateRunId: 7 },
      ),
    ).resolves.toBe(7);
    expect(d.voucher_runs.findMany).not.toHaveBeenCalled();
  });

  it('labels the month', () => {
    expect(runMonthLabel('2027-01-01')).toBe('January 2027');
  });
});
