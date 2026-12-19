/**
 * A sub-permission inside a tile: "what may they DO once they are in here".
 *
 * Addressed globally as `tileId#actionId`, e.g.
 * `hr.employee_directory#schedule_pay.edit`.
 */
export type TileAction = {
  id: string;
  label: string;
  description?: string;
  /** Conferred automatically when the tile itself is granted. */
  default?: boolean;
  /** Action ids in the same tile that this one also confers, transitively. */
  implies?: string[];
  /**
   * Never conferred by the tile's legacyFullAccessCapabilities bridge: only an
   * explicit grant (person or pack) gives it. For actions added to a tile that
   * already has a bridge, which would otherwise hand the new action to every
   * holder of the old capability on the day it ships (default-deny).
   */
  explicitOnly?: boolean;
};

export type TileManifestEntry = {
  id: string;
  module: string;
  label: string;
  description: string;
  href: string;
  group?: string;
  /**
   * Where the tile is used. Omitted means the web ERP.
   *
   * `staff_app` tiles are tabs in the TAFS Staff App (Flutter). They are
   * granted, packed and denied exactly like web tiles, but the web launcher
   * never renders them (mergeNavModules only maps modules it knows) and the
   * People & Access panel draws them in their own Staff App section. `href`
   * on these is a `staff-app://` label, not a web route.
   */
  surface?: 'web' | 'staff_app';
  capabilities: string[];
  /**
   * Omit entirely and the tile behaves exactly as it did before
   * sub-permissions existed: granting the tile grants the whole tile.
   *
   * MAINTENANCE RULE, for every tile that has one of these: sub-permissions do
   * not extend themselves. When a new route or feature is added to a tile that
   * already has actions, that new surface is UNGATED by default -- add a
   * matching TileAction here and decorate the new route with
   * `@RequireAction`/`@RequireAnyAction`, or it is reachable by anyone who
   * merely holds the tile (or, if the route is left undecorated entirely, by
   * anyone authenticated). This is why each `*_ACTIONS` block below repeats a
   * one-line pointer back to this paragraph -- so it's visible at the point
   * someone is actually editing, not just here.
   */
  actions?: TileAction[];
  /**
   * Legacy bridge. Holding any of these capability keys confers EVERY action
   * of this tile.
   *
   * This is what stops sub-permissions from being a breaking change. Before
   * they existed, `hr.employees.edit` in a role baseline meant "can do
   * anything in the employee directory". The day actions ship, that has to
   * keep meaning the same thing, or every existing role silently loses edit
   * access to everything. Narrowing only happens once an admin deliberately
   * sets sub-permissions.
   *
   * Remove a key here only once every role that carries it has been
   * re-expressed as packs and actions.
   */
  legacyFullAccessCapabilities?: string[];
  /**
   * Only a SUPER_ADMIN ever holds this tile. It is left out of every other
   * user's effective tiles whatever they were granted, hidden from the People &
   * Access and Access Packs pickers, and refused by the grant APIs. Its routes
   * check the role themselves; there are no actions to hand out.
   */
  superAdminOnly?: boolean;
};

/**
 * Sub-permissions for the Employee Directory -- the first tile to get them.
 *
 * One view/edit pair per tab in EmployeeDetailPanel's BASE_TABS, plus the
 * discrete actions that were all collapsed into `Manage Employee` before:
 * ~25 routes on employees.controller.ts resolved to exactly two checks, so
 * editing a phone number and deleting an employee needed the same permission.
 */
/**
 * Sub-permissions for the Student Directory.
 *
 * Tab-shaped, one view/edit pair per tab in StudentDetailPanel — mirrors the
 * Employee Directory. Granting the tile alone gives only `view` (open the
 * list); each tab's content is gated on its own `.view` action so an admin
 * can hand out read-only access to, say, Guardians without exposing Biometric
 * or Finances. `.edit` implies `.view`, so granting edit is sufficient to
 * open the tab.
 */
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const STUDENT_DIRECTORY_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open directory', description: 'See the student list, search it, and open a record', default: true },

  { id: 'identity.view', label: 'View identity', description: 'Name, CNIC, DOB, contact info, address, medical', implies: ['view'] },
  { id: 'identity.edit', label: 'Edit identity', description: 'Name, CNIC, DOB, contact info, address, medical', implies: ['identity.view'] },

  { id: 'admissions.view', label: 'View admissions', description: 'Academic system, discipline, application date, previous classes', implies: ['view'] },
  { id: 'admissions.edit', label: 'Edit admissions', description: 'Academic system, discipline, application date, previous classes', implies: ['admissions.view'] },

  { id: 'academic.view', label: 'View academic profile', description: 'Activities, languages, previous schools, A-Level subject details', implies: ['view'] },
  { id: 'academic.edit', label: 'Edit academic profile', description: 'Activities, languages, previous schools, A-Level subject details', implies: ['academic.view'] },

  { id: 'guardians.view', label: 'View guardians', description: 'Parent and guardian records', implies: ['view'] },
  { id: 'guardians.edit', label: 'Edit guardians', description: 'Add, edit and remove parent and guardian records', implies: ['guardians.view'] },

  { id: 'biometric.view', label: 'View biometric', description: 'Device mappings and PIN linkage', implies: ['view'] },
  { id: 'biometric.edit', label: 'Edit biometric', description: 'Device mappings and PIN linkage', implies: ['biometric.view'] },

  { id: 'class_grade.view', label: 'View class & grade', description: 'Current campus, class, section and house assignment', implies: ['view'] },
  { id: 'assignment.edit', label: 'Move a student', description: 'Campus, class, section and house assignment', implies: ['class_grade.view'] },

  { id: 'certificates.view', label: 'View certificates & documents', description: 'Certificates studio, leaving certificate, admission order, transfer order', implies: ['view'] },

  { id: 'payment_history.view', label: 'View payment history', description: 'What the family has paid', implies: ['view'] },
  { id: 'progression.view', label: 'View academic history', description: 'Progression, academic history and house history', implies: ['view'] },
  { id: 'logs.view', label: 'View activity logs', description: 'Student activity and change history', implies: ['view'] },

  { id: 'status.change', label: 'Change status', description: 'Expel, mark left, return, unexpel, undo left', implies: ['view'] },
  { id: 'promote', label: 'Promote', description: 'Single and bulk promotion, and GR suggestions for it', implies: ['view'] },
  { id: 'export', label: 'Export to Excel', implies: ['view'] },
  // TAFSD-527: a tick here is also the sign-up for the 9 AM reminder. Only an
  // explicit tick (person or pack) is reminded, not the legacy edit bridge.
  { id: 'uniform_photo', label: 'Uniform photo reminders', description: 'A reminder every morning while new students at your campuses still have only their admission photo, and marking a photo as already in uniform', implies: ['view'] },
];

/**
 * Sub-permissions for Student Overrides (/studentwise-fees).
 *
 * Route-shaped, like the Student Directory: the page has no multi-tab write,
 * it has one grid plus a ring of side operations, and each of those operations
 * is a different amount of money someone can move. Reading a student's
 * schedule, writing off a head, and wiping every head for a student were all
 * one permission before this.
 *
 * The three at the bottom are the danger zone -- they rewrite or destroy heads
 * that may already be paid and receipted.
 */
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const STUDENT_OVERRIDES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open student fees', description: 'Search a student and read their fee schedule, discounts, installments and bundles', default: true },

  { id: 'schedule.edit', label: 'Edit the fee schedule', description: 'Add, edit and remove fee heads in the grid and save them', implies: ['view'] },
  { id: 'discount.manage', label: 'Manage discounts', description: 'Add and remove custom discount rows', implies: ['view'] },
  { id: 'scholarship.manage', label: 'Set scholarship', description: 'Set one scholarship percentage across every MTF row for a year', implies: ['view'] },
  { id: 'bundle.manage', label: 'Manage bundles', description: 'Bundle heads together and dissolve bundles', implies: ['view'] },
  { id: 'installment.manage', label: 'Manage installment plans', description: 'Create, edit and delete installment plans', implies: ['view'] },
  { id: 'waive', label: 'Waive a voucher', description: 'Write off an issued voucher, and reverse a waiver', implies: ['view'] },
  { id: 'flags.edit', label: 'Edit fee concession flags', description: 'Special categories on the student (Fee Endowment, Complementary, …)', implies: ['view'] },
  { id: 'audit.view', label: 'Open the finance audit log', implies: ['view'] },

  { id: 'bulk_ops.view', label: 'Open bulk operations', description: 'Preview what a bulk add or delete would do, without running it', implies: ['view'] },
  { id: 'bulk_ops.add', label: 'Bulk add fee heads', description: 'Add a head, or a range of months, to a whole class or section', implies: ['bulk_ops.view'] },
  { id: 'bulk_ops.delete', label: 'Bulk delete fee heads', implies: ['bulk_ops.view'] },

  { id: 'transfer', label: 'Transfer heads to another year', description: 'Danger zone: rewrites heads that may already be paid', implies: ['view'] },
  { id: 'reset', label: 'Reset every head for a student', description: 'Danger zone: deletes the student\'s whole schedule', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EMPLOYEE_DIRECTORY_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open directory', description: 'See the employee list and open a record', default: true },

  { id: 'profile.view', label: 'View profile', implies: ['view'] },
  { id: 'profile.edit', label: 'Edit profile', description: 'Name, CNIC, contact, family, photos, previous employers', implies: ['profile.view'] },

  { id: 'employment.view', label: 'View employment', implies: ['view'] },
  { id: 'employment.edit', label: 'Edit employment', description: 'Department, category, job title, code, dates', implies: ['employment.view'] },

  { id: 'schedule_pay.view', label: 'View schedule & pay', description: 'Includes the salary figure', implies: ['view'] },
  { id: 'schedule_pay.edit', label: 'Edit schedule & pay', description: 'Monthly pay, timings, work schedule, increment cycle', implies: ['schedule_pay.view'] },

  { id: 'security_deposit.view', label: 'View security deposit', implies: ['view'] },
  { id: 'security_deposit.edit', label: 'Edit security deposit', implies: ['security_deposit.view'] },

  { id: 'loan.view', label: 'View loans', implies: ['view'] },
  { id: 'loan.edit', label: 'Edit loans', implies: ['loan.view'] },

  { id: 'classes.view', label: 'View class & sections', implies: ['view'] },
  { id: 'classes.edit', label: 'Edit class & sections', implies: ['classes.view'] },

  { id: 'progression.view', label: 'View progression', implies: ['view'] },
  { id: 'progression.edit', label: 'Edit progression', implies: ['progression.view'] },

  { id: 'portal.view', label: 'View portal account', implies: ['view'] },
  // Never on your own login or a SUPER_ADMIN's, never a role above your own
  // access, and credentials only for logins that hold no more than you
  // (TAFSD-365).
  { id: 'portal.edit', label: 'Edit portal account', description: 'Role, campus and account status', implies: ['portal.view'] },
  { id: 'portal.reveal_password', label: 'Reveal portal password', description: 'Audited on every use', implies: ['portal.view'] },
  { id: 'portal.reset_password', label: 'Reset portal password', implies: ['portal.edit'] },
  { id: 'portal.change_username', label: 'Change username', implies: ['portal.edit'] },

  { id: 'biometric.view', label: 'View biometric', implies: ['view'] },
  { id: 'biometric.edit', label: 'Edit biometric', description: 'Device mappings and PIN linkage', implies: ['biometric.view'] },

  { id: 'shift_overrides.view', label: 'View shift overrides', implies: ['view'] },
  { id: 'shift_overrides.edit', label: 'Edit shift overrides', implies: ['shift_overrides.view'] },

  { id: 'create', label: 'Register an employee', implies: ['view'] },
  { id: 'delete', label: 'Delete an employee', implies: ['view'] },
  { id: 'status.change', label: 'Change employment status', description: 'Active, Permanent, Family, Left, Terminated', implies: ['employment.view'] },
  { id: 'export', label: 'Export to Excel', description: 'Directory export and master export', implies: ['view'] },
];

// School Setup master data. Reads (GET) stay undecorated: campuses, classes,
// sections, fee types and segments feed dropdowns on nearly every page. Only
// writes exclusive to each admin page carry an action. Campuses additionally
// enforce scope on every write (a campus-scoped admin may only change their
// own campus, and may not create one); the section-mapping PUT is shared with
// Student Overrides, so it is scoped but carries no Campuses action.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const CAMPUSES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View campuses', default: true },

  { id: 'create', label: 'Add a campus', implies: ['view'] },
  { id: 'edit', label: 'Edit campuses', implies: ['view'] },
  { id: 'delete', label: 'Delete a campus', implies: ['view'] },
  { id: 'classes.manage', label: 'Add/remove classes and sections at a campus', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const CLASSES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View classes', default: true },

  { id: 'create', label: 'Add a class', implies: ['view'] },
  { id: 'edit', label: 'Edit classes', implies: ['view'] },
  { id: 'delete', label: 'Delete a class', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SECTIONS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View sections', default: true },

  { id: 'create', label: 'Add a section', implies: ['view'] },
  { id: 'edit', label: 'Edit sections', implies: ['view'] },
  { id: 'delete', label: 'Delete a section', implies: ['view'] },
];

const HOUSES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View houses', default: true },

  { id: 'create', label: 'Add a house', implies: ['view'] },
  { id: 'edit', label: 'Edit houses (rename, color, active state)', implies: ['view'] },
  { id: 'delete', label: 'Delete a house', implies: ['view'] },
];

// `edit` covers renaming a segment AND the campus-map (which segments run at
// which campus — scoped: a campus-scoped admin may only map their own campus).
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SEGMENTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View segments', default: true },

  { id: 'create', label: 'Add a segment', implies: ['view'] },
  { id: 'edit', label: 'Edit segments and the campus map', implies: ['view'] },
  { id: 'delete', label: 'Delete a segment', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
// TAFSD-498: the student document vault -- the Student Documents page and the
// Documents tab of the student panel. No legacy bridge on purpose: B-Forms,
// CNICs and medical records are only seen by people granted this tile.
const STUDENT_DOCUMENTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View documents and the missing-documents report', default: true },

  { id: 'upload', label: 'File new documents', implies: ['view'] },
  { id: 'replace', label: 'Upload a clearer copy, or bring an older version back', implies: ['view'] },
  { id: 'archive', label: 'Archive or restore a document', implies: ['view'] },
  // TAFSD-541: removes the file from storage for good. Off by default.
  { id: 'delete', label: 'Delete a wrong version of a document (the file is removed for good)', implies: ['view'] },
  { id: 'view_restricted', label: 'See restricted documents (medical records)', implies: ['view'] },
  { id: 'export', label: 'Export the missing-documents report', implies: ['view'] },
  { id: 'manage_types', label: 'Manage document types', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
// TAFSD-475: the special categories list (Fee Endowment, Complementary, …).
// Giving a category to a student stays on the student tiles (flags.edit).
const SPECIAL_CATEGORIES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View special categories', default: true },

  { id: 'create', label: 'Add a category', implies: ['view'] },
  { id: 'edit', label: 'Rename, recolour, reorder or retire a category', implies: ['view'] },
  { id: 'delete', label: 'Delete a category nobody holds', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const FEE_TYPES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View fee types', default: true },

  { id: 'create', label: 'Add a fee type', implies: ['view'] },
  { id: 'edit', label: 'Edit fee types', implies: ['view'] },
  { id: 'delete', label: 'Delete a fee type', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const DISCOUNT_PRESETS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View discount presets', default: true },

  { id: 'create', label: 'Add a discount preset', implies: ['view'] },
  { id: 'edit', label: 'Edit or deactivate a preset', implies: ['view'] },
  { id: 'delete', label: 'Delete a preset', implies: ['view'] },
];

// Route-shaped, not tab-shaped — Payroll has no multi-field write to
// field-partition, so actions follow the routes directly. See the
// scope/tile-permission handoff §5b for why that's the right unit here.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const PAYROLL_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open payroll', description: 'See runs, open a run, and view a payslip', default: true },

  { id: 'generate', label: 'Generate a run', implies: ['view'] },
  { id: 'line_manage', label: 'Regenerate, exclude, include, or settle a line', implies: ['view'] },
  { id: 'finalize', label: 'Finalize a run or a line', implies: ['view'] },
  { id: 'unfinalize', label: 'Un-finalize a run or a line', description: 'Back to pending, reversing loan and security deposit postings', implies: ['view'] },
  { id: 'disburse', label: 'Disburse salaries', description: 'Single line or the whole run', implies: ['view'] },
  // TAFSD-726: not granted to any role by default; a super admin hands it out.
  { id: 'adjust', label: 'Add, change or cancel payroll adjustments', description: 'Pay or recover a difference in this payroll or the next', implies: ['view'] },
  { id: 'flag_review', label: 'Review a payroll flag', implies: ['view'] },
  { id: 'delete', label: 'Delete a run', implies: ['view'] },
  { id: 'export', label: 'Export a run to Excel', implies: ['view'] },
];

// Route-shaped, minimal CRUD. No scope step here — payroll_statutory_rules
// carries no campus_id at all (EOBI/SESSI/income tax rates are organisation-
// wide, not per-campus), and this tile shares no route with any other tile.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const PAYROLL_RULES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View statutory rules', default: true },

  { id: 'create', label: 'Add a rule version', implies: ['view'] },
  { id: 'edit', label: 'Edit a rule version', implies: ['view'] },
  { id: 'delete', label: 'Delete a rule version', implies: ['view'] },
];

// Route-shaped, same reasoning as EMPLOYEE_LOANS_ACTIONS just above: every
// route here is ALSO reachable from EmployeeSecurityDepositTab.tsx inside the
// Employee Directory (gated on hr.employee_directory#security_deposit.edit),
// so write routes use @RequireAnyAction across both tiles.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SECURITY_DEPOSITS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View security deposits', description: 'See the open-plans list and a single employee\'s plan', default: true },

  { id: 'create', label: 'Start a plan', implies: ['view'] },
  { id: 'schedule.edit', label: 'Edit recovery schedule', implies: ['view'] },
  { id: 'refund', label: 'Record a refund', implies: ['view'] },
  { id: 'forfeit', label: 'Record a forfeiture', implies: ['view'] },
  { id: 'cancel', label: 'Cancel a plan', implies: ['view'] },
  // TAFSD-589: default-deny. Also gates the button on the Employee Directory's Security deposit tab.
  { id: 'mark_collected', label: 'Mark an installment collected outside payroll', description: 'One employee or everyone due in a cycle, and undo it until a later payroll is finalized', implies: ['view'], explicitOnly: true },
];

// Route-shaped. Every one of these routes is ALSO reachable from inside the
// Employee Directory's own Loan tab (EmployeeLoanTab.tsx, gated today on
// hr.employee_directory#loan.edit) — controllers decorate each write route
// with @RequireAnyAction(this tile's action, 'hr.employee_directory#loan.edit')
// so a Directory-only holder isn't locked out of their own employee's loan.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EMPLOYEE_LOANS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View loans', description: 'See the open-loans list and a single employee\'s loan', default: true },

  { id: 'create', label: 'Issue a loan', implies: ['view'] },
  { id: 'schedule.edit', label: 'Edit recovery schedule', implies: ['view'] },
  { id: 'repay', label: 'Record a lump-sum repayment', implies: ['view'] },
  { id: 'write_off', label: 'Write off a loan', implies: ['view'] },
  { id: 'cancel', label: 'Cancel a loan', implies: ['view'] },
  { id: 'mark_outstanding', label: 'Mark a loan outstanding', implies: ['view'] },
  // TAFSD-589: default-deny. Also gates the button on the Employee Directory's Loan tab.
  { id: 'mark_collected', label: 'Mark an installment collected outside payroll', description: 'One employee or everyone due in a cycle, and undo it until a later payroll is finalized', implies: ['view'], explicitOnly: true },
];

// Route-shaped, bulk tool (settings/due-queue/analytics/preview/apply), not
// per-employee CRUD like Loans/Deposits above. `settings` (read) and `apply`
// are ALSO reachable from EmployeeSalaryIncrementSection.tsx inside the
// Employee Directory (gated there on hr.employee_directory#schedule_pay.edit)
// — those two use @RequireAnyAction; `due`/`analytics`/`preview`/settings-edit
// are standalone-only.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SALARY_INCREMENTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View increment queue, analytics & settings', default: true },

  { id: 'settings.edit', label: 'Edit increment settings', implies: ['view'] },
  { id: 'apply', label: 'Apply an increment', implies: ['view'] },
];

// GET / and GET /:id stay undecorated — departments/staff-categories are
// read by nearly every HR-adjacent page (People & Access, Salary Increments,
// attendance boards, Staff Register, the Employee form) just to populate a
// dropdown, unrelated to who administers the department list itself. No
// scope step: departments carry no campus_id — organisation-wide, like
// Payroll Rules.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const DEPARTMENTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View departments', default: true },

  { id: 'create', label: 'Add a department or staff category', implies: ['view'] },
  { id: 'edit', label: 'Edit a department or staff category', implies: ['view'] },
  { id: 'delete', label: 'Delete a department or staff category', implies: ['view'] },
];

// This tile owns no distinct feature at all — /hr/employees/new renders the
// exact same EmployeeForm component and calls the exact same POST
// /hr/employees route as Employee Directory's own `create` action. Widened
// with @RequireAnyAction so someone granted only this narrower "can register
// people" tile (e.g. a receptionist who shouldn't browse the whole
// directory) doesn't need the full Employee Directory tile too.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const REGISTER_EMPLOYEE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open registration form', default: true },

  { id: 'create', label: 'Register an employee', implies: ['view'] },
];

// The admin routes had JwtStaffGuard only — any logged-in staff member could
// post to every family. Now gated by communication.send_announcements (already
// wired into CASL as 'Chat', held only by SUPER_ADMIN and CAMPUS_ADMIN per the
// foundation's roleMappings — nothing widened). Scope: a scoped poster can no
// longer leave a restricted targeting dimension empty (empty = whole school),
// address specific students outside their scope, or edit/delete/inspect a post
// (or holiday notice) aimed outside it — 404, never 403.
// TAFSD-313: a post by anyone but a SUPER_ADMIN is held as PENDING until a
// superadmin approves it on /notice-board/review; so is a non-superadmin's
// edit to a post's wording. Review itself is role-gated, not an action.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
/** TAFSD-553: the student statuses a notice can be sent to, in picker order. */
export const NOTICE_TARGET_STATUSES = [
  { status: 'ENROLLED', label: 'Enrolled' },
  { status: 'QUICK_ADMISSION', label: 'Quick Admission' },
  { status: 'SOFT_ADMISSION', label: 'Soft Admission' },
  { status: 'LEFT', label: 'Left' },
  { status: 'EXPELLED', label: 'Expelled' },
  { status: 'GRADUATED', label: 'Graduated' },
] as const;

/** `target.enrolled`, `target.quick_admission`, … on communication.notice_board. */
export function noticeTargetActionId(status: string): string {
  return `target.${status.toLowerCase()}`;
}

const NOTICE_BOARD_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View posts and read stats', default: true },

  { id: 'create', label: 'Post a notice (incl. media upload)', description: 'Posts by anyone but a superadmin wait for superadmin approval before families see them. The poster can edit or delete their own notice until it is approved.', implies: ['view'] },
  { id: 'edit', label: 'Edit or pin a notice', implies: ['view'] },
  { id: 'delete', label: 'Delete a notice', implies: ['view'] },

  // TAFSD-553: who a new notice may be sent to, one grant per student status.
  // Every notice now names at least one status and one academic year (no more
  // "blank = everyone"); the poster needs the grant for each status they pick,
  // and for the status of each student they address by name. Enrolled is
  // ticked when the tile is granted so existing posters keep working; the rest
  // are granted per person. A superadmin holds them all.
  ...NOTICE_TARGET_STATUSES.map(({ status, label }) => ({
    id: noticeTargetActionId(status),
    label: `Send to ${label} students`,
    ...(status === 'ENROLLED' ? { default: true } : {}),
    implies: ['view'],
  })),
];

// The admin broadcast routes here had NO authorization at all — no
// PoliciesGuard, no @CheckPolicies — and the capability that was supposed to
// gate them (communication.send_employee_announcements, already correctly
// excluded from CAMPUS_ADMIN's blanket grant in the foundation) was never
// actually wired into CASL, so it did nothing either way. Wired up a real
// 'EmployeeNotice' subject for it (subjects.ts, casl-ability.factory.ts) and
// added scope: a scoped admin can no longer send an org-wide notice (empty
// campus_ids = every campus) or target a campus outside their own.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EMPLOYEE_NOTICES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View sent notices', default: true },

  { id: 'create', label: 'Send a notice', implies: ['view'] },
  { id: 'edit', label: 'Edit a notice', implies: ['view'] },
  { id: 'delete', label: 'Delete a notice', implies: ['view'] },
];

// People & Access. Tab-shaped: PUT /users/:id and PUT /users/:id/access each
// write fields of more than one tab, so both are field-partitioned
// (UsersService / AccessService) rather than carrying one @RequireAction.
//
// Every action here is the SUPER_ADMIN's to hand out, but holding one never
// lets the holder (TAFSD-365, AccessService.assertMayManageUser /
// assertNoLeak / assertMayAssignRole):
//   - change their OWN account, access or scope,
//   - touch a SUPER_ADMIN's account, or make anyone SUPER_ADMIN,
//   - give anyone a tile, sub-permission, capability or role they do not hold
//     themselves, or scope wider than their own,
//   - reset, reveal or set the password of an account that holds more than
//     they do (that would be a way to become it).
// A scoped holder only sees users inside their own campus scope.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const PEOPLE_ACCESS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open People & Access', description: 'See the account list and open a record', default: true },

  { id: 'identity.edit', label: 'Edit identity', description: 'Name, password, role, active status (never above your own access)', implies: ['view'] },
  { id: 'job.edit', label: 'Edit job assignment', description: 'Legacy campus/class fields', implies: ['view'] },
  { id: 'reveal_password', label: 'Reveal a stored password', description: 'Only for accounts that hold no more than you', implies: ['view'] },

  { id: 'access.edit', label: 'Edit access', description: 'Packs, tiles and sub-permissions -- only ones you hold yourself', implies: ['view'] },
  { id: 'scope.edit', label: 'Edit data scope', description: 'No wider than your own scope', implies: ['view'] },

  { id: 'create', label: 'Create a person', implies: ['view'] },
];

// Route-shaped, single tile — no other tile shares any route on
// FinancialReportsController. The real fix here was scope, not actions:
// buildStudentWhere/buildMatrixStudentWhere only ever applied the legacy
// single-campus check (applyStudentScope); a caller's own segment/department/
// staff-category-adjacent restrictions were never enforced, and a client
// could simply omit campus_id from the query to bypass even that. Both
// helpers now AND the universal scope fragment on top, same pattern as
// students.service.ts.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
// TAFSD-482: one view per report tab. All four are default so the split took
// nothing away from anyone who already held the tile; an admin narrows a user
// by unticking a tab. `export` stays one action, and each export route also
// requires its own tab's view.
const FINANCIAL_REPORTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Financial Reports', description: 'The page and its filters; each tab is its own permission below', default: true },

  { id: 'fee_heads.view', label: 'Fee Heads tab', description: 'Fee heads (accrual) report and its snapshots', default: true, implies: ['view'] },
  { id: 'deposits.view', label: 'Deposits tab', description: 'Deposits (cash) report', default: true, implies: ['view'] },
  // TAFSD-640: money received in a period, split into current month / defaulters / advance.
  { id: 'collections.view', label: 'Collections Summary tab', description: 'Money received, split into current month, defaulters (arrears) and advance', default: true, implies: ['view'] },
  { id: 'fee_matrix.view', label: 'Fee Matrix tab', description: 'Student x month fee matrix', default: true, implies: ['view'] },
  { id: 'defaulters.view', label: 'Defaulters tab', description: 'Defaulters list', default: true, implies: ['view'] },
  // UBL Collections: every UBL payment matched against UBL's settlement statements.
  // Off by default: bank reconciliation is for whoever handles the UBL account.
  { id: 'ubl.view', label: 'UBL Collections tab', description: 'UBL payments matched against UBL settlements (needs all-campus access)', implies: ['view'] },

  { id: 'export', label: 'Export a report to Excel', description: 'Only from the tabs they can open', implies: ['view'] },
  { id: 'snapshot.manage', label: 'Create or delete a fee-heads snapshot', implies: ['fee_heads.view'] },
  { id: 'snapshot.finalize', label: 'Finalize a snapshot', implies: ['fee_heads.view'] },
  // TAFSD-384: posts a notice-board notice to one defaulting student's family.
  { id: 'defaulters.notify', label: 'Notify a defaulter through the app', implies: ['defaulters.view'] },
  { id: 'ubl.settlements.manage', label: 'Upload or remove a UBL settlement statement', implies: ['ubl.view'] },
];

// GET /by-class is shared with Student Overrides (default-fee suggestions)
// and deliberately left undecorated — see class-fee-schedule.controller.ts.
// A null campus_id row is a genuine global default, not unassigned data, so
// it stays visible to everyone rather than being hidden by scope; a scoped
// caller may also never create/move a row TO campus_id null (that would let
// them affect every campus). See ClassFeeScheduleService.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const CLASS_FEE_SCHEDULE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View class fee schedules', default: true },

  { id: 'create', label: 'Add a fee schedule entry', implies: ['view'] },
  { id: 'edit', label: 'Edit fee schedule entries', implies: ['view'] },
  { id: 'delete', label: 'Delete a fee schedule entry', implies: ['view'] },
  { id: 'copy_history', label: 'Copy a year\'s schedule forward', implies: ['view'] },
];

// `create` (POST /vouchers, bare) is confirmed exclusive to the Single
// Voucher Issuance page — no other tile's page calls it, unlike generate-pdf/
// arrears/by-student on the same controller, which stay undecorated because
// they ARE shared with Vouchers and Receive Deposit. The real fix was scope:
// create() had no target-student check at all; VouchersService.
// assertCanIssueFor() closes it without touching create() itself, since
// create() is also called in-process by the bulk pipeline's async job.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SINGLE_VOUCHER_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Single Voucher Issuance', default: true },

  { id: 'create', label: 'Issue a voucher', implies: ['view'] },
];

// `startJob` is ALSO reachable from POST /vouchers/batch-issue
// (vouchers.controller.ts) — that route uses @RequireAnyAction across this
// tile and finance.vouchers#edit, so a Vouchers-only holder using the
// existing-voucher batch-reissue flow isn't locked out. The real gap fixed
// here was scope, not just actions: preview/startJob had NO campus/student
// scope enforcement at all — a client could request/generate vouchers for
// any campus, or any student cc directly, bypassing campus_ids entirely.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const BULK_VOUCHER_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View bulk voucher jobs', default: true },

  { id: 'start', label: 'Start a bulk voucher job', implies: ['view'] },
];

// TAFSD-729: monthly voucher Runs. The tile is granted per person (off by default).
const VOUCHER_RUNS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View voucher Runs', description: 'Each month: who got a voucher, who is held for unpaid dues, by campus and class', default: true },
  { id: 'manage', label: 'Open and close a Run', description: 'Open a month, leave students out by name, close it (posts held families a notice), retry a late voucher', implies: ['view'] },
];

// TAFSD-736: Subjects setup. Granted per person (off by default, like every web tile).
const SUBJECTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View subjects', description: 'The catalogue, every class\'s subject tree and students\' electives', default: true },
  { id: 'catalogue.manage', label: 'Edit the subject catalogue', description: 'Add, rename, retype and switch off subjects', implies: ['view'] },
  { id: 'trees.manage', label: 'Edit subject trees', description: 'Build segment templates and class trees: parts, papers, weights, SOR labels, codes, campuses', implies: ['view'] },
  { id: 'electives.manage', label: 'Set student electives', description: 'Start and end the electives a student takes', implies: ['view'] },
  // TAFSD-782: the Teacher subjects screen.
  { id: 'teachers.manage', label: 'Set subject teachers', description: 'Choose which teacher teaches each subject in each section (Teacher subjects)', implies: ['view'] },
];

// TAFSD-762: Exams — exam runs on subject trees. Granted per person (off by default).
const EXAMS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View exam runs', description: 'Each class\'s exam runs: subjects examined, marks, paper dates and the timetable', default: true },
  { id: 'runs.manage', label: 'Set up exam runs', description: 'Create, rename, delete and copy runs; tick subjects, set marks and paper dates, campus dates', implies: ['view'] },
  { id: 'runs.publish', label: 'Publish exam runs', description: 'Publish a run after its checks, or take it back to draft', implies: ['view'] },
];

// VouchersController is shared by at least 6 tiles (Vouchers, Fee Challan,
// Receive Deposit, Student Overrides, Payment History, and a Transfers form)
// with no clean per-route ownership — see the scope/tile-permission handoff.
// Deliberately minimal: only the routes exclusive to (or safely assignable
// to) the Vouchers directory itself are covered. Every shared route (waive,
// split, generate-pdf, deposit, clear-deposit, create, arrears, by-student,
// the batch-* and pending-release/* routes) is left undecorated, same as any
// other not-yet-rolled-out tile — decorating them here would lock out users
// of the OTHER tiles that depend on them without giving them an equivalent
// grant. Widen this only alongside a matching rollout of those other tiles.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const VOUCHERS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open vouchers', description: 'See the voucher list and open a record', default: true },

  { id: 'edit', label: 'Edit a voucher', description: 'Issue date, due date, validity, status, late fee, bank account, section', implies: ['view'] },
  { id: 'delete', label: 'Delete a voucher', description: 'Single or bulk', implies: ['view'] },
  { id: 'download', label: 'Download voucher PDF', description: 'Single PDF, PAID receipt, and bulk ZIP / merged PDF. Generates the PDF if none exists yet', implies: ['view'] },
  { id: 'regenerate', label: 'Regenerate voucher', description: 'Reissue the latest voucher with new dates, bank, late fee, surcharge waiver, reprint fee, hold and notify settings (the old one is voided); re-render other PDFs', implies: ['download'] },
];

// Standalone — no other tile shares any pending-release route. The real fix
// here was scope: findPendingRelease/releaseVouchers/releaseByBulkJobId had
// NO campus/class/section enforcement at all, so a scoped user could
// release (make visible to parents) a voucher at any campus by id. Now the
// list is floor-scoped and release silently skips out-of-scope candidates,
// the same way it already silently skips already-released ones.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const PENDING_RELEASE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View held vouchers', default: true },

  { id: 'release', label: 'Release a voucher to parents', implies: ['view'] },
];

// This tile owns NO route of its own — GET /students/:id/payment-history is
// the Student Directory's own route (student.directory#payment_history.view,
// already shipped), widened here with @RequireAnyAction so a Payment History
// holder who never got the Student Directory tile can still use it.
// clear-deposit IS confirmed exclusive to this page (no other tile calls it,
// unlike deposit/waive/generate-pdf on the same controller) so it gets its
// own action directly. Real scope fix alongside: getPaymentHistory had no
// scope check at all — any campus's student payment history was readable by
// id; now 404 not 403, same as everywhere else.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const PAYMENT_HISTORY_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View payment history', default: true },

  { id: 'clear_deposit', label: 'Clear a deposit', implies: ['view'] },
];

// Receive Deposit shares most of its routes with other tiles, so each action
// maps to the routes it can safely own:
//   record       POST /vouchers/:id/deposit and GET /vouchers/:id/split-preview
//                are called by this page and no other tile.
//   waive        POST /vouchers/:id/waive|unwaive are also called by Student
//                Overrides -> @RequireAnyAction with finance.student_overrides#waive.
//   split        POST /vouchers/:id/split-partially-paid is also called by
//                Vouchers and Single Voucher -> @RequireAnyAction across all three.
//   print        POST /vouchers/:id/generate-pdf, same three-way share.
//   main_receipt POST /vouchers/:id/generate-main-column-receipt is also called by
//                Vouchers -> @RequireAnyAction with finance.vouchers#edit.
// Bridged from finance.deposits.record, the capability that already opens this
// tile, so everyone who holds the tile today keeps every action.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const RECEIVE_DEPOSIT_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Receive Deposit', description: 'Search a student and see their vouchers and deposits', default: true },

  { id: 'record', label: 'Record a deposit', description: 'Cash or cheque against a voucher', implies: ['view'] },
  { id: 'waive', label: 'Waive or reverse a waiver on a voucher', implies: ['view'] },
  { id: 'split', label: 'Split a partially paid voucher', implies: ['view'] },
  { id: 'print', label: 'Print or regenerate a voucher PDF', implies: ['view'] },
  { id: 'main_receipt', label: 'Print the main-column receipt', description: 'Special admin workflow', implies: ['view'] },
  { id: 'record_excess', label: 'Record excess payments as family credit', description: 'When a family pays more than the voucher, keep the extra as credit', implies: ['record'] },
  { id: 'pay_from_credit', label: 'Pay a voucher from family credit', description: 'Use money the family already paid, with no new cash', implies: ['record'] },
];

// TAFSD-504: Family Credit. Its own tile, separate from Receive Deposit (where
// credit is still recorded and spent as part of a deposit). Each manual entry
// is its own grant because each moves money differently: `add` creates credit
// with no cash, `refund` records cash paid back out, `transfer` moves it between
// families. No legacy capability bridges into these: like every web tile it is
// default-deny and granted per person.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const FAMILY_CREDIT_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Family Credit', description: "See which families hold credit and each family's full history", default: true },

  { id: 'add', label: 'Add credit to a family', description: 'Creates credit with no deposit behind it, e.g. an opening balance', implies: ['view'] },
  { id: 'deduct', label: 'Deduct credit from a family', description: 'Never below zero', implies: ['view'] },
  { id: 'refund', label: 'Record a refund paid back to a family', description: 'Cash, cheque or bank transfer; never below zero', implies: ['view'] },
  { id: 'transfer', label: 'Move credit to another family', implies: ['view'] },
  { id: 'undo', label: 'Undo a manual credit entry', description: 'Adds an opposite entry; deposit entries are undone by reversing the deposit', implies: ['view'] },
  { id: 'export', label: 'Export the list to Excel', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees. TAFSD-689: shown inside Finance (module
// `finance`, group "Extracurricular Fees") rather than as a sidebar tab of its
// own. The webapp folds the group into one EC Fees tile, and each label is "EC "
// plus its academic twin's (EC Fee Types, EC Class Fee Schedule, ...), so People
// & Access and the page headings tell them apart at a glance. Tile ids stay `extracurricular.*` so grants
// made before the move keep working. Its tiles work on the ec_* tables only. No legacy capability bridges into them:
// like every web tile they are default-deny and granted per person. Shared
// feeders (the fee-head picker) let in any tile listed in EC_LIVE_TILES
// (extracurricular/ec.constants.ts), which must match the tiles below.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_FEE_HEADS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Fee Heads', description: 'See every extracurricular head and how much it is used', default: true },

  { id: 'create', label: 'Add a head', implies: ['view'] },
  { id: 'edit', label: 'Rename, re-schedule, reorder or deactivate a head', description: 'Charges already made from the head keep their own months and amounts', implies: ['view'] },
  { id: 'delete', label: 'Delete a head nobody is charged for', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Class Amounts.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_CLASS_SCHEDULE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Class Amounts', description: "See each head's amount per class and year", default: true },

  { id: 'edit', label: 'Set and clear class amounts', description: 'A campus-scoped user changes only their own campuses, never the all-campus amounts', implies: ['view'] },
  { id: 'copy_year', label: "Copy a year's amounts into another year", implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Student Charges, the EC twin of Student
// Overrides. A charge can be changed here only until it is on a voucher.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_STUDENT_CHARGES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Student Charges', description: "See a student's extracurricular charges", default: true },

  { id: 'edit', label: "Change one student's charges", description: 'Add, change or remove charges not yet on a voucher', implies: ['view'] },
  { id: 'bulk_assign', label: 'Charge a head to many students at once', description: 'By campus, class, section or a list of C.C.s, with a preview first', implies: ['view'] },
  { id: 'bulk_remove', label: 'Remove a head from many students at once', description: 'Only charges not yet on a voucher, with a preview first', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Single Voucher. A new voucher never pulls
// in or voids an older one; the older open ones are only listed beside it.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_SINGLE_VOUCHER_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Single Voucher', description: "See a student's unissued extracurricular charges and open vouchers", default: true },

  { id: 'create', label: 'Issue an extracurricular voucher', description: 'Puts chosen unissued charges on one voucher, with an issue and a valid-till date', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Bulk Voucher. One voucher per student per
// academic year for the chosen heads and months, issued in chunks the page
// sends one after another (no background job).
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_BULK_VOUCHER_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Bulk Voucher', description: 'Preview who would get a voucher and for how much', default: true },

  { id: 'create', label: 'Issue vouchers in bulk', description: 'Also downloads their challans as one PDF', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Vouchers (the list of every EC voucher).
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_VOUCHERS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Vouchers', description: 'See every extracurricular voucher, its lines and payments', default: true },

  { id: 'download', label: 'Download challans', description: 'One at a time or many merged into one PDF', implies: ['view'] },
  { id: 'delete', label: 'Delete a voucher with no payments', description: 'Its charges go back to unissued', implies: ['view'] },
  { id: 'export', label: 'Export the list to Excel', implies: ['view'] },
  { id: 'reissue', label: 'Reissue an expired voucher', description: 'Puts its unpaid part on a fresh voucher with new dates; the old one stays as history', implies: ['view'] },
  { id: 'waive', label: 'Waive a voucher, and undo a waiver', description: 'Writes off what is still owed, with a reason', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Receive Deposit. Payments are recorded by
// hand only (desk or bank counter), never more than the voucher's balance.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_RECEIVE_DEPOSIT_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Receive Deposit', description: "Find a student's or a voucher's open extracurricular vouchers", default: true },

  { id: 'record', label: 'Record a payment', description: 'Full or partial, dated on or before the valid-till date', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Payment History.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_PAYMENT_HISTORY_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Payment History', description: "See a student's extracurricular vouchers and payments", default: true },

  { id: 'reverse', label: 'Reverse a payment', description: 'Only the latest payment on a voucher, with a reason', implies: ['view'] },
];

// TAFSD-605: Extracurricular Fees → Reports. Built from the ec_* tables only;
// academic financial reports never include extracurricular money.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EC_REPORTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Extracurricular Reports', description: 'Summary by head, outstanding and lapsed balances, and payments', default: true },

  { id: 'export', label: 'Export reports to Excel', implies: ['view'] },
];

// TAFSD-510: Exam Documents. Schedules, and the admit cards (VI–X) / statements
// of entry (every other class) issued from them to students whose dues are
// cleared through the schedule's fee month. Overriding the dues check is its own
// grant because it hands a document to a student who still owes money. Like
// every web tile it is default-deny and granted per person.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EXAM_DOCUMENTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Exam Documents', description: 'See schedules, and which students are cleared, owing or already issued', default: true },
  { id: 'manage_schedules', label: 'Create and edit exam schedules', description: 'Papers, notes, layout and issue date; publish or delete; save and remove schedule presets. Changing the fee date also needs "Change fee dates"', implies: ['view'] },
  { id: 'issue', label: 'Issue and reprint documents', description: 'Only to students whose dues are cleared through their fee date', implies: ['view'] },
  // TAFSD-691: also the schedule's own fee date (with manage_schedules), so denying it hides every fee date control.
  { id: 'change_fee_dates', label: 'Change fee dates', description: "Give selected students an earlier or later fee date than the schedule's, and (with Create and edit) change the schedule's own fee date. Recorded in the activity log", implies: ['view'] },
  { id: 'override_dues', label: 'Issue to a student who owes dues', description: 'Needs a reason, which is recorded in the activity log', implies: ['issue'] },
  // TAFSD-544: reaches every parent in the release, so it is its own grant.
  { id: 'release', label: 'Release documents to the parent app', description: 'Parents get a notification and the document on their Notice Board, with an optional message. Also undoes a release', implies: ['view'] },
  // TAFSD-656: takes documents back, and cards out of parents' apps, so it is its own grant.
  { id: 'unissue', label: 'Un-issue documents', description: 'Takes back issued admit cards and statements of entry, so those students show as not issued and the schedule can be emptied and deleted. Released ones leave the parent app without a notification. Recorded in the activity log', implies: ['view'] },
];

// TAFSD-733/749: Admission Tests. A child is booked for a Saturday test before
// Form #1; the application is not a student (no CC). Default-deny like every web
// tile, granted per person; no legacy capability bridges into it. Campus scope
// applies to every application and campus rule.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ADMISSION_TESTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Admission Tests', description: 'See applications, test days and each class\'s test setup', default: true },
  { id: 'book', label: 'Book a test', description: 'Book a child for a Saturday test, take the photo, print the slip and send it on WhatsApp', implies: ['view'] },
  { id: 'record_results', label: 'Record test results', description: 'Mark present or absent, enter marks, click Pass or Fail and set the offered class', implies: ['view'] },
  { id: 'issue_offer', label: 'Print offer letters', description: 'Print the offer letter for a passed applicant and send it on WhatsApp', implies: ['view'] },
  { id: 'manage_settings', label: 'Edit test settings', description: 'Each class\'s subjects, max marks, syllabus, result mode, pass mark and disciplines; each campus\'s test-day rules. Recorded in the activity log', implies: ['view'] },
  { id: 'override', label: 'Change a recorded result', description: 'Change a locked result, close or reopen an application. Recorded in the activity log', implies: ['view'] },
];

// Transfers had NO guard of any kind: TransferController carried no
// @UseGuards, so every route -- including the one that rewrites a student's
// class, campus and GR number -- was reachable without a login. It is now
// authenticated and gated per action. Bridged from academic.transfers.execute,
// the capability that names this power; a role holding only
// academic.transfers.view (e.g. PRINCIPAL) keeps the page but loses the
// transfer itself until a SUPER_ADMIN grants `execute`.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const TRANSFERS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Transfers', description: 'Search a student, see the target-class picker and the GR preview', default: true },

  { id: 'execute', label: 'Execute a transfer', description: 'Moves the student to another class, campus or system; can issue a new GR number', implies: ['view'] },
  { id: 'print', label: 'Print the transfer order', implies: ['view'] },
];

// Access Packs. `manage` creates, edits and deletes packs and edits role
// baselines (POST /users/roles/permissions). A holder may only put tiles,
// sub-permissions and capabilities they hold themselves into a pack or role,
// may not edit a pack assigned to themselves or their own role, and never the
// SUPER_ADMIN role (TAFSD-365).
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ACCESS_PACKS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Access Packs', description: 'See the reusable tile bundles', default: true },

  { id: 'manage', label: 'Create, edit and delete access packs', description: 'And role baselines -- only with what you hold yourself', implies: ['view'] },
];

// Database Backups. BackupsController had only JwtStaffGuard: any logged-in
// staff member could list, trigger, download or delete backups through the API
// (only the tile's visibility hid it). system.backups.view is deliberately held
// by no default role but SUPER_ADMIN (CAMPUS_ADMIN's mapping excludes it), and
// there is NO legacy bridge, so nobody else inherits anything. Downloading a
// backup exposes every campus's data at once, and deleting one is irreversible,
// so each is its own action a SUPER_ADMIN grants deliberately.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const BACKUPS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Database Backups', description: 'See the list of backups', default: true },

  { id: 'trigger', label: 'Start a backup', implies: ['view'] },
  { id: 'download', label: 'Download a backup', description: 'A backup contains every campus\'s data', implies: ['view'] },
  { id: 'delete', label: 'Delete a backup', description: 'Irreversible', implies: ['view'] },
];

// Activity Logs. The page only reads the feed -- no export, no writes -- so the
// tile has one action. Bridged from system.users.view, the capability the tile
// already requires, so every current holder keeps the page. GET /audit-logs is
// shared: the Student Directory's timeline calls it with ?student_id, so the
// route also accepts student.directory#view (AuditLogsGuard still limits that
// caller to one student's timeline).
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ACTIVITY_LOGS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Activity Logs', description: 'Read the audit feed, trimmed to your scope', default: true },
];

// Developer Settings. GET /app-config and PATCH /app-config/:key already asked
// for these keys (alongside Notification Templates, which shares the routes),
// but the tile declared no actions, so nobody could hold them and only
// SUPER_ADMIN could use the page. Bridged from system.permissions.manage, which
// no default role but SUPER_ADMIN holds, so nobody else gains anything.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
// TAFSD-531: AI Assistant (MCP). Lets a person issue their own access tokens
// and connect an AI assistant to /api/v1/mcp. It grants no data by itself:
// each MCP tool mirrors an existing route, and that route's own tile and
// action decide whether the person sees the tool. Its own capability (which
// maps to no CASL subject) and no legacy bridge: like every web tile it is
// default-deny and granted per person, and no role baseline carries it.
const AI_ASSISTANT_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Connect an AI assistant', description: 'Issue and revoke their own MCP tokens. The assistant sees only what the person can already see.', default: true },
];

// TAFSD-615: MCP Docs. A read-only page in the webapp explaining how to
// connect Claude or ChatGPT to the AI Assistant and what each MCP tool reads,
// with an A4 PDF. It reaches no data and calls no route of its own. Its own
// tile, separate from AI Assistant (MCP), so people who decide on or support
// the assistant can read it without being able to connect one. Default-deny,
// granted per person, no legacy bridge. Holders of the AI Assistant tile read
// the same guide from their AI Assistant page (/system/ai-assistant/docs).
const MCP_DOCS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Read the MCP docs', description: 'How to connect Claude or ChatGPT to TAFSync, and what each assistant tool can read', default: true },
];

// TAFSD-614: API Docs. Read-only documentation of the external APIs TAFS runs
// (attendance machines, UBL). Sensitive enough to be its own grant: it lays out
// unauthenticated device routes and the bank's payment contract. No legacy bridge.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const API_DOCS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Read the API docs', description: 'Attendance machine and UBL API documentation, and their PDFs', default: true },
];

// TAFSD-616: the Guide tile (the TAFSync user manual as PDFs). One action:
// reading and downloading. Sub-permissions do not extend themselves: a new
// route on GuideController needs its own action here (see TileManifestEntry.actions).
const USER_GUIDE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Read and download the guide', description: 'Browse the user manual and download any section, the whole manual or several sections as one PDF', default: true },
];

const DEVELOPER_SETTINGS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Developer Settings', description: 'See app versions, maintenance mode and system switches', default: true },

  { id: 'edit', label: 'Change developer settings', description: 'Includes maintenance mode, which locks every user out of the apps', implies: ['view'] },
];

// The five "policy" tiles all list hr.policies.manage, which the generic mapper
// turns into manage on Policy, Calendar and ClassAttendanceMode. Four of them
// bridge from it, so everyone who holds those tiles keeps every action. The
// Academic Calendar does NOT: every calendar write used to be locked to
// SUPER_ADMIN by a raw role check, so bridging would have handed those writes
// to every hr.policies.manage holder (CAMPUS_ADMIN). It has no bridge, so
// `manage` is held by nobody but SUPER_ADMIN until one grants it.
// Saturday Schedules and Shift Overrides had only JwtStaffGuard at the
// controller (no tile or capability check). Their services restricted writes --
// and, for Saturday, the list too -- to SUPER_ADMIN and CAMPUS_ADMIN by role,
// which could never be delegated; they now also accept a holder of the tile's
// action. Shift Overrides' list had no check at all.
// Shift Overrides, and the calendar's list / bulk-employees / delete routes, are
// ALSO used by ShiftHolidayOverridesPanel (the Shift Overrides page and the
// Employee Directory's shift-overrides tab), so those routes accept the
// directory's shift_overrides.view / .edit as well.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SATURDAY_SCHEDULES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Saturday Schedules', default: true },

  { id: 'manage', label: 'Create and delete Saturday schedules', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SHIFT_OVERRIDES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Shift Overrides', default: true },

  { id: 'manage', label: 'Create and delete shift overrides and staff holidays', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ACADEMIC_CALENDAR_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Academic Calendar', description: 'See holidays and events, and the notification reports', default: true },

  { id: 'manage', label: 'Edit the calendar', description: 'Create, bulk-create, change and delete days, and sync attendance', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ATTENDANCE_SETTINGS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Attendance Settings', description: 'See policy sets and their rules', default: true },

  { id: 'sets.manage', label: 'Create, edit and delete policy sets', implies: ['view'] },
  { id: 'rules.manage', label: 'Create, edit and delete policy rules', implies: ['view'] },
  { id: 'schedules.manage', label: 'Create, edit and delete class check-in schedules', implies: ['view'] },
  { id: 'recompute', label: 'Recompute late status', description: 'Rewrites attendance for a campus over a date range', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const CLASS_MODES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Class Modes', default: true },

  { id: 'manage', label: 'Set or clear a class\'s attendance mode', implies: ['view'] },
];

// Student attendance tiles. Their routes carried only a policy check (Read /
// Update on RollSession), so each of the four bridges from
// attendance.student.rollcall.mark, which the tiles already require (every tile
// here lists it), so nobody who holds a tile loses anything. Each route is called
// by exactly one of Student Attendance, its Cycle view or Quick Check-In; the
// roll-session routes are shared with the Timetables page's roll-marking mode.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const STUDENT_ATTENDANCE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Student Attendance', description: 'See the summary, dashboard and a student\'s timeline', default: true },

  { id: 'mark', label: 'Mark student attendance in bulk', implies: ['view'] },
  { id: 'resolve', label: 'Resolve a student\'s attendance for a day', description: 'Overrides what the device recorded', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const STUDENT_ATTENDANCE_CYCLE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Student Attendance by Cycle', description: 'See the cycle matrix', default: true },

  { id: 'export', label: 'Export the cycle matrix', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ALEVEL_ROLL_CALL_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open A-Level Roll Call', description: 'See roll sessions', default: true },

  { id: 'mark', label: 'Create, update and revert roll sessions', implies: ['view'] },
  { id: 'skip', label: 'Skip a roll session', implies: ['view'] },
];

// ZK Device Logs. Every staff-facing route (the logs, the global mapping list,
// pin lookup, unmapped pins, collision check, simulate-scan, deleting a mapping,
// and all four scan-resolution routes) was locked to SUPER_ADMIN by a raw role
// check, so none of it could be delegated. They now take these actions.
// Deliberately NO legacy bridge: the tile's capability is
// system.permissions.manage, so bridging would hand SUPER_ADMIN-only powers to
// every holder of that capability. Creating or editing ONE person's mapping is
// also done from the Employee and Student Directory biometric tabs, so those
// routes keep their policy check and carry no action here. All of these reach
// every campus at once, so they also need an unrestricted caller. The device
// protocol endpoints (/iclock/*) are the hardware's own and are untouched.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
// TAFSD-556: biometric check-ins by students who are no longer enrolled (LEFT,
// EXPELLED, GRADUATED). Its own tile; like every web tile it is default-deny and
// granted per person, with no legacy capability bridging into it. `alerts` is a
// separate tick because it sends a live notification to the holder for every
// such student at their campus (once per student per day).
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const NON_ENROLLED_CHECK_INS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Not Enrolled Check-ins', description: 'See students who left, were expelled or graduated but still scanned in', default: true },

  { id: 'export', label: 'Export the report to Excel', implies: ['view'] },
  { id: 'alerts', label: 'Alerts when one checks in', description: 'An in-app and push alert the first time each such student scans in that day, for students within your scope (campus, segment, class). Super admins get these unless denied here', implies: ['view'] },
];

const ZK_DEVICE_LOGS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open ZK Device Logs', description: 'See the raw device push log', default: true },

  { id: 'mappings.view', label: 'See device mappings and unmapped pins', description: 'The global mapping list, pin lookup, collision check and drift report', implies: ['view'] },
  { id: 'mappings.delete', label: 'Delete a device mapping', description: 'Releases every scan the mapping owned and rebuilds daily attendance', implies: ['view'] },
  { id: 'simulate', label: 'Simulate a scan', implies: ['view'] },
  { id: 'resolve', label: 'Re-resolve scan attribution', description: 'Rebuilds who each scan belongs to; reaches every campus', implies: ['view'] },
];

// Timetables and Teaching Groups both list hr.timetable.view AND
// hr.timetable.manage as their tile capabilities, so anyone who holds either
// tile already holds the manage capability the routes' policy checks needed.
// Both bridge from hr.timetable.manage; a bare grant therefore gives the whole
// tile and a SUPER_ADMIN narrows by denying individual actions.
// Timetables: the page's own reads and writes carry these actions. Routes with
// no webapp caller (`blocks`, `day-slots`, `teachers/:id/...`) and the one the
// A-Level Roll Call page also reads (`group-day-slots`) are left to their
// policy check, as is the subject LIST that Teaching Groups also uses.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const TIMETABLES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Timetables', description: 'See the period list and the class and group grids', default: true },

  { id: 'periods.manage', label: 'Edit the period definitions', implies: ['view'] },
  { id: 'slots.manage', label: 'Edit timetable slots and subjects', description: 'Add, change and remove a slot, and create subjects', implies: ['view'] },
];

// Teaching Groups: the /teaching-groups API is used only by this page.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const TEACHING_GROUPS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Teaching Groups', description: 'See groups, their rosters and a student\'s subject enrolments', default: true },

  { id: 'manage', label: 'Create, edit and delete teaching groups', implies: ['view'] },
  { id: 'enroll', label: 'Enrol and remove students', implies: ['view'] },
];

// Section Allocation Rules is one page listed under two tiles
// (student.section_allocation and school-setup.section_allocation), so both
// carry this same action set and every route accepts either. Bridged from
// academic.campuses.edit, which the section-mapping route's Update Campus
// policy already required. The page reads its roster from GET /students and
// moves students with PATCH /students/:id/assignment, both Student Directory
// routes, so those now also accept this tile's `view` / `move`.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SECTION_ALLOCATION_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Section Allocation Rules', description: 'See each campus\'s sections, their rules and the students in them', default: true },

  { id: 'rules.edit', label: 'Edit section rules', description: 'Activate a section at a campus and change its allocation settings', implies: ['view'] },
  { id: 'move', label: 'Move students between sections', implies: ['view'] },
];

// Registration (the full admission form). Both writes already carried a CASL
// policy (Create / Update on Student), so the bridge preserves exactly who
// could do them: every capability that the generic mapper turns into "manage
// Student" (a registration.create, an enrollment.complete, or a
// directory.edit). A role holding only students.registration.view keeps the
// read-only side. by-cc, guardians/by-cnic and sibling-discount/family (the
// sibling discount shown once a family is found, TAFSD-757) are called only by
// the registration and admission-form pages, so they take `view`.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const REGISTRATION_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Registration', description: 'Look up an admission by CC, an existing guardian by CNIC, and the sibling discount for a found family', default: true },

  { id: 'register', label: 'Register an admission', description: 'Create the student, guardians and family, or complete a quick admission', implies: ['view'] },
  { id: 'admission_form', label: 'Submit the comprehensive admission form', implies: ['view'] },
];

// Quick Registration: creating a quick admission, reading it back and uploading
// its photos were locked to SUPER_ADMIN by a raw role check in the controller,
// so it could never be delegated. They now sit behind `create`, which no role
// holds by default (deliberately NO legacyFullAccessCapabilities bridge: nobody
// but SUPER_ADMIN could do this before, so nobody inherits it). A SUPER_ADMIN
// grants it per role or person in People & Access. The deposit slip is also
// printed from the Student Directory's Certificates tab, so it carries no
// action of this tile; it is scoped instead.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const QUICK_REGISTRATION_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Quick Registration', default: true },

  { id: 'create', label: 'Register a quick admission', description: 'Create the admission, read it back, and upload the student and guardian photographs', implies: ['view'] },
];

// EnrollmentController had only JwtStaffGuard: no policy check of any kind, so
// every logged-in staff member could enroll a student or flip their pursuit
// status. Bridged from students.enrollment.complete ("Complete admission"),
// the capability that names this power. A role holding only
// students.enrollment.view (e.g. PRINCIPAL) keeps the list but loses
// enroll / pursuit_status until a SUPER_ADMIN grants them.
// The certificate, admission-order and houses routes are ALSO used by Student
// Directory tabs and the Register page, so they carry no action of this tile.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ENROLLMENTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Enrollments', description: 'See the admission candidates and the suggested GR number and house', default: true },

  { id: 'enroll', label: 'Complete an admission', description: 'Enroll a student with a final GR number and house', implies: ['view'] },
  { id: 'pursuit_status', label: 'Mark a candidate as not pursuing', implies: ['view'] },
];

// The House Balancer page is listed under two tiles (student.house_balancer and
// school-setup.house_balancer), so both carry this same action set and every
// route accepts either. Bridged from academic.campuses.edit, which is exactly
// what the routes' existing "Update Campus" policy already required.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const HOUSE_BALANCER_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open House Balancer', description: 'See the rebalance history', default: true },

  { id: 'preview', label: 'Preview a rebalance', description: 'Compute the proposed moves without applying them', implies: ['view'] },
  { id: 'apply', label: 'Apply a rebalance', description: 'Reassigns students to houses', implies: ['view'] },
];

// Bulk promotion shares POST /students/promotion/bulk and the GR-suggestion
// route with the Student Directory's `promote`, so those routes accept either.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const ACADEMIC_ACTIONS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Academic Actions', default: true },

  { id: 'promote', label: 'Promote students in bulk', implies: ['view'] },
];

// Post-dated Cheques had no permission infrastructure at all: it borrowed
// finance.vouchers.view, which every voucher viewer holds, and was later locked
// to SUPER_ADMIN outright. It now has its own capability
// (finance.postdated_cheques.view, seeded but mapped to no role) and its own
// actions, so a SUPER_ADMIN can hand it to a role or a person in People &
// Access. There is deliberately NO legacyFullAccessCapabilities bridge: nobody
// held a dedicated permission before, so nobody inherits any of this.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const POSTDATED_CHEQUES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Post-dated Cheques', description: 'See the cheque list, due and overdue alerts, and a student\'s cheques', default: true },

  { id: 'create', label: 'Record a cheque', implies: ['view'] },
  { id: 'update_status', label: 'Mark a cheque cashed, bounced, returned or cancelled', implies: ['view'] },
  { id: 'delete', label: 'Delete a cheque record', implies: ['view'] },
];

// bank-accounts.controller.ts previously had NO capability check at all
// (JwtStaffGuard only) — any logged-in staff could create/edit/delete a bank
// account. `finance.banks.edit` was in the permission catalog but assigned to
// no role, so the real check now locks writes to SUPER_ADMIN until it's
// deliberately granted (decided over silently seeding it onto whatever roles
// happened to hold `finance.banks.view`, which was never actually checked).
// GET /bank-accounts (list) is deliberately left uncovered here — it's read
// by fee-challan, the deposit page and the Vouchers page just to populate a
// bank picker, unrelated to who may administer bank accounts.
// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const BANKS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View bank accounts', default: true },

  { id: 'create', label: 'Add a bank account', implies: ['view'] },
  { id: 'edit', label: 'Edit a bank account', implies: ['view'] },
  { id: 'delete', label: 'Delete a bank account', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const FAMILIES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Family Directory', description: 'See the family list, search it, view stats, and open family records', default: true },

  { id: 'create', label: 'Create a family', description: 'Create a household manually or initialize from a student', implies: ['view'] },
  { id: 'edit', label: 'Edit family details', description: 'Household name, primary address, email and parent portal password', implies: ['view'] },
  { id: 'assign_student', label: 'Move / assign students', description: 'Assign or transfer students into a family household', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const PARENT_CHANGE_REQUESTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'Open Parent Change Requests', description: 'See pending and processed profile change requests', default: true },

  { id: 'process', label: 'Approve or reject requests', description: 'Process guardian and student profile change requests in full or partially', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const SUPPORT_TICKETS_ACTIONS: TileAction[] = [
  // respond + reassign are default: anyone holding communication.support_tickets.view
  // is a responder (principals, finance clerks, general respondent). Only
  // manage_replies stays opt-in — bridged from communication.support_tickets.approve.
  { id: 'view', label: 'Open Support Tickets', description: 'See assigned, queue, and closed support tickets', default: true },
  { id: 'respond', label: 'Send messages and close tickets', description: 'Post replies, attach files, and close resolved tickets', default: true, implies: ['view'] },
  { id: 'reassign', label: 'Claim, transfer, or forward tickets', description: 'Reassign tickets between staff members', default: true, implies: ['view'] },
  { id: 'manage_replies', label: 'Review and approve staff replies', description: 'Approve, edit, or reject pending staff replies before delivery to parents', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const EMPLOYEE_ATTENDANCE_CYCLE_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View cycle attendance', description: 'See employee lines and punch card matrix over date range', default: true },
  { id: 'export', label: 'Export cycle attendance', description: 'Export employee lines and punch matrix to Excel', implies: ['view'] },
  { id: 'mark', label: 'Resolve or edit attendance', description: 'Mark status, set clock-out times, and resolve missing punches', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const OBJECTIONS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View attendance objections', description: 'See pending and reviewed attendance disputes and stats', default: true },
  { id: 'review', label: 'Review attendance objections', description: 'Accept or reject employee attendance objections', implies: ['view'] },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const LEAVE_REQUESTS_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View leave requests', description: 'See pending, approved, and rejected leave applications', default: true },
  { id: 'approve', label: 'Approve, reject, or revoke leave', description: 'Review employee leave applications and revoke approved leaves', implies: ['view'] },
  // TAFSD-624: put an employee on leave without a request from them. Off by
  // default: the hr.leave.approve bridge does not confer it, only a tick does.
  { id: 'mark_leave', label: 'Mark leave for an employee', description: 'Put an employee in scope on any leave type for a day or a date range, saved already approved, without a request from them', implies: ['view'], explicitOnly: true },
];

// MAINTENANCE: adding a route/feature to this tile? Give it its own action above and @RequireAction it on the route -- new surfaces are not covered automatically. See the `actions` field doc on TileManifestEntry.
const NOTIFICATION_TEMPLATES_ACTIONS: TileAction[] = [
  { id: 'view', label: 'View notification templates', description: 'See push notification template texts and enabled/disabled status', default: true },

  { id: 'edit', label: 'Edit notification templates', description: 'Modify notification text, variables, and enable or disable notifications', implies: ['view'] },
];

/**
 * Source of truth for ERP tiles. The API catalog and effective-tile math
 * read this array from memory. On boot, AccessSync upserts the same rows
 * into `access_tiles` so pack/grant foreign keys have something to point at.
 * Edit this file (and seed a new capability key if needed) to split a tile
 * without a frontend deploy.
 */
export const TILES_MANIFEST: TileManifestEntry[] = [
  // ── Student & Profiling ──────────────────────────────────────────────────
  { id: 'student.quick_registration', module: 'student', label: 'Quick Registration', description: 'Unconfirmed admission intake', href: '/identity/quick-registration', capabilities: ['students.registration.view'], actions: QUICK_REGISTRATION_ACTIONS },
  { id: 'student.registration', module: 'student', label: 'Registration', description: 'New student intake', href: '/identity/register', capabilities: ['students.registration.view'], actions: REGISTRATION_ACTIONS, legacyFullAccessCapabilities: ['students.registration.create', 'students.enrollment.complete', 'students.directory.edit'] },
  { id: 'student.enrollments', module: 'student', label: 'Enrollments', description: 'Class and section assignment', href: '/enrollments', capabilities: ['students.enrollment.view'], actions: ENROLLMENTS_ACTIONS, legacyFullAccessCapabilities: ['students.enrollment.complete'] },
  { id: 'student.directory', module: 'student', label: 'Student Directory', description: 'Search all students', href: '/identity/students', capabilities: ['students.directory.view'], actions: STUDENT_DIRECTORY_ACTIONS, legacyFullAccessCapabilities: ['students.directory.edit'] },
  { id: 'student.documents', module: 'student', label: 'Student Documents', description: 'Every document on a student, with old versions kept', href: '/identity/documents', capabilities: ['students.directory.view'], actions: STUDENT_DOCUMENTS_ACTIONS },
  { id: 'student.families', module: 'student', label: 'Families', description: 'Guardian and contact info', href: '/families', capabilities: ['students.families.view'], actions: FAMILIES_ACTIONS, legacyFullAccessCapabilities: ['students.families.edit'] },
  { id: 'student.parent_change_requests', module: 'student', label: 'Parent Change Requests', description: 'Profile update approvals', href: '/parent-change-requests', capabilities: ['students.families.view'], actions: PARENT_CHANGE_REQUESTS_ACTIONS, legacyFullAccessCapabilities: ['students.families.edit'] },
  { id: 'student.transfers', module: 'student', label: 'Transfers', description: 'Inter-school movements', href: '/transfers', capabilities: ['academic.transfers.view'], actions: TRANSFERS_ACTIONS, legacyFullAccessCapabilities: ['academic.transfers.execute'] },
  { id: 'student.academic_actions', module: 'student', label: 'Academic Actions', description: 'Bulk promotions and actions', href: '/bulk-promote', capabilities: ['academic.bulk_promote.execute'], actions: ACADEMIC_ACTIONS_ACTIONS, legacyFullAccessCapabilities: ['academic.bulk_promote.execute'] },
  { id: 'student.section_allocation', module: 'student', label: 'Section Allocation Rules', description: 'Capacity and gender limits per campus/class/section', href: '/campuses/allocation-rules', capabilities: ['academic.campuses.view'], actions: SECTION_ALLOCATION_ACTIONS, legacyFullAccessCapabilities: ['academic.campuses.edit'] },
  { id: 'student.admission_tests', module: 'student', label: 'Admission Tests', description: 'Book Saturday admission tests, record results and set each class\'s test', href: '/admission-tests', capabilities: ['students.admission_tests.view'], actions: ADMISSION_TESTS_ACTIONS },
  { id: 'student.exam_documents', module: 'student', label: 'Exam Documents', description: 'Exam schedules, admit cards and statements of entry for students with dues cleared', href: '/exam-documents', capabilities: ['students.exam_documents.view'], actions: EXAM_DOCUMENTS_ACTIONS },
  { id: 'student.house_balancer', module: 'student', label: 'House Balancer', description: 'Random evenly balanced house redistribution', href: '/house-balancer', capabilities: ['academic.campuses.view'], actions: HOUSE_BALANCER_ACTIONS, legacyFullAccessCapabilities: ['academic.campuses.edit'] },

  // ── Finance ──────────────────────────────────────────────────────────────
  { id: 'finance.financial_reports', module: 'finance', group: 'Academic Fees', label: 'Financial Reports', description: 'Fee heads (accrual), deposits (cash), a collections summary (current, arrears, advance), a student x month fee matrix, and the defaulters list, with filters and exports', href: '/financial-reports', capabilities: ['system.analytics.view'], actions: FINANCIAL_REPORTS_ACTIONS, legacyFullAccessCapabilities: ['system.analytics.finalize'] },
  { id: 'finance.class_fee_schedule', module: 'finance', group: 'Academic Fees', label: 'Class Fee Schedule', description: 'Per-class fee configuration', href: '/classwise-fees-schedule', capabilities: ['fee_admin.classwise_schedule.view'], actions: CLASS_FEE_SCHEDULE_ACTIONS, legacyFullAccessCapabilities: ['fee_admin.classwise_schedule.edit'] },
  { id: 'finance.student_overrides', module: 'finance', group: 'Academic Fees', label: 'Student Overrides', description: 'Individual fee adjustments', href: '/studentwise-fees', capabilities: ['fee_admin.studentwise_schedule.view'], actions: STUDENT_OVERRIDES_ACTIONS, legacyFullAccessCapabilities: ['fee_admin.studentwise_schedule.edit'] },
  { id: 'finance.single_voucher', module: 'finance', group: 'Academic Fees', label: 'Single Voucher Issuance', description: 'Print individual fee slips', href: '/fee-challan', capabilities: ['finance.vouchers.view'], actions: SINGLE_VOUCHER_ACTIONS, legacyFullAccessCapabilities: ['finance.vouchers.generate_single'] },
  { id: 'finance.bulk_voucher', module: 'finance', group: 'Academic Fees', label: 'Bulk Voucher Issuance', description: 'Generate multiple vouchers', href: '/bulk-voucher', capabilities: ['finance.vouchers.generate_bulk'], actions: BULK_VOUCHER_ACTIONS, legacyFullAccessCapabilities: ['finance.vouchers.generate_bulk'] },
  { id: 'finance.voucher_runs', module: 'finance', group: 'Academic Fees', label: 'Voucher Runs', description: 'Monthly issuance: hold vouchers for students with unpaid dues and issue them when they pay', href: '/voucher-runs', capabilities: ['finance.voucher_runs.view'], actions: VOUCHER_RUNS_ACTIONS },
  { id: 'finance.vouchers', module: 'finance', group: 'Academic Fees', label: 'Vouchers', description: 'All issued vouchers', href: '/vouchers', capabilities: ['finance.vouchers.view'], actions: VOUCHERS_ACTIONS, legacyFullAccessCapabilities: ['finance.vouchers.generate_single', 'finance.vouchers.generate_bulk', 'finance.vouchers.download', 'finance.vouchers.split_partial'] },
  { id: 'finance.pending_release', module: 'finance', group: 'Academic Fees', label: 'Pending Release', description: 'Held vouchers awaiting parent visibility', href: '/pending-release', capabilities: ['finance.vouchers.release'], actions: PENDING_RELEASE_ACTIONS, legacyFullAccessCapabilities: ['finance.vouchers.release'] },
  { id: 'finance.payment_history', module: 'finance', group: 'Academic Fees', label: 'Payment History', description: 'Payment transaction log', href: '/payment-history', capabilities: ['finance.vouchers.view'], actions: PAYMENT_HISTORY_ACTIONS, legacyFullAccessCapabilities: ['finance.vouchers.download'] },
  { id: 'finance.receive_deposit', module: 'finance', group: 'Academic Fees', label: 'Receive Deposit', description: 'Record cash and cheque deposits', href: '/vouchers/deposit', capabilities: ['finance.deposits.record'], actions: RECEIVE_DEPOSIT_ACTIONS, legacyFullAccessCapabilities: ['finance.deposits.record'] },
  { id: 'finance.family_credit', module: 'finance', group: 'Academic Fees', label: 'Family Credit', description: 'Credit families hold from overpayments: balances, history, add, deduct, refund and move', href: '/family-credit', capabilities: ['finance.family_credit.view'], actions: FAMILY_CREDIT_ACTIONS },
  { id: 'finance.postdated_cheques', module: 'finance', group: 'Academic Fees', label: 'Post-dated Cheques', description: 'Cheque tracking and alerts', href: '/postdated-cheques', capabilities: ['finance.postdated_cheques.view'], actions: POSTDATED_CHEQUES_ACTIONS },

  // ── Extracurricular Fees (TAFSD-605) ─────────────────────────────────────
  { id: 'extracurricular.fee_heads', module: 'finance', group: 'Extracurricular Fees', label: 'EC Fee Types', description: 'Extracurricular heads: name, monthly or one-time, and the months they fall in', href: '/extracurricular/fee-heads', capabilities: ['extracurricular.fee_heads.view'], actions: EC_FEE_HEADS_ACTIONS },
  { id: 'extracurricular.class_schedule', module: 'finance', group: 'Extracurricular Fees', label: 'EC Class Fee Schedule', description: "Each extracurricular head's amount per class and academic year", href: '/extracurricular/class-schedule', capabilities: ['extracurricular.class_schedule.view'], actions: EC_CLASS_SCHEDULE_ACTIONS },
  { id: 'extracurricular.student_charges', module: 'finance', group: 'Extracurricular Fees', label: 'EC Student Overrides', description: 'What each student is charged for extracurricular heads, one by one or in bulk', href: '/extracurricular/student-charges', capabilities: ['extracurricular.student_charges.view'], actions: EC_STUDENT_CHARGES_ACTIONS },
  { id: 'extracurricular.single_voucher', module: 'finance', group: 'Extracurricular Fees', label: 'EC Single Voucher Issuance', description: "Issue one extracurricular voucher from a student's unissued charges", href: '/extracurricular/single-voucher', capabilities: ['extracurricular.single_voucher.view'], actions: EC_SINGLE_VOUCHER_ACTIONS },
  { id: 'extracurricular.bulk_voucher', module: 'finance', group: 'Extracurricular Fees', label: 'EC Bulk Voucher Issuance', description: 'Issue extracurricular vouchers to many students at once and print them as one PDF', href: '/extracurricular/bulk-voucher', capabilities: ['extracurricular.bulk_voucher.view'], actions: EC_BULK_VOUCHER_ACTIONS },
  { id: 'extracurricular.vouchers', module: 'finance', group: 'Extracurricular Fees', label: 'EC Vouchers', description: 'Every extracurricular voucher: state, challans, reissue, waive, delete and export', href: '/extracurricular/vouchers', capabilities: ['extracurricular.vouchers.view'], actions: EC_VOUCHERS_ACTIONS },
  { id: 'extracurricular.receive_deposit', module: 'finance', group: 'Extracurricular Fees', label: 'EC Receive Deposit', description: 'Record full or partial payments against extracurricular vouchers', href: '/extracurricular/receive-deposit', capabilities: ['extracurricular.receive_deposit.view'], actions: EC_RECEIVE_DEPOSIT_ACTIONS },
  { id: 'extracurricular.payment_history', module: 'finance', group: 'Extracurricular Fees', label: 'EC Payment History', description: "A student's extracurricular vouchers and payments; reverse the latest payment", href: '/extracurricular/payment-history', capabilities: ['extracurricular.payment_history.view'], actions: EC_PAYMENT_HISTORY_ACTIONS },
  { id: 'extracurricular.reports', module: 'finance', group: 'Extracurricular Fees', label: 'EC Financial Reports', description: 'Extracurricular summary by head, outstanding and lapsed balances, and payments, with exports', href: '/extracurricular/reports', capabilities: ['extracurricular.reports.view'], actions: EC_REPORTS_ACTIONS },
  // TAFSD-697: which open EC voucher UBL is shown first by CC, once school fees are clear. Super admins only, by design.
  { id: 'extracurricular.ubl_order', module: 'finance', group: 'Extracurricular Fees', label: 'EC UBL Payment Order', description: "The order UBL collects a student's open extracurricular vouchers in, once school fees are clear", href: '/extracurricular/ubl-order', capabilities: ['extracurricular.ubl_order.view'], superAdminOnly: true },

  // ── Communications ───────────────────────────────────────────────────────
  { id: 'communication.notice_board', module: 'communication', label: 'Notice Board', description: 'Broadcast announcements', href: '/notice-board', capabilities: ['communication.send_announcements'], actions: NOTICE_BOARD_ACTIONS, legacyFullAccessCapabilities: ['communication.send_announcements'] },
  { id: 'communication.support_tickets', module: 'communication', label: 'Support Tickets', description: 'Issue tracking and resolution', href: '/support-tickets', capabilities: ['communication.support_tickets.view'], actions: SUPPORT_TICKETS_ACTIONS, legacyFullAccessCapabilities: ['communication.support_tickets.approve'] },
  { id: 'communication.notification_templates', module: 'communication', label: 'Notification Templates', description: 'Edit push notification text', href: '/admin/notification-templates', capabilities: ['communication.send_announcements', 'system.permissions.manage'], actions: NOTIFICATION_TEMPLATES_ACTIONS, legacyFullAccessCapabilities: ['system.permissions.manage'] },

  // ── HR & Payroll ─────────────────────────────────────────────────────────
  { id: 'hr.employee_directory', module: 'hr', label: 'Employee Directory', description: 'Staff profiles and records', href: '/hr/employees', capabilities: ['hr.employees.view'], actions: EMPLOYEE_DIRECTORY_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'hr.register_employee', module: 'hr', label: 'Register a Employee', description: 'Create new employee profile', href: '/hr/employees/new', capabilities: ['hr.employees.view'], actions: REGISTER_EMPLOYEE_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'hr.departments', module: 'hr', label: 'Departments', description: 'Departments and staff categories', href: '/hr/departments', capabilities: ['hr.employees.view'], actions: DEPARTMENTS_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'hr.payroll', module: 'hr', label: 'Payroll', description: 'Salary processing', href: '/hr/payroll', capabilities: ['hr.payroll.view'], actions: PAYROLL_ACTIONS, legacyFullAccessCapabilities: ['hr.payroll.manage'] },
  { id: 'hr.payroll_rules', module: 'hr', label: 'Payroll Rules', description: 'EOBI, SESSI & income tax rates', href: '/hr/payroll/rules', capabilities: ['hr.payroll.view'], actions: PAYROLL_RULES_ACTIONS, legacyFullAccessCapabilities: ['hr.payroll.manage'] },
  { id: 'hr.security_deposits', module: 'hr', label: 'Security Deposits', description: 'Caution money plans across employees', href: '/hr/security-deposits', capabilities: ['hr.employees.view'], actions: SECURITY_DEPOSITS_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'hr.employee_loans', module: 'hr', label: 'Employee Loans', description: 'Salary advance loans across employees', href: '/hr/employee-loans', capabilities: ['hr.employees.view'], actions: EMPLOYEE_LOANS_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'hr.salary_increments', module: 'hr', label: 'Salary Increments', description: 'Plan, review and apply salary increases in bulk', href: '/hr/salary-increments', capabilities: ['hr.employees.view'], actions: SALARY_INCREMENTS_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'hr.employee_notices', module: 'hr', label: 'Employee Notices', description: 'Broadcast announcements to staff by role', href: '/hr/notices', capabilities: ['communication.send_employee_announcements'], actions: EMPLOYEE_NOTICES_ACTIONS, legacyFullAccessCapabilities: ['communication.send_employee_announcements'] },

  // ── Attendance ───────────────────────────────────────────────────────────
  { id: 'attendance.employee_attendance_cycle', module: 'attendance', label: 'Employee Attendance by Cycle', description: 'Employee lines and punch matrix over a date range', href: '/hr/attendance-dashboard/cycle', group: 'Employees', capabilities: ['hr.payroll.view'], actions: EMPLOYEE_ATTENDANCE_CYCLE_ACTIONS, legacyFullAccessCapabilities: ['hr.payroll.manage', 'hr.payroll.view'] },
  { id: 'attendance.objections', module: 'attendance', label: 'Attendance Objections', description: 'Review employee attendance disputes', href: '/hr/objections', group: 'Employees', capabilities: ['hr.objections.review'], actions: OBJECTIONS_ACTIONS, legacyFullAccessCapabilities: ['hr.objections.review'] },
  { id: 'attendance.leave_requests', module: 'attendance', label: 'Leave Requests', description: 'Review employee leave applications', href: '/hr/leaves', group: 'Employees', capabilities: ['hr.leave.approve'], actions: LEAVE_REQUESTS_ACTIONS, legacyFullAccessCapabilities: ['hr.leave.approve'] },
  { id: 'attendance.student_attendance', module: 'attendance', label: 'Student Attendance', description: 'Per-class attendance records', href: '/hr/student-attendance-dashboard', group: 'Students', capabilities: ['attendance.student.rollcall.mark', 'attendance.student.rollcall.view'], actions: STUDENT_ATTENDANCE_ACTIONS, legacyFullAccessCapabilities: ['attendance.student.rollcall.mark'] },
  { id: 'attendance.student_attendance_cycle', module: 'attendance', label: 'Student Attendance by Cycle', description: 'Student lines and punch matrix over a date range', href: '/hr/student-attendance-dashboard/cycle', group: 'Students', capabilities: ['attendance.student.rollcall.mark', 'attendance.student.rollcall.view'], actions: STUDENT_ATTENDANCE_CYCLE_ACTIONS, legacyFullAccessCapabilities: ['attendance.student.rollcall.mark'] },
  { id: 'attendance.non_enrolled_check_ins', module: 'attendance', label: 'Not Enrolled Check-ins', description: 'Students who left, were expelled or graduated but still scan in on a biometric device', href: '/attendance/non-enrolled-check-ins', group: 'Students', capabilities: ['attendance.non_enrolled_check_ins.view'], actions: NON_ENROLLED_CHECK_INS_ACTIONS },
  { id: 'attendance.alevel_roll_call', module: 'attendance', label: 'A-Level Roll Call', description: 'A-level section marking', href: '/hr/roll-call', group: 'Students', capabilities: ['attendance.student.rollcall.mark', 'attendance.student.rollcall.view'], actions: ALEVEL_ROLL_CALL_ACTIONS, legacyFullAccessCapabilities: ['attendance.student.rollcall.mark'] },
  { id: 'attendance.timetables', module: 'attendance', label: 'Timetables', description: 'Weekly schedules and O/A-Level makeup reschedules', href: '/hr/timetables', group: 'Scheduling', capabilities: ['hr.timetable.view', 'hr.timetable.manage'], actions: TIMETABLES_ACTIONS, legacyFullAccessCapabilities: ['hr.timetable.manage'] },
  { id: 'attendance.teaching_groups', module: 'attendance', label: 'Teaching Groups', description: 'Subject classes and student subject enrollment', href: '/hr/teaching-groups', group: 'Scheduling', capabilities: ['hr.timetable.view', 'hr.timetable.manage'], actions: TEACHING_GROUPS_ACTIONS, legacyFullAccessCapabilities: ['hr.timetable.manage'] },
  { id: 'attendance.saturday_schedules', module: 'attendance', label: 'Saturday Schedules', description: 'Mandatory teacher Saturdays', href: '/hr/saturday-schedules', group: 'Scheduling', capabilities: ['hr.policies.manage'], actions: SATURDAY_SCHEDULES_ACTIONS, legacyFullAccessCapabilities: ['hr.policies.manage'] },
  { id: 'attendance.shift_overrides', module: 'attendance', label: 'Shift Overrides', description: 'Override check-in/out time for a campus or segment on specific days', href: '/hr/shift-overrides', group: 'Scheduling', capabilities: ['hr.policies.manage'], actions: SHIFT_OVERRIDES_ACTIONS, legacyFullAccessCapabilities: ['hr.policies.manage'] },
  { id: 'attendance.academic_calendar', module: 'attendance', label: 'Academic Calendar', description: 'School year and events', href: '/hr/calendar', group: 'Scheduling', capabilities: ['hr.policies.manage'], actions: ACADEMIC_CALENDAR_ACTIONS },
  { id: 'attendance.settings', module: 'attendance', label: 'Attendance Settings', description: 'Rules and thresholds', href: '/hr/attendance-settings', group: 'Configuration', capabilities: ['hr.policies.manage'], actions: ATTENDANCE_SETTINGS_ACTIONS, legacyFullAccessCapabilities: ['hr.policies.manage'] },
  { id: 'attendance.class_modes', module: 'attendance', label: 'Class Modes', description: 'Online / offline configuration', href: '/hr/class-modes', group: 'Configuration', capabilities: ['hr.policies.manage'], actions: CLASS_MODES_ACTIONS, legacyFullAccessCapabilities: ['hr.policies.manage'] },
  { id: 'attendance.zk_device_logs', module: 'attendance', label: 'ZK Device Logs', description: 'Biometric device data', href: '/attendance/zk-device-logs', group: 'Configuration', capabilities: ['system.permissions.manage'], actions: ZK_DEVICE_LOGS_ACTIONS },

  // ?? School Setup ?????????????????????????????????????????????????????????
  { id: 'school-setup.campuses', module: 'school-setup', label: 'Campuses', description: 'Branch locations and details', href: '/campuses', capabilities: ['academic.campuses.view'], actions: CAMPUSES_ACTIONS, legacyFullAccessCapabilities: ['academic.campuses.edit'] },
  { id: 'school-setup.classes', module: 'school-setup', label: 'Classes', description: 'Grade and year configuration', href: '/classes', capabilities: ['academic.classes.view'], actions: CLASSES_ACTIONS, legacyFullAccessCapabilities: ['academic.classes.edit'] },
  { id: 'school-setup.sections', module: 'school-setup', label: 'Sections', description: 'Class subdivisions', href: '/sections', capabilities: ['academic.sections.view'], actions: SECTIONS_ACTIONS, legacyFullAccessCapabilities: ['academic.sections.edit'] },
  { id: 'school-setup.houses', module: 'school-setup', label: 'Houses', description: 'Student house configuration', href: '/houses', capabilities: ['academic.campuses.view'], actions: HOUSES_ACTIONS, legacyFullAccessCapabilities: ['academic.campuses.edit'] },
  { id: 'school-setup.subjects', module: 'school-setup', label: 'Subjects', description: 'Subject catalogue, class subject trees per year and student electives', href: '/subjects', capabilities: ['academic.subjects.view'], actions: SUBJECTS_ACTIONS },
  { id: 'school-setup.exams', module: 'school-setup', label: 'Exams', description: 'Exam runs per class on the subject trees: subjects, marks and paper dates', href: '/exams', capabilities: ['academic.exams.view'], actions: EXAMS_ACTIONS },
  { id: 'school-setup.segments', module: 'school-setup', label: 'Segments', description: 'Wings that group classes and staff', href: '/segments', capabilities: ['academic.classes.view'], actions: SEGMENTS_ACTIONS, legacyFullAccessCapabilities: ['hr.employees.edit'] },
  { id: 'school-setup.special_categories', module: 'school-setup', label: 'Special Categories', description: 'Fee Endowment, Complementary and other student categories', href: '/special-categories', capabilities: ['academic.classes.view'], actions: SPECIAL_CATEGORIES_ACTIONS, legacyFullAccessCapabilities: ['academic.classes.edit'] },
  { id: 'school-setup.section_allocation', module: 'school-setup', label: 'Section Allocation Rules', description: 'Capacity and gender limits per campus/class/section', href: '/campuses/allocation-rules', capabilities: ['academic.campuses.view'], actions: SECTION_ALLOCATION_ACTIONS, legacyFullAccessCapabilities: ['academic.campuses.edit'] },
  { id: 'school-setup.house_balancer', module: 'school-setup', label: 'House Balancer', description: 'Random evenly balanced house redistribution', href: '/house-balancer', capabilities: ['academic.campuses.view'], actions: HOUSE_BALANCER_ACTIONS, legacyFullAccessCapabilities: ['academic.campuses.edit'] },
  { id: 'school-setup.fee_types', module: 'school-setup', label: 'Fee Types', description: 'Fee head definitions', href: '/fee-types', capabilities: ['fee_admin.fee_types.view'], actions: FEE_TYPES_ACTIONS, legacyFullAccessCapabilities: ['fee_admin.fee_types.edit'] },
  { id: 'school-setup.discount_presets', module: 'school-setup', label: 'Discount Presets', description: 'Standard discount templates', href: '/discount-presets', capabilities: ['fee_admin.fee_types.view'], actions: DISCOUNT_PRESETS_ACTIONS, legacyFullAccessCapabilities: ['fee_admin.fee_types.edit'] },
  { id: 'school-setup.banks', module: 'school-setup', label: 'Banks', description: 'Banking relationships', href: '/banks', capabilities: ['finance.banks.view'], actions: BANKS_ACTIONS, legacyFullAccessCapabilities: ['finance.banks.edit'] },

  // ?? TAFS Staff App ???????????????????????????????????????????????????????
  // One tile per permission-gated tab. The app checks the capability keys
  // directly (tafs-staff-app employee_portal_access.dart), so these ids are
  // for granting and display only -- renaming the KEYS would break the app.
  // Allowed for every employee through the "Employee self-service" system pack
  // (migration 20260916130000), and assigned automatically when an employee
  // profile gets a login.
  { id: 'staff_app.attendance', module: 'staff_app', surface: 'staff_app', label: 'Attendance', description: 'Own attendance calendar, day details and objections', href: 'staff-app://attendance', capabilities: ['attendance.self.view'] },
  { id: 'staff_app.timetable', module: 'staff_app', surface: 'staff_app', label: 'Timetable', description: 'Own weekly class schedule', href: 'staff-app://timetable', capabilities: ['hr.timetable.self_view'] },
  { id: 'staff_app.payroll', module: 'staff_app', surface: 'staff_app', label: 'Payroll', description: 'Own payslips (also needs payroll enabled on the employee)', href: 'staff-app://payroll', capabilities: ['payroll.self.view'] },
  { id: 'staff_app.leave', module: 'staff_app', surface: 'staff_app', label: 'Apply for Leave', description: 'Submit and track own leave requests', href: 'staff-app://leave', capabilities: ['hr.leave.apply'] },

  // ?? System ???????????????????????????????????????????????????????????????
  { id: 'system.people_access', module: 'system', label: 'People & Access', description: 'Create people, job assignment and ERP tile access', href: '/system/users', capabilities: ['system.users.view'], actions: PEOPLE_ACCESS_ACTIONS, legacyFullAccessCapabilities: ['system.users.edit', 'system.permissions.manage'] },
  { id: 'system.access_packs', module: 'system', label: 'Access Packs', description: 'Reusable tile bundles layered on top of roles', href: '/system/permissions', capabilities: ['system.permissions.manage'], actions: ACCESS_PACKS_ACTIONS, legacyFullAccessCapabilities: ['system.permissions.manage'] },
  { id: 'system.activity_logs', module: 'system', label: 'Activity Logs', description: 'Full audit log across all modules', href: '/system/logs', capabilities: ['system.users.view'], actions: ACTIVITY_LOGS_ACTIONS, legacyFullAccessCapabilities: ['system.users.view'] },
  { id: 'system.backups', module: 'system', label: 'Database Backups', description: 'Data backup management', href: '/admin/backups', capabilities: ['system.backups.view'], actions: BACKUPS_ACTIONS },
  // TAFSD-327: who reports to whom. Super admins only, by design: permissions
  // will follow this tree, so nobody inside it may edit it.
  { id: 'system.reporting_hierarchy', module: 'system', label: 'Reporting Hierarchy', description: 'Set who reports to whom', href: '/system/reporting-hierarchy', capabilities: ['system.permissions.manage'], superAdminOnly: true },
  { id: 'system.ai_assistant', module: 'system', label: 'AI Assistant (MCP)', description: 'Connect an AI assistant with your own access, through personal tokens', href: '/system/ai-assistant', capabilities: ['system.ai_assistant.use'], actions: AI_ASSISTANT_ACTIONS },
  { id: 'system.mcp_docs', module: 'system', label: 'MCP Docs', description: 'How to connect Claude or ChatGPT to TAFSync and what each assistant tool reads', href: '/system/mcp-docs', capabilities: ['system.mcp_docs.view'], actions: MCP_DOCS_ACTIONS },
  { id: 'system.api_docs', module: 'system', label: 'API Docs', description: 'How the attendance machines and UBL connect to TAFSync', href: '/system/api-docs', capabilities: ['system.api_docs.view'], actions: API_DOCS_ACTIONS },
  { id: 'system.user_guide', module: 'system', label: 'Guide', description: 'The TAFSync user manual: browse it and download any section as an A4 PDF', href: '/system/guide', capabilities: ['system.guide.view'], actions: USER_GUIDE_ACTIONS },
  { id: 'system.developer_settings', module: 'system', label: 'Developer Settings', description: 'Technical configuration', href: '/admin/developer', capabilities: ['system.permissions.manage'], actions: DEVELOPER_SETTINGS_ACTIONS, legacyFullAccessCapabilities: ['system.permissions.manage'] },
];

/** Exported so employee-field-tab-map.spec.ts can assert the map lines up. */
export const EMPLOYEE_DIRECTORY_ACTIONS_FOR_TEST = EMPLOYEE_DIRECTORY_ACTIONS;

/** The system pack that carries every staff_app tile for all employees. */
export const EMPLOYEE_SELF_SERVICE_PACK = 'Employee self-service';

export const MANIFEST_TILE_IDS = new Set(TILES_MANIFEST.map((t) => t.id));

/** Global address of a sub-permission. */
export function actionKey(tileId: string, actionId: string): string {
  return `${tileId}#${actionId}`;
}

/**
 * Stands for "every action of this tile" inside an `actions` claim.
 *
 * Why it exists: `actions` rides on the JWT, the JWT rides in the `tafs_access`
 * cookie, and browsers drop a cookie over 4096 bytes silently -- the user then
 * looks logged out with nothing in the logs. A user holding a tile's legacy
 * bridge holds every one of its actions, and spelling all 28 of them out cost
 * ~1KB on its own. One wildcard says the same thing in 24 bytes.
 *
 * Only the two READERS of the claim understand it (TileActionGuard and the
 * webapp's useTileAccess). Everything that reasons about individual actions --
 * computeEffectiveAccess, the access catalog, the People & Access editor --
 * keeps working with the expanded list.
 */
export const ALL_ACTIONS_WILDCARD = '*';

/**
 * Losslessly shrinks an expanded action list for transport on the JWT: a tile
 * whose every manifest action is present collapses to `tileId#*`.
 *
 * Lossless because the wildcard is only emitted when the holder really does
 * have all of them, so `holds(tile#x)` gives the same answer either way.
 */
export function compactActionKeys(actionKeys: string[]): string[] {
  const held = new Set(actionKeys);
  const out: string[] = [];
  const collapsed = new Set<string>();

  for (const tile of TILES_MANIFEST) {
    const actions = tile.actions ?? [];
    if (actions.length < 2) continue; // nothing to save
    if (actions.every((a) => held.has(actionKey(tile.id, a.id)))) {
      out.push(actionKey(tile.id, ALL_ACTIONS_WILDCARD));
      collapsed.add(tile.id);
    }
  }

  for (const key of actionKeys) {
    const parsed = parseActionKey(key);
    // An unparseable or unknown key is passed through untouched rather than
    // dropped: this function must never be the thing that revokes access.
    if (parsed && collapsed.has(parsed.tileId)) continue;
    out.push(key);
  }
  return out;
}

/**
 * True when `held` (an actions claim, compacted or not) covers `wanted`.
 *
 * The one place the wildcard is interpreted on the server. Tokens issued
 * before compaction shipped carry expanded lists and still match on the first
 * check, so both shapes work for the 90 days they overlap.
 */
export function actionsCover(held: Set<string> | readonly string[], wanted: string): boolean {
  const set = held instanceof Set ? held : new Set(held);
  if (set.has(wanted)) return true;
  const parsed = parseActionKey(wanted);
  return parsed != null && set.has(actionKey(parsed.tileId, ALL_ACTIONS_WILDCARD));
}

/**
 * Whether a session holds a tile at all, for routes shared by many tiles
 * (@RequireAnyTile).
 *
 * A tile with sub-permissions is held exactly when its default action is in the
 * session's actions claim, which respects a SUPER_ADMIN's tile denial. A tile
 * with none yet, or a session issued before actions existed, is held when the
 * session carries every capability the tile lists -- the same rule the tile
 * itself is resolved by.
 */
export function userHoldsTile(
  user: { actions?: readonly string[]; permissions?: readonly string[] },
  tileId: string,
): boolean {
  const tile = TILES_MANIFEST.find((t) => t.id === tileId);
  if (!tile) return false;
  if (tile.actions && tile.actions.length > 0 && user.actions !== undefined) {
    const opener = tile.actions.find((a) => a.default)?.id ?? 'view';
    return actionsCover(user.actions, actionKey(tileId, opener));
  }
  const perms = new Set(user.permissions ?? []);
  return tile.capabilities.every((c) => perms.has(c));
}

export function parseActionKey(key: string): { tileId: string; actionId: string } | null {
  const at = key.indexOf('#');
  if (at <= 0 || at === key.length - 1) return null;
  return { tileId: key.slice(0, at), actionId: key.slice(at + 1) };
}

export const MANIFEST_ACTION_KEYS = new Set(
  TILES_MANIFEST.flatMap((t) => (t.actions ?? []).map((a) => actionKey(t.id, a.id))),
);

export const MANIFEST_EFFECTIVE_TILES = TILES_MANIFEST.map((t) => ({
  id: t.id,
  capabilities: t.capabilities,
  actions: (t.actions ?? []).map((a) => ({
    id: a.id,
    default: a.default ?? false,
    implies: a.implies ?? [],
    explicitOnly: a.explicitOnly ?? false,
  })),
  legacyFullAccessCapabilities: t.legacyFullAccessCapabilities ?? [],
  requiresExplicitAllow: (t.surface ?? 'web') === 'web',
  superAdminOnly: t.superAdminOnly ?? false,
}));

export const SUPER_ADMIN_ONLY_TILE_IDS = new Set(
  TILES_MANIFEST.filter((t) => t.superAdminOnly).map((t) => t.id),
);

export function catalogFromManifest() {
  const byModule = new Map<string, Array<TileManifestEntry & { sort_order: number }>>();
  TILES_MANIFEST.forEach((tile, sort_order) => {
    const list = byModule.get(tile.module) ?? [];
    list.push({ ...tile, sort_order });
    byModule.set(tile.module, list);
  });
  return {
    modules: [...byModule.entries()].map(([id, moduleTiles]) => ({
      id,
      tiles: moduleTiles.map((t) => ({
        id: t.id,
        module: t.module,
        label: t.label,
        description: t.description,
        href: t.href,
        group: t.group ?? null,
        surface: t.surface ?? 'web',
        sort_order: t.sort_order,
        capabilities: t.capabilities,
        super_admin_only: t.superAdminOnly ?? false,
        actions: (t.actions ?? []).map((a, i) => ({
          id: a.id,
          key: actionKey(t.id, a.id),
          label: a.label,
          description: a.description ?? null,
          default: a.default ?? false,
          implies: a.implies ?? [],
          sort_order: i,
        })),
      })),
    })),
  };
}
export const PEOPLE_ACCESS_ACTIONS_FOR_TEST = PEOPLE_ACCESS_ACTIONS;
