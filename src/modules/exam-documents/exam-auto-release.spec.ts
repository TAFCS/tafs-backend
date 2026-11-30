import {
    autoRunLabel,
    classStillOpen,
    isManualRelease,
    lastPaperByClass,
    mergeAutoRows,
    owedAfterPayment,
    reversalNote,
    scheduleAutoReleaseOpen,
    systemActor,
} from './exam-auto-release';

describe('TAFSD-630 auto-release rules', () => {
    const open = { autoRelease: true, status: 'PUBLISHED', issueFrom: '2026-12-01', hasManualRelease: true, today: '2026-12-02' };

    it('opens only when switched on, published, issuable and released by hand once', () => {
        expect(scheduleAutoReleaseOpen(open)).toBe(true);
        expect(scheduleAutoReleaseOpen({ ...open, autoRelease: false })).toBe(false);
        expect(scheduleAutoReleaseOpen({ ...open, status: 'DRAFT' })).toBe(false);
        expect(scheduleAutoReleaseOpen({ ...open, issueFrom: '2026-12-03' })).toBe(false);
        expect(scheduleAutoReleaseOpen({ ...open, issueFrom: null })).toBe(true);
        expect(scheduleAutoReleaseOpen({ ...open, hasManualRelease: false })).toBe(false);
    });

    it('stops a class the day after its last paper', () => {
        const last = lastPaperByClass([
            { class_id: 1, paper_date: new Date('2026-12-11T00:00:00Z') },
            { class_id: 1, paper_date: new Date('2026-12-14T00:00:00Z') },
            { class_id: 2, paper_date: new Date('2026-12-09T00:00:00Z') },
        ]);
        expect(last.get(1)).toBe('2026-12-14');
        expect(classStillOpen(last.get(1)!, '2026-12-14')).toBe(true);
        expect(classStillOpen(last.get(1)!, '2026-12-15')).toBe(false);
        expect(classStillOpen(last.get(2)!, '2026-12-10')).toBe(false);
        expect(classStillOpen(null, '2027-06-01')).toBe(true);
    });

    it('tells a manual release from the system', () => {
        expect(systemActor(7016)).toBe('System (deposit #7016)');
        expect(isManualRelease('System (deposit #7016)')).toBe(false);
        expect(isManualRelease('System (catch-up)')).toBe(false);
        expect(isManualRelease('aawaiz')).toBe(true);
        expect(isManualRelease(null)).toBe(false);
    });

    it('labels the day report', () => {
        expect(autoRunLabel('2026-11-30')).toBe('Auto-release, 30 Nov');
        expect(autoRunLabel('2026-12-01')).toBe('Auto-release, 1 Dec');
    });

    it('keeps one row per student, never trading an issue for a skip', () => {
        const rows = mergeAutoRows(
            [
                { cc: 1, outcome: 'SKIPPED' },
                { cc: 2, outcome: 'ISSUED' },
            ],
            [
                { cc: 1, outcome: 'ISSUED' },
                { cc: 2, outcome: 'SKIPPED' },
                { cc: 3, outcome: 'SKIPPED' },
            ],
        );
        expect(rows).toEqual([
            { cc: 1, outcome: 'ISSUED' },
            { cc: 2, outcome: 'ISSUED' },
            { cc: 3, outcome: 'SKIPPED' },
        ]);
    });

    describe('what a planned payment leaves owed through the fee date', () => {
        const cutoff = '2026-12-01';
        it('counts only heads dated on or before the fee date', () => {
            const left = owedAfterPayment(
                20000,
                [
                    { fee_date: '2026-11-01', outstanding: 10000, paying: 10000 },
                    { fee_date: '2026-12-01', outstanding: 10000, paying: 10000 },
                    { fee_date: '2027-01-01', outstanding: 10000, paying: 10000 },
                ],
                0,
                0,
                cutoff,
            );
            expect(left).toBe(0);
        });
        it('never lets a head or surcharge take more than it owes', () => {
            expect(owedAfterPayment(11000, [{ fee_date: '2026-11-01', outstanding: 10000, paying: 15000 }], 5000, 1000, cutoff)).toBe(0);
            expect(owedAfterPayment(11000, [{ fee_date: '2026-11-01', outstanding: 10000, paying: 15000 }], 0, 1000, cutoff)).toBe(1000);
        });
        it('leaves fees never billed owed', () => {
            expect(owedAfterPayment(15000, [{ fee_date: '2026-11-01', outstanding: 10000, paying: 10000 }], 0, 0, cutoff)).toBe(5000);
        });
    });

    it('words the reversal note', () => {
        expect(reversalNote([])).toBeNull();
        expect(reversalNote([{ serial: '0012', doc_type: 'STATEMENT_OF_ENTRY', schedule_title: 'FIRST SEMESTER ASSESSMENTS', released: true }])).toBe(
            ' This payment issued the statement of entry #0012 (FIRST SEMESTER ASSESSMENTS). It stays issued and in the parent app; the list now shows what is owed. Unrelease it from Exam Documents if needed.',
        );
    });
});
