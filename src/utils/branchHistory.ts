export interface BranchHistoryEntry {
  id?: string;
  employeeId: string;
  employeeCode?: string;
  branchId: string;
  branchName: string;
  fromDate: string;
  toDate: string | null;
  reason?: string;
}

export interface BranchStint {
  branchId: string;
  branchName: string;
  from: string;
  to: string;
}

export interface ManagerBranchScope {
  branchId: string;
  name: string;
  employeeIds: string[];
  memberSince: Record<string, string>;
  formerMembers: Record<string, string>;
}

export const addDays = (value: string, days: number): string => {
  const parsed = new Date(`${value}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
};

export const todayInKolkata = (): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/** Start date for an employee's first branch: their joining date when valid and not in the future, else today. */
export const initialBranchStartDate = (dateOfJoining?: string): string => {
  const today = todayInKolkata();
  return dateOfJoining && /^\d{4}-\d{2}-\d{2}$/.test(dateOfJoining) && dateOfJoining <= today ? dateOfJoining : today;
};

export const groupHistoryByEmployee = (history: BranchHistoryEntry[]): Map<string, BranchHistoryEntry[]> => {
  const map = new Map<string, BranchHistoryEntry[]>();
  history.forEach((entry) => {
    const list = map.get(entry.employeeId) ?? [];
    list.push(entry);
    map.set(entry.employeeId, list);
  });
  map.forEach((list) => list.sort((a, b) => a.fromDate.localeCompare(b.fromDate)));
  return map;
};

const entriesFor = (history: BranchHistoryEntry[] | Map<string, BranchHistoryEntry[]>, employeeId: string): BranchHistoryEntry[] =>
  history instanceof Map
    ? history.get(employeeId) ?? []
    : history.filter((entry) => entry.employeeId === employeeId).sort((a, b) => a.fromDate.localeCompare(b.fromDate));

const covers = (entry: BranchHistoryEntry, date: string): boolean =>
  entry.fromDate <= date && (entry.toDate === null || date <= entry.toDate);

/**
 * Branch name the employee belonged to on `date`. Employees without any
 * history fall back to their current workLocation so pre-migration behaviour
 * is unchanged; dates outside every recorded stint return ''.
 */
export const branchOnDate = (
  history: BranchHistoryEntry[] | Map<string, BranchHistoryEntry[]>,
  employeeId: string,
  date: string,
  fallbackBranchName = '',
): string => {
  const entries = entriesFor(history, employeeId);
  if (entries.length === 0) return fallbackBranchName;
  return entries.find((entry) => covers(entry, date))?.branchName ?? '';
};

/**
 * Stints clipped to [from, to]. Employees without history get a single stint
 * at the fallback branch covering the whole range.
 */
export const stintsInRange = (
  history: BranchHistoryEntry[] | Map<string, BranchHistoryEntry[]>,
  employeeId: string,
  from: string,
  to: string,
  fallbackBranchName = '',
): BranchStint[] => {
  const entries = entriesFor(history, employeeId);
  if (entries.length === 0) return [{ branchId: '', branchName: fallbackBranchName, from, to }];
  return entries
    .filter((entry) => entry.fromDate <= to && (entry.toDate === null || entry.toDate >= from))
    .map((entry) => ({
      branchId: entry.branchId,
      branchName: entry.branchName,
      from: entry.fromDate > from ? entry.fromDate : from,
      to: entry.toDate !== null && entry.toDate < to ? entry.toDate : to,
    }));
};

export type StintFields = { stintFrom: string; stintTo: string };

/**
 * Report rows: one entry per branch stint overlapping [from, to] (filtered to
 * `location` when set), with workLocation set to that stint's branch.
 * Employees without history yield a single stint at their current workLocation.
 */
export const expandToStints = <T extends { id: string; workLocation?: string }>(
  employees: T[],
  history: BranchHistoryEntry[] | Map<string, BranchHistoryEntry[]>,
  from: string,
  to: string,
  location: string,
): (T & StintFields)[] =>
  employees.flatMap((employee) => stintsInRange(history, employee.id, from, to, employee.workLocation ?? '')
    .filter((stint) => !location || stint.branchName === location)
    .map((stint) => ({ ...employee, workLocation: stint.branchName, stintFrom: stint.from, stintTo: stint.to })));

export const outsideStint = (row: StintFields, dateStr: string): boolean => dateStr < row.stintFrom || dateStr > row.stintTo;

/** True when the employee was at `location` on any day of [from, to]. */
export const wasAtBranchInRange = (
  history: BranchHistoryEntry[] | Map<string, BranchHistoryEntry[]>,
  employeeId: string,
  location: string,
  from: string,
  to: string,
  fallbackBranchName = '',
): boolean => stintsInRange(history, employeeId, from, to, fallbackBranchName).some((stint) => stint.branchName === location);

/**
 * Whether a Branch Manager's branch covers this employee for every day of
 * [fromDate, toDate]: current members from memberSince onward, former
 * members up to and including their last day.
 */
export const inManagerScope = (
  scope: Pick<ManagerBranchScope, 'employeeIds' | 'memberSince' | 'formerMembers'>,
  employeeId: string,
  fromDate: string,
  toDate: string = fromDate,
): boolean => {
  if (scope.employeeIds.includes(employeeId)) {
    const since = scope.memberSince[employeeId];
    if (!since || fromDate >= since) return true;
  }
  const lastDay = scope.formerMembers[employeeId];
  return Boolean(lastDay && toDate <= lastDay);
};

/** Employee ids a Branch Manager can see for some day in [fromDate, toDate]. */
export const managerEmployeeIdsInRange = (
  scope: Pick<ManagerBranchScope, 'employeeIds' | 'memberSince' | 'formerMembers'>,
  fromDate: string,
  toDate: string,
): string[] => {
  const current = scope.employeeIds.filter((id) => {
    const since = scope.memberSince[id];
    return !since || since <= toDate;
  });
  const former = Object.entries(scope.formerMembers)
    .filter(([id, lastDay]) => !current.includes(id) && lastDay >= fromDate)
    .map(([id]) => id);
  return [...current, ...former];
};

/** Whether a Branch Manager can see this employee on a single date. */
export const managerCanSeeOnDate = (
  scope: Pick<ManagerBranchScope, 'employeeIds' | 'memberSince' | 'formerMembers'>,
  employeeId: string,
  date: string,
): boolean => inManagerScope(scope, employeeId, date, date);

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const dateMap = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' ? (value as Record<string, string>) : {};

export const toManagerBranchScope = (branchId: string, data: Record<string, unknown>): ManagerBranchScope => ({
  branchId,
  name: str(data.name),
  employeeIds: Array.isArray(data.employeeIds) ? (data.employeeIds as string[]) : [],
  memberSince: dateMap(data.memberSince),
  formerMembers: dateMap(data.formerMembers),
});

export const toBranchHistoryEntry = (id: string, data: Record<string, unknown>): BranchHistoryEntry => ({
  id,
  employeeId: str(data.employeeId),
  employeeCode: str(data.employeeCode),
  branchId: str(data.branchId),
  branchName: str(data.branchName),
  fromDate: str(data.fromDate),
  toDate: str(data.toDate) || null,
  reason: str(data.reason),
});
