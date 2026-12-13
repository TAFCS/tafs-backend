jest.mock('../vouchers/vouchers.service', () => ({
  VouchersService: class {},
}));
jest.mock('../bulk-voucher-jobs/bulk-voucher-jobs.service', () => ({
  BulkVoucherJobsService: class {},
}));
jest.mock('../notice-board/notice-board.service', () => ({
  NoticeBoardService: class {},
}));

import { BadRequestException } from '@nestjs/common';
import { VoucherRunsService } from './voucher-runs.service';

/**
 * TAFSD-729: issuing a held student once their dues reach zero, and closing a Run.
 */
describe('VoucherRunsService', () => {
  const jan = new Date('2027-01-01T00:00:00.000Z');
  const feb = new Date('2027-02-01T00:00:00.000Z');

  const heldRow = (over: any = {}) => ({
    id: 1,
    run_id: 7,
    student_id: 5006,
    status: 'HELD',
    job_id: 160,
    issue_attempts: 0,
    run: { id: 7, fee_date: jan },
    ...over,
  });

  const job = {
    id: 160,
    bank_account_id: 3,
    due_date: new Date('2027-01-10'),
    validity_date: new Date('2027-01-20'),
    apply_late_fee: true,
    late_fee_amount: 1000,
    waive_surcharge: false,
    send_notification: true,
    hold_for_release: false,
    pay_immediately_custom_dates: false,
    is_revised: false,
  };

  const build = (
    opts: {
      rows?: any[];
      arrears?: number;
      unbilled?: number;
      claim?: number;
    } = {},
  ) => {
    const prisma: any = {
      voucher_run_students: {
        findMany: jest.fn().mockResolvedValue(opts.rows ?? [heldRow()]),
        updateMany: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve({
            count:
              where.status === 'HELD'
                ? (opts.claim ?? (opts.rows ?? [heldRow()]).length)
                : 1,
          }),
        ),
      },
      student_fees: { count: jest.fn().mockResolvedValue(opts.unbilled ?? 2) },
      bulk_voucher_jobs: {
        findUnique: jest
          .fn()
          .mockImplementation(({ where }: any) =>
            Promise.resolve({ ...job, id: where.id }),
          ),
        count: jest.fn().mockResolvedValue(0),
      },
      students: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ campus_id: 1, class_id: 12, section_id: 40 }),
      },
      academic_calendar_days: { findMany: jest.fn().mockResolvedValue([]) },
      voucher_runs: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const vouchers: any = {
      computeArrears: jest
        .fn()
        .mockResolvedValue({ total_arrears: opts.arrears ?? 0 }),
    };
    const bulkJobs: any = {
      startJob: jest.fn().mockResolvedValue({ job_id: 900 }),
    };
    const auditLogs: any = { log: jest.fn() };
    const scope: any = { isExempt: () => true, canSeeStudent: () => true };
    const dues: any = { subscribe: jest.fn() };
    const service = new VoucherRunsService(
      prisma,
      vouchers,
      bulkJobs,
      {} as any,
      auditLogs,
      scope,
      dues,
    );
    return { service, prisma, vouchers, bulkJobs };
  };

  describe('tryIssue', () => {
    it('does nothing for a student no closed Run holds', async () => {
      const { service, bulkJobs } = build({ rows: [] });
      await expect(
        service.tryIssue(5006, { source: 'DEPOSIT' }),
      ).resolves.toBeNull();
      expect(bulkJobs.startJob).not.toHaveBeenCalled();
    });

    it('keeps holding a student who still owes, checked as of the held month', async () => {
      const { service, vouchers, bulkJobs } = build({ arrears: 50 });
      const r = await service.tryIssue(5006, {
        source: 'DEPOSIT',
        depositId: 1,
      });
      expect(r).toEqual({ started: false, reason: 'owes Rs. 50' });
      expect(vouchers.computeArrears).toHaveBeenCalledWith(5006, jan, false);
      expect(bulkJobs.startJob).not.toHaveBeenCalled();
    });

    it("issues a cleared student with the holding job's settings, as a one-student RUN_LATE job", async () => {
      const { service, bulkJobs, prisma } = build();
      const r = await service.tryIssue(5006, {
        source: 'DEPOSIT',
        depositId: 44,
      });
      expect(r).toEqual({ started: true, job_id: 900 });
      const [dto, createdBy, , user, opts] = bulkJobs.startJob.mock.calls[0];
      expect(dto).toMatchObject({
        student_ccs: [5006],
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-01-01',
        bank_account_id: 3,
        apply_late_fee: true,
        late_fee_amount: 1000,
        hold_for_release: false,
        hold_back_arrears: false,
        skip_already_issued: true,
        job_type: 'RUN_LATE',
        campus_ids: [1],
        class_ids: [12],
      });
      expect(createdBy).toBe('system');
      expect(user.role).toBe('SUPER_ADMIN');
      expect(opts).toEqual({ sourceJobId: 160, runLateRunId: 7 });
      // claimed with the deposit, then stamped with the job
      expect(
        prisma.voucher_run_students.updateMany.mock.calls[0][0].data,
      ).toMatchObject({
        status: 'ISSUING',
        cleared_by_deposit_id: 44,
        cleared_source: 'DEPOSIT',
      });
      expect(
        prisma.voucher_run_students.updateMany.mock.calls[1][0].data,
      ).toEqual({ late_job_id: 900 });
    });

    it('a student held in Jan and Feb gets one voucher for both, with the Feb job settings', async () => {
      const rows = [
        heldRow(),
        heldRow({
          id: 2,
          run_id: 8,
          job_id: 170,
          run: { id: 8, fee_date: feb },
        }),
      ];
      const { service, bulkJobs, prisma, vouchers } = build({ rows });
      await service.tryIssue(5006, { source: 'UBL' });
      expect(vouchers.computeArrears).toHaveBeenCalledWith(5006, jan, false);
      expect(prisma.bulk_voucher_jobs.findUnique).toHaveBeenCalledWith({
        where: { id: 170 },
      });
      const [dto, , , , opts] = bulkJobs.startJob.mock.calls[0];
      expect(dto).toMatchObject({
        fee_date_from: '2027-01-01',
        fee_date_to: '2027-02-01',
      });
      expect(opts).toEqual({ sourceJobId: 170, runLateRunId: 8 });
    });

    it('stops holding a student someone issued by hand', async () => {
      const { service, bulkJobs, prisma } = build({
        unbilled: 0,
        arrears: 999,
      });
      const r = await service.tryIssue(5006, { source: 'SWEEP' });
      expect(r).toEqual({
        started: false,
        reason: 'already issued outside the Run',
      });
      expect(
        prisma.voucher_run_students.updateMany.mock.calls[0][0].data,
      ).toMatchObject({
        status: 'LATE_ISSUED',
        cleared_source: 'ISSUED_ELSEWHERE',
      });
      expect(bulkJobs.startJob).not.toHaveBeenCalled();
    });

    it('backs off when another caller claimed the rows first', async () => {
      const { service, bulkJobs } = build({ claim: 0 });
      const r = await service.tryIssue(5006, { source: 'DEPOSIT' });
      expect(r).toEqual({ started: false, reason: 'claimed elsewhere' });
      expect(bulkJobs.startJob).not.toHaveBeenCalled();
    });

    it('puts the student back on hold when the job cannot start', async () => {
      const { service, bulkJobs, prisma } = build();
      bulkJobs.startJob.mockRejectedValue(new Error('No bank'));
      const r = await service.tryIssue(5006, { source: 'DEPOSIT' });
      expect(r).toEqual({ started: false, reason: 'No bank' });
      const last = prisma.voucher_run_students.updateMany.mock.calls.at(-1)[0];
      expect(last.data).toMatchObject({
        status: 'HELD',
        last_error: 'No bank',
      });
    });

    it('gives up after 3 failed attempts unless forced', async () => {
      const { service, bulkJobs } = build({
        rows: [heldRow({ issue_attempts: 3 })],
      });
      await expect(
        service.tryIssue(5006, { source: 'SWEEP' }),
      ).resolves.toMatchObject({ started: false });
      expect(bulkJobs.startJob).not.toHaveBeenCalled();
      await service.tryIssue(5006, { source: 'MANUAL_RETRY', force: true });
      expect(bulkJobs.startJob).toHaveBeenCalled();
    });
  });

  describe('closeRun', () => {
    const user: any = { sub: 'u1', username: 'admin', role: 'SUPER_ADMIN' };

    it('refuses while a Run job is still issuing', async () => {
      const { service, prisma } = build();
      prisma.voucher_runs.findUnique.mockResolvedValue({
        id: 7,
        fee_date: jan,
        status: 'OPEN',
      });
      prisma.bulk_voucher_jobs.count.mockResolvedValue(1);
      await expect(service.closeRun(7, user)).rejects.toThrow(/still issuing/);
    });

    it('refuses while enrolled students are not covered', async () => {
      const { service, prisma } = build();
      prisma.voucher_runs.findUnique.mockResolvedValue({
        id: 7,
        fee_date: jan,
        status: 'OPEN',
      });
      prisma.$queryRaw.mockResolvedValueOnce([{ cc: 5024, heads: BigInt(2) }]);
      await expect(service.closeRun(7, user)).rejects.toThrow(
        /1 enrolled student\(s\)/,
      );
      expect(prisma.voucher_runs.updateMany).not.toHaveBeenCalled();
    });

    it('refuses a Run that is not open', async () => {
      const { service, prisma } = build();
      prisma.voucher_runs.findUnique.mockResolvedValue({
        id: 7,
        fee_date: jan,
        status: 'CLOSED',
      });
      await expect(service.closeRun(7, user)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
});
