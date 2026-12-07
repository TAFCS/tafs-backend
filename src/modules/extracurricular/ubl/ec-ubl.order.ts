/**
 * TAFSD-697: the order UBL is shown a student's open EC vouchers in. A super
 * admin's rank first (1 first); unranked vouchers after every ranked one,
 * oldest first. Pure, so the queue, the UBL lookup and the order page agree.
 */
export function ecUblOrder<T extends { id: number; ubl_rank: number | null }>(vouchers: readonly T[]): T[] {
    return [...vouchers].sort((a, b) => {
        if (a.ubl_rank != null && b.ubl_rank != null && a.ubl_rank !== b.ubl_rank) return a.ubl_rank - b.ubl_rank;
        if (a.ubl_rank != null && b.ubl_rank == null) return -1;
        if (a.ubl_rank == null && b.ubl_rank != null) return 1;
        return a.id - b.id;
    });
}

/**
 * A new order must name exactly the student's open vouchers, each once, so an
 * order made before a voucher was issued, paid or reissued is refused rather
 * than silently dropping or keeping it. Returns a reason, or null when it fits.
 */
export function ecUblOrderProblem(wanted: readonly number[], open: readonly number[]): string | null {
    if (new Set(wanted).size !== wanted.length) return 'A voucher appears twice in the order';
    const have = new Set(open);
    if (wanted.length !== have.size || wanted.some((id) => !have.has(id))) {
        return "This student's open EC vouchers changed since the list was loaded; reload and set the order again";
    }
    return null;
}
