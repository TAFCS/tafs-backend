/**
 * TAFSD-478: which payroll runs employees can see in the staff app. A run is
 * shown only once someone releases it, separately from finalizing, so a cycle
 * can be finalized and checked against the manual payroll first. Test runs
 * are never shown.
 */
export const STAFF_VISIBLE_RUN = {
  is_test: false,
  released_to_staff_at: { not: null },
};

export function isStaffVisibleRun(run: {
  is_test: boolean;
  released_to_staff_at: Date | null;
}): boolean {
  return !run.is_test && run.released_to_staff_at !== null;
}

/**
 * TAFSD-642: which payroll lines an employee can see in the staff app: their
 * own line, finalized, on a released non-test run. Releasing a run shows
 * staff their finalized pay only; a line still pending on that run (a new
 * hire, a regenerated or un-finalized line, picks added after release) stays
 * hidden until it is finalized.
 */
export const STAFF_VISIBLE_LINE = {
  finalized_at: { not: null },
  payroll_runs: STAFF_VISIBLE_RUN,
};

export function isStaffVisibleLine(line: {
  finalized_at: Date | null;
  payroll_runs: { is_test: boolean; released_to_staff_at: Date | null };
}): boolean {
  return line.finalized_at !== null && isStaffVisibleRun(line.payroll_runs);
}
