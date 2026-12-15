export type BranchMembership = {
  employeeIds?: string[];
  memberSince?: Record<string, string>;
  formerMembers?: Record<string, string>;
};

/**
 * A branch covers an employee for [fromDate, toDate] when they are a current
 * member and the range starts on/after memberSince (absent = unrestricted), or
 * a former member and the range ends on/before their last day there.
 * Mirrors canManageBranchEmployee in firestore.rules and inManagerScope in
 * src/utils/branchHistory.ts.
 */
export const branchCoversEmployee = (
  branch: BranchMembership,
  employeeId: string,
  fromDate?: string,
  toDate?: string,
): boolean => {
  if ((branch.employeeIds ?? []).includes(employeeId)) {
    const since = branch.memberSince?.[employeeId];
    if (!since || !fromDate || fromDate >= since) return true;
  }
  const lastDay = branch.formerMembers?.[employeeId];
  return Boolean(lastDay && toDate && toDate <= lastDay);
};

export const addDays = (value: string, days: number): string => {
  const parsed = new Date(`${value}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
};

export const todayInKolkata = (now: Date = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
