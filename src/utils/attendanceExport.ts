import { collection, getDocs, query, orderBy, limit, where, startAfter, Timestamp } from 'firebase/firestore';
import { db } from '@/firebase/firebase';
import ExcelJS from 'exceljs';
import { timeToMinutes } from '@/utils/shiftAssignments';
import {
  assignSessionsToShifts,
  computeShiftMetrics,
  isNightTiming,
  pairPunchSessions,
  type PunchSession,
  type ShiftTiming,
  type TimedPunch,
} from '@/utils/shiftAttendance';
import { getStoredLeaveDates, type StoredLeaveRecord } from '@/utils/leaveLimits';
import { branchOnDate, expandToStints, groupHistoryByEmployee, outsideStint, wasAtBranchInRange, type BranchHistoryEntry } from '@/utils/branchHistory';
import { getAllBranchHistory } from '@/services/firestore/branchTransferService';

const loadBranchHistory = async (): Promise<Map<string, BranchHistoryEntry[]>> => groupHistoryByEmployee(await getAllBranchHistory());

const worksheetColumnLetter = (col: number): string => {
  let result = '';
  let n = col;
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
};

export const NO_LOCATION_LABEL = 'NO LOCATION';

const locationKey = (value: string | undefined | null): string => {
  const trimmed = (value ?? '').toString().trim();
  return trimmed || NO_LOCATION_LABEL;
};

export interface LocationGroup<T> {
  location: string;
  items: T[];
}

export const groupByLocation = <T>(
  items: T[],
  getLocation: (item: T) => string | undefined | null,
  getName: (item: T) => string
): LocationGroup<T>[] => {
  const groups = new Map<string, T[]>();
  items.forEach((item) => {
    const key = locationKey(getLocation(item));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  });
  return [...groups.entries()]
    .sort(([a], [b]) => {
      if (a === NO_LOCATION_LABEL) return 1;
      if (b === NO_LOCATION_LABEL) return -1;
      return a.localeCompare(b);
    })
    .map(([location, groupItems]) => ({
      location,
      items: groupItems.sort((x, y) => getName(x).localeCompare(getName(y))),
    }));
};

const sheetNameForLocation = (location: string, used: Set<string>): string => {
  const base = (location.replace(/[\\/?*[\]:]/g, ' ').trim() || 'Report').slice(0, 31);
  let name = base;
  let i = 2;
  while (used.has(name)) {
    const suffix = ` ${i++}`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name);
  return name;
};

interface RawPunch {
  id: string;
  deviceId?: number;
  deviceLogId?: string;
  direction?: string;
  logDate?: any;
  month?: number;
  sourceTable?: string;
  userId?: string;
  verificationMode?: string;
  year?: number;
}

const toDate = (logDate: any): Date | null => {
  if (!logDate) return null;
  if (logDate?.toDate) return logDate.toDate();
  if (logDate instanceof Date) return logDate;
  return null;
};

const SEARCH_LIMIT = 1000;

export interface MonthlyEmployeeReport {
  employee: any;
  code: string;
  name: string;
  location: string;
  dateLabels: string[];
  inTimes: string[];
  outTimes: string[];
  durations: string[];
  statuses: string[];
  totalDuration: string;
  overtimeDuration: string;
  lateDuration: string;
  earlyOutDuration: string;
}

export interface MonthlyReportData {
  locationLabel: string;
  formattedFromDate: string;
  formattedToDate: string;
  dateRange: string[];
  dateLabels: string[];
  employeeReports: MonthlyEmployeeReport[];
}


const formatTimeHHMM = (date: Date): string => {
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
};

const formatDurationMinutes = (totalMinutes: number): string => {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
};

const getLeaveCode = (type: string, reason: string): string => {
  if (type === 'weekoff') return 'WO';
  const r = (reason ?? '').toString().trim();
  if (!r) return '';
  const words = r.split(/\s+/).filter((w) => w.length > 0);
  const initials = words.map((w) => w[0].toUpperCase()).join('');
  return initials.slice(0, 4);
};

export const getMonthlyReportData = async (fromDate: string, exportToDate: string, location: string): Promise<MonthlyReportData | null> => {
  if (!fromDate || !exportToDate) return null;

  // Fetch all employees and build workLocationMap
  const [employeesSnapshot, branchHistory] = await Promise.all([getDocs(collection(db, 'employees')), loadBranchHistory()]);
  const employees: any[] = [];
  const workLocationMap: Record<string, string> = {};
  employeesSnapshot.forEach((doc) => {
    const data = doc.data();
    const empCode = data.employeeCode;
    if (empCode && data.workLocation) {
      workLocationMap[empCode] = data.workLocation;
    }
    employees.push({
      id: doc.id,
      employeeCode: data.employeeCode,
      employeeCodeInDevice: data.employeeCodeInDevice,
      employeeName: data.employeeName,
      designation: data.designation,
      workLocation: data.workLocation,
      employmentStatus: data.employmentStatus,
    });
  });

  // One row per branch stint in the range (filtered to the selected branch);
  // days outside a row's stint are left blank and excluded from its totals.
  const branchFilteredEmployees = expandToStints(employees, branchHistory, fromDate, exportToDate, location);

  // Get employee codes for filtering punches
  const employeeCodes = [...new Set(branchFilteredEmployees.flatMap((employee) =>
    [employee.employeeCode, employee.employeeCodeInDevice]
      .filter(Boolean)
      .map((code) => code.toString())
  ))];

  const punches = await fetchRawPunchesForEmployees(fromDate, exportToDate, employeeCodes);

  // Fetch leaves (including week offs) and build a per-employee, per-date abbreviation map
  const leavesSnapshot = await getDocs(collection(db, 'leaves'));
  const leaveMap: Record<string, Record<string, { code: string; duration: 'full_day' | 'half_day'; halfDayPeriod?: 'first_half' | 'second_half' }>> = {};
  leavesSnapshot.forEach((doc) => {
    const data = doc.data();
    const empCode = (data.employeeCode ?? '').toString().trim().toLowerCase();
    if (!empCode) return;

    const type = data.type ?? '';
    const reason = data.reason ?? '';
    const code = getLeaveCode(type, reason);
    if (!code) return;

    const leaveDates = new Set<string>();
    const dates: string[] = data.dates ?? [];
    if (dates.length > 0) {
      dates.forEach((d) => leaveDates.add(d));
    } else {
      const from = data.fromDate;
      const to = data.toDate;
      if (from && to) {
        const leaveStart = new Date(from + 'T00:00:00Z');
        const leaveEnd = new Date(to + 'T00:00:00Z');
        for (let d = new Date(leaveStart); d <= leaveEnd; d.setDate(d.getDate() + 1)) {
          leaveDates.add(d.toISOString().split('T')[0]);
        }
      }
    }

    if (!leaveMap[empCode]) leaveMap[empCode] = {};
    leaveDates.forEach((dateStr) => {
      if (dateStr >= fromDate && dateStr <= exportToDate) {
        const duration: 'full_day' | 'half_day' = data.duration === 'half_day' ? 'half_day' : 'full_day';
        const next = { code, duration, halfDayPeriod: data.halfDayPeriod };
        const existing = leaveMap[empCode][dateStr];
        if (!existing || duration === 'full_day') leaveMap[empCode][dateStr] = next;
      }
    });
  });

  // Fetch shifts for employee filtering
  const shiftsSnapshot = await getDocs(collection(db, 'shifts'));
  const shiftsByCode: Record<string, { fromDate: string; toDate: string; startTime: string; endTime: string }[]> = {};
  shiftsSnapshot.forEach((doc) => {
    const data = doc.data();
    const shiftEmployees: any[] = data.employees ?? [];
    shiftEmployees.forEach((emp) => {
      const code = (emp.employeeCode ?? '').toString().trim().toLowerCase();
      if (code) {
        if (!shiftsByCode[code]) shiftsByCode[code] = [];
        shiftsByCode[code].push({
          fromDate: emp.fromDate ?? '',
          toDate: emp.toDate ?? '',
          startTime: data.startTime ?? '',
          endTime: data.endTime ?? '',
        });
      }
    });
  });

  // Filter employees to those with at least one punch or an assigned shift in the date range
  const filteredEmployees = branchFilteredEmployees.filter((employee) => {
    const empCode = (employee.employeeCodeInDevice ?? employee.employeeCode ?? '').toString().trim().toLowerCase();
    if (!empCode) return false;

    const recordCodes = [employee.employeeCode, employee.employeeCodeInDevice]
      .filter(Boolean)
      .map((code) => code.toString().trim().toLowerCase());
    const hasPunch = punches.some((p) => {
      const punchDate = toDate(p.logDate)?.toISOString().split('T')[0];
      return recordCodes.includes((p.userId ?? '').trim().toLowerCase()) && Boolean(punchDate) && !outsideStint(employee, punchDate!);
    });
    if (hasPunch) return true;
    if ((employee.employmentStatus ?? '').toString().trim().toLowerCase() === 'inactive') return false;

    const shiftCode = (employee.employeeCode ?? empCode).toString().trim().toLowerCase();
    const shifts = shiftsByCode[shiftCode] ?? [];
    return shifts.some((s) => s.fromDate && s.toDate && s.fromDate <= employee.stintTo && s.toDate >= employee.stintFrom);
  });

  // Generate date range
  const startDate = new Date(fromDate + 'T00:00:00Z');
  const endDate = new Date(exportToDate + 'T00:00:00Z');
  const dateRange: string[] = [];
  const dateLabels: string[] = [];

  for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
    const dateStr = d.toISOString().split('T')[0];
    const day = String(d.getDate()).padStart(2, '0');
    const month = d.toLocaleDateString('en-GB', { month: 'short' });
    const year = String(d.getFullYear()).slice(-2);
    dateRange.push(dateStr);
    dateLabels.push(`${day}-${month}-${year}`);
  }

  const locationLabel = (location || 'All Locations').toUpperCase();
  const formattedFromDate = new Date(fromDate + 'T00:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const formattedToDate = new Date(exportToDate + 'T00:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

  const employeeReports: MonthlyEmployeeReport[] = [];

  for (const employee of filteredEmployees) {
    const empCode = (employee.employeeCodeInDevice ?? employee.employeeCode ?? '').toString().trim().toLowerCase();
    if (!empCode) continue;

    const recordCodes = [employee.employeeCode, employee.employeeCodeInDevice]
      .filter(Boolean)
      .map((code) => code.toString().trim().toLowerCase());
    const empPunches = punches.filter((p) => recordCodes.includes((p.userId ?? '').trim().toLowerCase()));
    const leaveCode = (employee.employeeCode ?? empCode).toString().trim().toLowerCase();
    const empLeaveMap = leaveMap[leaveCode] ?? {};

    const code = (employee.employeeCode ?? employee.employeeCodeInDevice ?? '').toString().toUpperCase();
    const name = (employee.employeeName ?? '').toString().toUpperCase();

    const inTimes: string[] = [];
    const outTimes: string[] = [];
    const durations: string[] = [];
    const statuses: string[] = [];
    let totalDurationMinutes = 0;
    let overtimeMinutes = 0;
    let lateMinutes = 0;
    let earlyOutMinutes = 0;
    const shiftCode = (employee.employeeCode ?? empCode).toString().trim().toLowerCase();
    const employeeShifts = shiftsByCode[shiftCode] ?? [];

    // Track punch IDs already claimed by a previous night-shift date
    const claimedPunchIds = new Set<string>();

    dateRange.forEach((dateStr) => {
      if (outsideStint(employee, dateStr)) {
        inTimes.push('');
        outTimes.push('');
        durations.push('');
        statuses.push('');
        return;
      }
      const dayPunches = empPunches.filter((p) => {
        if (claimedPunchIds.has(p.id)) return false;
        const d = toDate(p.logDate);
        if (!d) return false;
        return d.toISOString().split('T')[0] === dateStr;
      });

      const leave = empLeaveMap[dateStr];
      const halfDayStatus = leave?.duration === 'half_day'
        ? `${leave.code} / ${leave.halfDayPeriod === 'first_half' ? 'HD-1' : 'HD-2'}`
        : '';
      statuses.push(halfDayStatus && dayPunches.length === 0 ? `${halfDayStatus} / A` : halfDayStatus);

      if (leave?.duration === 'full_day') {
        inTimes.push(leave.code);
        outTimes.push(leave.code);
        durations.push(leave.code);
      } else if (dayPunches.length === 0) {
        inTimes.push('');
        outTimes.push('');
        durations.push('');
      } else {
        // All shifts covering this date (an employee may have several
        // non-overlapping same-day shifts).
        const dayShifts = employeeShifts.filter((item) => dateStr >= item.fromDate && dateStr <= item.toDate);
        const nightShifts = dayShifts.filter(isNightTiming);

        // For night shifts, also pull next-day OUT punches into this day
        if (nightShifts.length > 0) {
          const nextDay = new Date(dateStr + 'T00:00:00Z');
          nextDay.setUTCDate(nextDay.getUTCDate() + 1);
          const nextDateStr = nextDay.toISOString().split('T')[0];
          const cutoffMin = Math.max(...nightShifts.map((shift) => timeToMinutes(shift.endTime))) + 120;

          const nextDayOutPunches = empPunches.filter((p) => {
            if (claimedPunchIds.has(p.id)) return false;
            if (p.direction !== 'out') return false;
            const d = toDate(p.logDate);
            if (!d) return false;
            if (d.toISOString().split('T')[0] !== nextDateStr) return false;
            const pMin = d.getUTCHours() * 60 + d.getUTCMinutes();
            return pMin <= cutoffMin;
          });
          nextDayOutPunches.forEach((p) => {
            dayPunches.push(p);
            claimedPunchIds.add(p.id);
          });
        }

        const sortedPunches = dayPunches.sort((a, b) => {
          const dA = toDate(a.logDate);
          const dB = toDate(b.logDate);
          if (!dA || !dB) return 0;
          return dA.getTime() - dB.getTime();
        });

        const firstIn = sortedPunches.find((p) => p.direction === 'in')?.logDate;
        const lastOut = sortedPunches.filter((p) => p.direction === 'out').pop()?.logDate;
        const inDate = toDate(firstIn);
        const outDate = toDate(lastOut);

        inTimes.push(inDate ? formatTimeHHMM(inDate) : '');
        outTimes.push(outDate ? formatTimeHHMM(outDate) : '');

        if (inDate && outDate) {
          let diffMs = outDate.getTime() - inDate.getTime();
          if (diffMs < 0) {
            // Fallback: wall-clock wrap around midnight
            const inMin = inDate.getUTCHours() * 60 + inDate.getUTCMinutes();
            const outMin = outDate.getUTCHours() * 60 + outDate.getUTCMinutes();
            diffMs = (outMin + 24 * 60 - inMin) * 60 * 1000;
          }
          const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
          const diffMinutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
          const duration = `${String(diffHours).padStart(2, '0')}:${String(diffMinutes).padStart(2, '0')}`;
          durations.push(duration);
          totalDurationMinutes += diffHours * 60 + diffMinutes;
        } else {
          durations.push('');
        }

        // Per-shift late/early/overtime: sessions are attributed to the shift
        // whose start they are nearest, so each same-day shift is scored
        // against its own punches.
        const timed: TimedPunch[] = [];
        sortedPunches.forEach((p) => {
          const time = toDate(p.logDate);
          if (!time || (p.direction !== 'in' && p.direction !== 'out')) return;
          timed.push({ id: p.id, time, direction: p.direction });
        });
        const sessionsByShift = assignSessionsToShifts(pairPunchSessions(timed), dayShifts, dateStr);
        dayShifts.forEach((shift, index) => {
          const shiftSessions = sessionsByShift.get(index) ?? [];
          if (shiftSessions.length === 0) return;
          const sessionIns = shiftSessions.flatMap((s) => s.inPunches);
          const sessionOuts = shiftSessions.flatMap((s) => s.outPunches);
          const metrics = computeShiftMetrics(
            shift,
            sessionIns[0]?.time ?? null,
            sessionOuts[sessionOuts.length - 1]?.time ?? null,
            {
              skipLate: leave?.halfDayPeriod === 'first_half',
              skipEarlyOvertime: leave?.halfDayPeriod === 'second_half',
            },
          );
          lateMinutes += metrics.lateMinutes;
          earlyOutMinutes += metrics.earlyMinutes;
          overtimeMinutes += metrics.overtimeMinutes;
        });
      }
    });

    const totalDuration = formatDurationMinutes(totalDurationMinutes);

    employeeReports.push({
      employee,
      code,
      name,
      location: (employee.workLocation ?? '').toString(),
      dateLabels,
      inTimes,
      outTimes,
      durations,
      statuses,
      totalDuration,
      overtimeDuration: formatDurationMinutes(overtimeMinutes),
      lateDuration: formatDurationMinutes(lateMinutes),
      earlyOutDuration: formatDurationMinutes(earlyOutMinutes),
    });
  }

  return {
    locationLabel,
    formattedFromDate,
    formattedToDate,
    dateRange,
    dateLabels,
    employeeReports,
  };
};

const writeMonthlySheet = (
  worksheet: ExcelJS.Worksheet,
  locationLabel: string,
  formattedFromDate: string,
  formattedToDate: string,
  dateLabels: string[],
  employeeReports: MonthlyEmployeeReport[]
): void => {

    // Set column widths
    worksheet.getColumn(1).width = 50; // Column A row labels (increased for header text)
    for (let i = 2; i <= 1 + dateLabels.length; i++) {
      worksheet.getColumn(i).width = 10; // Date columns
    }
    for (let i = 2 + dateLabels.length; i <= 5 + dateLabels.length; i++) {
      worksheet.getColumn(i).width = 15;
    }
    for (let i = 6 + dateLabels.length; i <= 34; i++) {
      worksheet.getColumn(i).hidden = true;
    }

    let currentRow = 1;

    // Global Header Section
    // These are already destructured from reportData

    // Row 1: Location (merged, bold, centered, with mild background color)
    worksheet.mergeCells(`A${currentRow}:AA${currentRow}`);
    const locationCell = worksheet.getCell(`A${currentRow}`);
    locationCell.value = locationLabel;
    locationCell.font = { bold: true, size: 14, color: { argb: 'FF333333' } };
    locationCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7F3FF' } };
    locationCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    // Row 2: Report Title (merged, bold, centered, with mild background color)
    worksheet.mergeCells(`A${currentRow}:AA${currentRow}`);
    const titleCell = worksheet.getCell(`A${currentRow}`);
    titleCell.value = 'MONTHLY WORK DURATION REPORT';
    titleCell.font = { bold: true, size: 16, color: { argb: 'FF333333' } };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4F8' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    // Row 3: Date Range (merged, bold, centered, with mild background color)
    worksheet.mergeCells(`A${currentRow}:AA${currentRow}`);
    const dateRangeCell = worksheet.getCell(`A${currentRow}`);
    dateRangeCell.value = `${formattedFromDate.toUpperCase()} TO ${formattedToDate.toUpperCase()}`;
    dateRangeCell.font = { bold: true, size: 12, color: { argb: 'FF333333' } };
    dateRangeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0F8' } };
    dateRangeCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    // Empty row separator
    currentRow++;

    // Process each employee
    const totalColumn = 2 + dateLabels.length;
    const overtimeColumn = totalColumn + 1;
    const lateColumn = totalColumn + 2;
    const earlyOutColumn = totalColumn + 3;
    for (const empReport of employeeReports) {
      // Row 1: Metadata (Employee Code and Name - merged cells with reduced width)
      worksheet.mergeCells(`A${currentRow}:E${currentRow}`);
      const codeCell = worksheet.getCell(`A${currentRow}`);
      codeCell.value = `CODE: ${empReport.code}`;
      codeCell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      codeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
      codeCell.alignment = { horizontal: 'left', vertical: 'middle' };

      worksheet.mergeCells(`F${currentRow}:I${currentRow}`);
      const nameCell = worksheet.getCell(`F${currentRow}`);
      nameCell.value = `NAME: ${empReport.name}`;
      nameCell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      nameCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
      nameCell.alignment = { horizontal: 'left', vertical: 'middle' };
      currentRow++;

      // Row 2: Date labels
      const dateRow = worksheet.getRow(currentRow);
      dateLabels.forEach((label, i) => {
        dateRow.getCell(i + 2).value = label;
        dateRow.getCell(i + 2).font = { bold: true, size: 10, color: { argb: 'FF333333' } };
        dateRow.getCell(i + 2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F8FF' } };
        dateRow.getCell(i + 2).alignment = { horizontal: 'center', vertical: 'middle' };
      });
      const summaryHeaders = [
        [totalColumn, 'TOTAL'],
        [overtimeColumn, 'OT'],
        [lateColumn, 'LATE'],
        [earlyOutColumn, 'EARLY OUT'],
      ] as const;
      summaryHeaders.forEach(([column, label]) => {
        dateRow.getCell(column).value = label;
        dateRow.getCell(column).font = { bold: true, size: 10, color: { argb: 'FF333333' } };
        dateRow.getCell(column).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0F8' } };
        dateRow.getCell(column).alignment = { horizontal: 'center', vertical: 'middle' };
      });
      dateRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F8FF' } };
      currentRow++;

      // Initialize rows with labels in Column A
      const inTimeRow = worksheet.getRow(currentRow);
      inTimeRow.getCell(1).value = 'IN';
      inTimeRow.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      inTimeRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
      inTimeRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

      const outTimeRow = worksheet.getRow(currentRow + 1);
      outTimeRow.getCell(1).value = 'OUT';
      outTimeRow.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      outTimeRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
      outTimeRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

      const durationRow = worksheet.getRow(currentRow + 2);
      durationRow.getCell(1).value = 'DURATION';
      durationRow.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      durationRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
      durationRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

      const statusRow = worksheet.getRow(currentRow + 3);
      statusRow.getCell(1).value = 'STATUS';
      statusRow.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      statusRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F5F5' } };
      statusRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

      // Fill in data
      empReport.inTimes.forEach((value, i) => {
        const colIndex = i + 2;
        inTimeRow.getCell(colIndex).value = value;
        inTimeRow.getCell(colIndex).alignment = { horizontal: 'center', vertical: 'middle' };
      });
      empReport.outTimes.forEach((value, i) => {
        const colIndex = i + 2;
        outTimeRow.getCell(colIndex).value = value;
        outTimeRow.getCell(colIndex).alignment = { horizontal: 'center', vertical: 'middle' };
      });
      empReport.durations.forEach((value, i) => {
        const colIndex = i + 2;
        durationRow.getCell(colIndex).value = value;
        durationRow.getCell(colIndex).alignment = { horizontal: 'center', vertical: 'middle' };
      });
      empReport.statuses.forEach((value, i) => {
        const colIndex = i + 2;
        statusRow.getCell(colIndex).value = value;
        statusRow.getCell(colIndex).alignment = { horizontal: 'center', vertical: 'middle' };
      });

      const summaryValues = [
        [totalColumn, empReport.totalDuration],
        [overtimeColumn, empReport.overtimeDuration],
        [lateColumn, empReport.lateDuration],
        [earlyOutColumn, empReport.earlyOutDuration],
      ] as const;
      summaryValues.forEach(([column, value]) => {
        durationRow.getCell(column).value = value;
        durationRow.getCell(column).font = { bold: true, size: 11, color: { argb: 'FF333333' } };
        durationRow.getCell(column).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0F8' } };
        durationRow.getCell(column).alignment = { horizontal: 'center', vertical: 'middle' };
      });

      currentRow += 4;

      // Empty row separator between employees
      currentRow++;
    }

    // Apply borders to all populated cells
    const thinBorder = { style: 'thin' as const, color: { argb: 'FFCCCCCC' } };
    worksheet.eachRow((row) => {
      row.eachCell((cell) => {
        if (!cell.border) {
          cell.border = {
            top: thinBorder,
            left: thinBorder,
            bottom: thinBorder,
            right: thinBorder,
          };
        }
      });
    });
};

export const exportAttendanceReport = async (fromDate: string, exportToDate: string, location: string): Promise<void> => {
  const reportData = await getMonthlyReportData(fromDate, exportToDate, location);
  if (!reportData) return;

  const { formattedFromDate, formattedToDate, dateLabels, employeeReports } = reportData;

  try {
    const workbook = new ExcelJS.Workbook();
    const usedSheetNames = new Set<string>();
    const groups = employeeReports.length > 0
      ? groupByLocation(employeeReports, (r) => r.location, (r) => r.name)
      : [{ location: location || 'All Locations', items: [] as MonthlyEmployeeReport[] }];
    for (const group of groups) {
      const worksheet = workbook.addWorksheet(sheetNameForLocation(group.location, usedSheetNames));
      writeMonthlySheet(worksheet, group.location.toUpperCase(), formattedFromDate, formattedToDate, dateLabels, group.items);
    }

    // Generate Excel file
    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    link.setAttribute('download', `work_duration_report_${fromDate}_to_${exportToDate}.xlsx`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (error) {
    console.error('Error exporting data:', error);
  }
};

export interface DailyReportRecord {
  userId: string;
  employeeName: string;
  department: string;
  location: string;
  shift: string;
  date: string;
  inTime: string;
  outTime: string;
  workingDuration: string;
  lateMinutes: string;
  earlyMinutes: string;
  overtimeMinutes: string;
}

export interface DailyReportData {
  headers: string[];
  rows: DailyReportRecord[];
}

const fetchRawPunchesForEmployees = async (
  fromDate: string,
  exportToDate: string,
  employeeUserIds: string[]
): Promise<RawPunch[]> => {
  if (employeeUserIds.length === 0) return [];

  const baseConstraints: any[] = [orderBy('logDate', 'desc')];
  if (fromDate) {
    const fromTs = Timestamp.fromDate(new Date(fromDate + 'T00:00:00Z'));
    baseConstraints.push(where('logDate', '>=', fromTs));
  }
  if (exportToDate) {
    const toTs = Timestamp.fromDate(new Date(exportToDate + 'T23:59:59Z'));
    baseConstraints.push(where('logDate', '<=', toTs));
  }

  const seen = new Set<string>();
  const userIds: string[] = [];
  employeeUserIds.forEach((id) => {
    const trimmed = id.trim();
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    userIds.push(trimmed);
  });

  const allPunches: RawPunch[] = [];
  for (let i = 0; i < userIds.length; i += 30) {
    const chunk = userIds.slice(i, i + 30);
    if (chunk.length === 0) continue;
    let lastDoc: any = null;
    while (true) {
      const constraints = [...baseConstraints, where('userId', 'in', chunk), limit(SEARCH_LIMIT)];
      if (lastDoc) constraints.push(startAfter(lastDoc));
      const snapshot = await getDocs(query(collection(db, 'rawPunches'), ...constraints));
      allPunches.push(...snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
      if (snapshot.docs.length < SEARCH_LIMIT) break;
      lastDoc = snapshot.docs[snapshot.docs.length - 1];
    }
  }

  return allPunches;
};

export const getDailyReportData = async (fromDate: string, exportToDate: string, location: string): Promise<DailyReportData | null> => {
  if (!fromDate || !exportToDate) return null;

  // Fetch all employees and build lookup maps
  const [employeesSnapshot, branchHistory] = await Promise.all([getDocs(collection(db, 'employees')), loadBranchHistory()]);
  const employeeMap: Record<string, string> = {};
  const departmentMap: Record<string, string> = {};
  const workLocationMap: Record<string, string> = {};
  const employeeIdMap: Record<string, string> = {};
  const employees: any[] = [];

  employeesSnapshot.forEach((doc) => {
    const data = doc.data();
    const employee = {
      id: doc.id,
      employeeCode: data.employeeCode,
      employeeCodeInDevice: data.employeeCodeInDevice,
      employeeName: data.employeeName,
      department: data.department,
      workLocation: data.workLocation,
    };
    employees.push(employee);

    const codes: string[] = [];
    if (employee.employeeCode) codes.push(employee.employeeCode.toString().trim());
    if (employee.employeeCodeInDevice) codes.push(employee.employeeCodeInDevice.toString().trim());
    codes.forEach((code) => {
      const key = code.toLowerCase();
      employeeMap[key] = employee.employeeName ?? '';
      departmentMap[key] = employee.department ?? '';
      workLocationMap[key] = employee.workLocation ?? '';
      employeeIdMap[key] = employee.id;
    });
  });

  // Filter employees by branch if location is specified: anyone at that
  // branch for part of the range; rows are filtered per date below.
  const filteredEmployees = location
    ? employees.filter((e) => wasAtBranchInRange(branchHistory, e.id, location, fromDate, exportToDate, e.workLocation ?? ''))
    : employees;

  // Build the set of userIds to query (employeeCode and/or employeeCodeInDevice)
  const seenUserIds = new Set<string>();
  const employeeUserIds: string[] = [];
  filteredEmployees.forEach((e) => {
    [e.employeeCode, e.employeeCodeInDevice].forEach((code) => {
      if (!code) return;
      const id = code.toString().trim();
      const key = id.toLowerCase();
      if (seenUserIds.has(key)) return;
      seenUserIds.add(key);
      employeeUserIds.push(id);
    });
  });

  const shiftsSnapshot = await getDocs(collection(db, 'shifts'));
  const shiftsMap: Record<string, any[]> = {};
  const deviceToEmployeeCode: Record<string, string> = {};

  shiftsSnapshot.forEach((doc) => {
    const data = doc.data();
    const shiftEmployees: any[] = data.employees ?? [];
    shiftEmployees.forEach((emp) => {
      const code = (emp.employeeCode ?? '').toString().trim().toLowerCase();
      if (code) {
        if (!shiftsMap[code]) shiftsMap[code] = [];
        shiftsMap[code].push({
          name: data.name ?? '',
          startTime: data.startTime,
          endTime: data.endTime,
          fromDate: emp.fromDate,
          toDate: emp.toDate,
        });
      }
    });
  });

  employees.forEach((e) => {
    if (e.employeeCode && e.employeeCodeInDevice) {
      deviceToEmployeeCode[e.employeeCodeInDevice.toString().trim().toLowerCase()] =
        e.employeeCode.toString().trim().toLowerCase();
    }
  });

  // All shifts covering the date for an employee, ordered by start time.
  const getShiftsForUser = (userId: string, dateStr: string): ShiftTiming[] => {
    if (!userId) return [];
    const key = userId.trim().toLowerCase();
    const shifts = shiftsMap[key] ?? shiftsMap[deviceToEmployeeCode[key]];
    if (!shifts || shifts.length === 0) return [];
    return shifts
      .filter((s) => (!s.fromDate || dateStr >= s.fromDate) && (!s.toDate || dateStr <= s.toDate))
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
  };

  const allPunches = await fetchRawPunchesForEmployees(fromDate, exportToDate, employeeUserIds);

  // Phase 1: Group punches by userId + calendar date
  const formatDateKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const groups: Record<string, RawPunch[]> = {};
  allPunches.forEach((punch) => {
    const d = toDate(punch.logDate);
    if (!d || !punch.userId) return;
    const dateKey = `${punch.userId.trim().toLowerCase()}_${formatDateKey(d)}`;
    if (!groups[dateKey]) groups[dateKey] = [];
    groups[dateKey].push(punch);
  });

  // Phase 2: For night shifts, move next-day OUT punches into the IN-date group
  const movedPunchIds = new Set<string>();
  const allKeys = Object.keys(groups);
  for (const dateKey of allKeys) {
    const lastUnderscore = dateKey.lastIndexOf('_');
    const userKey = dateKey.substring(0, lastUnderscore);
    const dateStr = dateKey.substring(lastUnderscore + 1);
    const nightShifts = getShiftsForUser(userKey, dateStr).filter(isNightTiming);
    if (nightShifts.length === 0) continue;

    const nextDay = new Date(dateStr + 'T00:00:00Z');
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const nextDateStr = formatDateKey(nextDay);
    const nextKey = `${userKey}_${nextDateStr}`;
    const nextGroup = groups[nextKey];
    if (!nextGroup) continue;

    const cutoffMin = Math.max(...nightShifts.map((shift) => timeToMinutes(shift.endTime))) + 120;

    const toMove: RawPunch[] = [];
    const toKeep: RawPunch[] = [];
    nextGroup.forEach((p) => {
      if (p.direction === 'out') {
        const pd = toDate(p.logDate);
        if (pd) {
          const pMin = pd.getUTCHours() * 60 + pd.getUTCMinutes();
          if (pMin <= cutoffMin) {
            toMove.push(p);
            return;
          }
        }
      }
      toKeep.push(p);
    });

    if (toMove.length > 0) {
      groups[dateKey] = [...groups[dateKey], ...toMove];
      toMove.forEach((p) => movedPunchIds.add(p.id));
      if (toKeep.length > 0) {
        groups[nextKey] = toKeep;
      } else {
        delete groups[nextKey];
      }
    }
  }

  const dailyRecords = Object.entries(groups).flatMap(([groupKey, punches]) => {
    const sorted = [...punches].sort((a, b) => {
      const dA = toDate(a.logDate);
      const dB = toDate(b.logDate);
      if (!dA || !dB) return 0;
      return dA.getTime() - dB.getTime();
    });

    const firstPunch = sorted[0];
    const userId = firstPunch.userId ?? '';
    const key = userId.trim().toLowerCase();
    const attendanceDate = groupKey.substring(groupKey.lastIndexOf('_') + 1);
    const date = new Date(`${attendanceDate}T00:00:00Z`);
    const shifts = getShiftsForUser(userId, attendanceDate);

    const buildRecord = (shift: ShiftTiming | null, segmentPunches: RawPunch[], sessions?: PunchSession[]) => {
      const firstIn = segmentPunches.find((p) => p.direction === 'in');
      const lastOut = [...segmentPunches].reverse().find((p) => p.direction === 'out');
      const inDate = toDate(firstIn?.logDate ?? null);
      const outDate = toDate(lastOut?.logDate ?? null);
      const metrics = computeShiftMetrics(shift, inDate, outDate, { sumSessions: sessions });

      return {
        userId,
        employeeName: employeeMap[key] ?? '',
        department: departmentMap[key] ?? '',
        location: branchOnDate(branchHistory, employeeIdMap[key] ?? '', attendanceDate, workLocationMap[key] ?? ''),
        shift,
        date,
        inTime: inDate,
        outTime: outDate,
        ...metrics,
      };
    };

    if (shifts.length <= 1) return [buildRecord(shifts[0] ?? null, sorted)];

    // Multiple same-day shifts: pair punches into sessions and attribute each
    // to the shift it best fits; every shift gets a row.
    const timed: TimedPunch[] = [];
    sorted.forEach((p) => {
      const time = toDate(p.logDate);
      if (!time || (p.direction !== 'in' && p.direction !== 'out')) return;
      timed.push({ id: p.id, time, direction: p.direction });
    });
    const sessionsByShift = assignSessionsToShifts(pairPunchSessions(timed), shifts, attendanceDate);

    return shifts.map((shift, index) => {
      const shiftSessions = sessionsByShift.get(index) ?? [];
      const punchIds = new Set(shiftSessions.flatMap((s) => [...s.inPunches, ...s.outPunches].map((p) => p.id)));
      return buildRecord(shift, sorted.filter((p) => punchIds.has(p.id)), shiftSessions);
    });
  }).filter((record) => !location || record.location === location);

  const localFormatTimeHHMM = (date: Date | null): string => {
    if (!date) return '';
    const hours = String(date.getUTCHours()).padStart(2, '0');
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
  };

  const localFormatMinutes = (minutes: number): string => {
    if (!isFinite(minutes) || minutes <= 0) return '';
    const h = Math.floor(minutes / 60);
    const m = Math.round(minutes % 60);
    if (h === 0) return `${m}m`;
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  };

  const headers = [
    'Employee ID',
    'Employee Name',
    'Department',
    'Location',
    'Shift',
    'Date',
    'In Time',
    'Out Time',
    'Working Duration',
    'Late Minutes',
    'Early Minutes',
    'Overtime Minutes',
  ];

  const rows: DailyReportRecord[] = dailyRecords.map((record) => ({
    userId: record.userId,
    employeeName: record.employeeName,
    department: record.department,
    location: record.location,
    shift: record.shift ? record.shift.name || `${record.shift.startTime} - ${record.shift.endTime}` : '',
    date: record.date ? record.date.toISOString().split('T')[0] : '',
    inTime: record.inTime ? localFormatTimeHHMM(record.inTime) : '',
    outTime: record.outTime ? localFormatTimeHHMM(record.outTime) : '',
    workingDuration: record.workingDurationMinutes > 0 ? localFormatMinutes(record.workingDurationMinutes) : '',
    lateMinutes: record.lateMinutes > 0 ? localFormatMinutes(record.lateMinutes) : '',
    earlyMinutes: record.earlyMinutes > 0 ? localFormatMinutes(record.earlyMinutes) : '',
    overtimeMinutes: record.overtimeMinutes > 0 ? localFormatMinutes(record.overtimeMinutes) : '',
  }));

  return { headers, rows };
};

const writeDailySheet = (
  worksheet: ExcelJS.Worksheet,
  locationLabel: string,
  fromDate: string,
  exportToDate: string,
  headers: string[],
  rows: DailyReportRecord[]
): void => {

    const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE7F3FF' } };
    const titleFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF0F4F8' } };
    const dateFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE8F0F8' } };
    const thinBorder = { style: 'thin' as const, color: { argb: 'FFCCCCCC' } };

    let currentRow = 1;

    // Title section
    worksheet.mergeCells(`A${currentRow}:L${currentRow}`);
    const locationCell = worksheet.getCell(`A${currentRow}`);
    locationCell.value = locationLabel;
    locationCell.font = { bold: true, size: 14, color: { argb: 'FF333333' } };
    locationCell.fill = titleFill;
    locationCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    worksheet.mergeCells(`A${currentRow}:L${currentRow}`);
    const titleCell = worksheet.getCell(`A${currentRow}`);
    titleCell.value = 'DAILY ATTENDANCE REPORT';
    titleCell.font = { bold: true, size: 16, color: { argb: 'FF333333' } };
    titleCell.fill = titleFill;
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    worksheet.mergeCells(`A${currentRow}:L${currentRow}`);
    const dateRangeCell = worksheet.getCell(`A${currentRow}`);
    dateRangeCell.value = `${fromDate.toUpperCase()} TO ${exportToDate.toUpperCase()}`;
    dateRangeCell.font = { bold: true, size: 12, color: { argb: 'FF333333' } };
    dateRangeCell.fill = dateFill;
    dateRangeCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    // Empty row
    currentRow++;

    // Header row
    const headerRow = worksheet.getRow(currentRow);
    headers.forEach((header, index) => {
      const cell = headerRow.getCell(index + 1);
      cell.value = header;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = headerFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    });
    currentRow++;

    // Data rows
    rows.forEach((record) => {
      const row = worksheet.getRow(currentRow);
      const values = [
        record.userId,
        record.employeeName,
        record.department,
        record.location,
        record.shift,
        record.date,
        record.inTime,
        record.outTime,
        record.workingDuration,
        record.lateMinutes,
        record.earlyMinutes,
        record.overtimeMinutes,
      ];
      values.forEach((value, index) => {
        const cell = row.getCell(index + 1);
        cell.value = value;
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
      });
      currentRow++;
    });

    // Column widths
    worksheet.getColumn(1).width = 15;
    worksheet.getColumn(2).width = 25;
    worksheet.getColumn(3).width = 18;
    worksheet.getColumn(4).width = 18;
    worksheet.getColumn(5).width = 25;
    worksheet.getColumn(6).width = 12;
    worksheet.getColumn(7).width = 12;
    worksheet.getColumn(8).width = 12;
    worksheet.getColumn(9).width = 16;
    worksheet.getColumn(10).width = 14;
    worksheet.getColumn(11).width = 14;
    worksheet.getColumn(12).width = 16;
};

export const exportDailyAttendanceRecords = async (fromDate: string, exportToDate: string, location: string): Promise<void> => {
  const reportData = await getDailyReportData(fromDate, exportToDate, location);
  if (!reportData) return;

  try {
    const { headers, rows } = reportData;

    const workbook = new ExcelJS.Workbook();
    const usedSheetNames = new Set<string>();
    const groups = rows.length > 0
      ? groupByLocation(rows, (r) => r.location, (r) => r.employeeName)
      : [{ location: location || 'All Locations', items: [] as DailyReportRecord[] }];
    for (const group of groups) {
      const worksheet = workbook.addWorksheet(sheetNameForLocation(group.location, usedSheetNames));
      writeDailySheet(worksheet, group.location.toUpperCase(), fromDate, exportToDate, headers, group.items);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    link.setAttribute('download', `daily_attendance_report_${fromDate}_to_${exportToDate}.xlsx`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (error) {
    console.error('Error exporting daily attendance records:', error);
  }
};

export type AttendanceRegisterCellKind = 'present' | 'absent' | 'offTaken' | 'offWorked' | 'single' | 'empty';

export interface AttendanceRegisterCell {
  label: string;
  kind: AttendanceRegisterCellKind;
  isOff?: boolean;
}

export interface AttendanceRegisterEmployee {
  code: string;
  name: string;
  department: string;
  location: string;
  cells: AttendanceRegisterCell[];
  presentDays: number;
  offsAssigned: number;
  offsTaken: number;
  absentDays: number;
}

export interface AttendanceRegisterData {
  locationLabel: string;
  formattedFromDate: string;
  formattedToDate: string;
  dateRange: string[];
  dateLabels: string[];
  sundays: boolean[];
  employees: AttendanceRegisterEmployee[];
}

export const getAttendanceRegisterData = async (fromDate: string, exportToDate: string, location = ''): Promise<AttendanceRegisterData | null> => {
  if (!fromDate || !exportToDate) return null;

  interface RegisterEmployeeRecord {
    id: string;
    employeeCode?: string;
    employeeCodeInDevice?: string;
    employeeName?: string;
    department?: string;
    workLocation?: string;
    employmentStatus?: string;
  }

  const [employeesSnapshot, branchHistory] = await Promise.all([getDocs(collection(db, 'employees')), loadBranchHistory()]);
  const employees: RegisterEmployeeRecord[] = [];
  employeesSnapshot.forEach((doc) => {
    const data = doc.data();
    employees.push({
      id: doc.id,
      employeeCode: data.employeeCode,
      employeeCodeInDevice: data.employeeCodeInDevice,
      employeeName: data.employeeName,
      department: data.department,
      workLocation: data.workLocation,
      employmentStatus: data.employmentStatus,
    });
  });

  // One row per branch stint; days outside a row's stint are blank and uncounted.
  const branchFilteredEmployees = expandToStints(employees, branchHistory, fromDate, exportToDate, location);

  const employeeCodes = [...new Set(branchFilteredEmployees.flatMap((employee) =>
    [employee.employeeCode, employee.employeeCodeInDevice]
      .filter((code): code is string => Boolean(code))
      .map((code) => code.toString())
  ))];

  const punches = await fetchRawPunchesForEmployees(fromDate, exportToDate, employeeCodes);

  // Leaves (including week offs). getStoredLeaveDates expands recurring
  // `days`-based week-off records as well as explicit dates/from-to ranges.
  const leavesSnapshot = await getDocs(collection(db, 'leaves'));
  const leaveMap: Record<string, Record<string, { code: string; duration: 'full_day' | 'half_day'; halfDayPeriod?: 'first_half' | 'second_half' }>> = {};
  leavesSnapshot.forEach((doc) => {
    const data = doc.data();
    const empCode = (data.employeeCode ?? '').toString().trim().toLowerCase();
    if (!empCode) return;

    const code = getLeaveCode(data.type ?? '', data.reason ?? '');
    if (!code) return;

    const leaveDates = getStoredLeaveDates(data as StoredLeaveRecord, fromDate, exportToDate);
    if (leaveDates.length === 0) return;

    if (!leaveMap[empCode]) leaveMap[empCode] = {};
    leaveDates.forEach((dateStr) => {
      const duration: 'full_day' | 'half_day' = data.duration === 'half_day' ? 'half_day' : 'full_day';
      const next = { code, duration, halfDayPeriod: data.halfDayPeriod };
      const existing = leaveMap[empCode][dateStr];
      if (!existing || duration === 'full_day') leaveMap[empCode][dateStr] = next;
    });
  });

  // Shift assignments per employee code, for scheduled-day (A vs blank) and
  // night-shift punch attribution.
  const shiftsSnapshot = await getDocs(collection(db, 'shifts'));
  const shiftsByCode: Record<string, { fromDate: string; toDate: string; startTime: string; endTime: string }[]> = {};
  shiftsSnapshot.forEach((doc) => {
    const data = doc.data();
    const shiftEmployees: { employeeCode?: string; fromDate?: string; toDate?: string }[] = data.employees ?? [];
    shiftEmployees.forEach((emp) => {
      const code = (emp.employeeCode ?? '').toString().trim().toLowerCase();
      if (code) {
        if (!shiftsByCode[code]) shiftsByCode[code] = [];
        shiftsByCode[code].push({
          fromDate: emp.fromDate ?? '',
          toDate: emp.toDate ?? '',
          startTime: data.startTime ?? '',
          endTime: data.endTime ?? '',
        });
      }
    });
  });

  const dateRange = generateDateRange(fromDate, exportToDate);
  const sundays = dateRange.map((dateStr) => new Date(`${dateStr}T00:00:00Z`).getUTCDay() === 0);
  const dateLabels = dateRange.map((dateStr) => String(new Date(`${dateStr}T00:00:00Z`).getUTCDate()));

  // Keep employees with any punch, shift, or leave in range (inactive only
  // when they punched — same convention as the other reports).
  const filteredEmployees = branchFilteredEmployees.filter((employee) => {
    const recordCodes = [employee.employeeCode, employee.employeeCodeInDevice]
      .filter((code): code is string => Boolean(code))
      .map((code) => code.toString().trim().toLowerCase());
    if (recordCodes.length === 0) return false;
    const hasPunch = punches.some((p) => {
      const punchDate = toDate(p.logDate)?.toISOString().split('T')[0];
      return recordCodes.includes((p.userId ?? '').trim().toLowerCase()) && Boolean(punchDate) && !outsideStint(employee, punchDate!);
    });
    if (hasPunch) return true;
    if ((employee.employmentStatus ?? '').toString().trim().toLowerCase() === 'inactive') return false;

    const key = (employee.employeeCode ?? '').toString().trim().toLowerCase();
    const hasShift = (shiftsByCode[key] ?? []).some((s) =>
      (!s.fromDate || s.fromDate <= employee.stintTo) && (!s.toDate || s.toDate >= employee.stintFrom)
    );
    const hasLeave = Object.keys(leaveMap[key] ?? {}).some((dateStr) => !outsideStint(employee, dateStr));
    return hasShift || hasLeave;
  });

  const registerEmployees: AttendanceRegisterEmployee[] = filteredEmployees.map((employee) => {
    const recordCodes = [employee.employeeCode, employee.employeeCodeInDevice]
      .filter((code): code is string => Boolean(code))
      .map((code) => code.toString().trim().toLowerCase());
    const empPunches = punches.filter((p) => recordCodes.includes((p.userId ?? '').trim().toLowerCase()));
    const key = (employee.employeeCode ?? '').toString().trim().toLowerCase();
    const empLeaveMap = leaveMap[key] ?? {};
    const employeeShifts = shiftsByCode[key] ?? [];

    // Punch IDs already claimed by a previous night-shift date.
    const claimedPunchIds = new Set<string>();

    const cells: AttendanceRegisterCell[] = dateRange.map((dateStr) => {
      if (outsideStint(employee, dateStr)) return { label: '', kind: 'empty' };
      const leave = empLeaveMap[dateStr];
      const dayShifts = employeeShifts.filter((s) =>
        (!s.fromDate || dateStr >= s.fromDate) && (!s.toDate || dateStr <= s.toDate)
      );
      const dayPunches = empPunches.filter((p) => {
        if (claimedPunchIds.has(p.id)) return false;
        const d = toDate(p.logDate);
        return d ? d.toISOString().split('T')[0] === dateStr : false;
      });

      // Any assigned off/leave type shows yellow; a "/P" suffix marks days the
      // employee punched on their off day.
      const offLabel = leave
        ? leave.duration === 'half_day'
          ? `${leave.code} / ${leave.halfDayPeriod === 'first_half' ? 'HD-1' : 'HD-2'}`
          : leave.code
        : null;

      if (dayPunches.length === 0) {
        if (offLabel) {
          return { label: leave!.duration === 'half_day' ? `${offLabel} / A` : offLabel, kind: 'offTaken', isOff: true };
        }
        return dayShifts.length > 0
          ? { label: 'A', kind: 'absent' }
          : { label: '', kind: 'empty' };
      }

      // For night shifts, claim next-day OUT punches so they are not also
      // counted as presence on the following day (same rule as the monthly report).
      let punchCount = dayPunches.length;
      const nightShifts = dayShifts.filter(isNightTiming);
      if (nightShifts.length > 0) {
        const nextDay = new Date(dateStr + 'T00:00:00Z');
        nextDay.setUTCDate(nextDay.getUTCDate() + 1);
        const nextDateStr = nextDay.toISOString().split('T')[0];
        const cutoffMin = Math.max(...nightShifts.map((shift) => timeToMinutes(shift.endTime))) + 120;
        empPunches.forEach((p) => {
          if (claimedPunchIds.has(p.id) || p.direction !== 'out') return;
          const d = toDate(p.logDate);
          if (!d || d.toISOString().split('T')[0] !== nextDateStr) return;
          if (d.getUTCHours() * 60 + d.getUTCMinutes() <= cutoffMin) {
            claimedPunchIds.add(p.id);
            punchCount++;
          }
        });
      }

      // A lone unpaired punch usually means a missed IN or OUT.
      if (punchCount === 1) {
        return { label: offLabel ? `${offLabel} / P` : 'P', kind: 'single', isOff: Boolean(offLabel) };
      }

      return offLabel
        ? { label: `${offLabel} / P`, kind: 'offWorked', isOff: true }
        : { label: 'P', kind: 'present' };
    });

    let presentDays = 0;
    let offsAssigned = 0;
    let offsTaken = 0;
    let absentDays = 0;
    cells.forEach((cell) => {
      if (cell.kind === 'present' || cell.kind === 'offWorked' || cell.kind === 'single') presentDays++;
      if (cell.kind === 'absent') absentDays++;
      if (cell.isOff) offsAssigned++;
      if (cell.kind === 'offTaken') offsTaken++;
    });

    return {
      code: (employee.employeeCode ?? employee.employeeCodeInDevice ?? '').toString().toUpperCase(),
      name: (employee.employeeName ?? '').toString().toUpperCase(),
      department: (employee.department ?? '').toString(),
      location: (employee.workLocation ?? '').toString(),
      cells,
      presentDays,
      offsAssigned,
      offsTaken,
      absentDays,
    };
  });

  return {
    locationLabel: (location || 'All Locations').toUpperCase(),
    formattedFromDate: new Date(fromDate + 'T00:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
    formattedToDate: new Date(exportToDate + 'T00:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
    dateRange,
    dateLabels,
    sundays,
    employees: registerEmployees,
  };
};

const writeAttendanceRegisterSheet = (
  worksheet: ExcelJS.Worksheet,
  locationLabel: string,
  formattedFromDate: string,
  formattedToDate: string,
  dateLabels: string[],
  sundays: boolean[],
  employees: AttendanceRegisterEmployee[]
): void => {
  const fixedColumns = 3; // Emp Code, Name, Dept
  const totalColumns = 4; // Present / Offs Assigned / Offs Taken / Absent (no off)
  const colCount = fixedColumns + dateLabels.length + totalColumns;
  const endCol = worksheetColumnLetter(colCount);

  const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE7F3FF' } };
  const dateFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE8F0F8' } };
  const sundayFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFFFA726' } };
  const titleFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF0F4F8' } };
  const rangeFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE8F0F8' } };
  const thinBorder = { style: 'thin' as const, color: { argb: 'FFCCCCCC' } };
  const bordered = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };

  const cellFills: Record<AttendanceRegisterCellKind, { fill?: ExcelJS.Fill; font: Partial<ExcelJS.Font> }> = {
    present: { font: { size: 10, color: { argb: 'FF333333' } } },
    absent: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDC3545' } }, font: { bold: true, size: 10, color: { argb: 'FFFFFFFF' } } },
    offTaken: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } }, font: { bold: true, size: 10, color: { argb: 'FF333333' } } },
    offWorked: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } }, font: { bold: true, size: 10, color: { argb: 'FF333333' } } },
    single: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB57EDC' } }, font: { bold: true, size: 10, color: { argb: 'FFFFFFFF' } } },
    empty: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }, font: { size: 10, color: { argb: 'FF333333' } } },
  };

  let currentRow = 1;

  worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
  const locationCell = worksheet.getCell(`A${currentRow}`);
  locationCell.value = locationLabel;
  locationCell.font = { bold: true, size: 14, color: { argb: 'FF333333' } };
  locationCell.fill = titleFill;
  locationCell.alignment = { horizontal: 'center', vertical: 'middle' };
  currentRow++;

  worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
  const titleCell = worksheet.getCell(`A${currentRow}`);
  titleCell.value = 'ATTENDANCE REGISTER';
  titleCell.font = { bold: true, size: 16, color: { argb: 'FF333333' } };
  titleCell.fill = titleFill;
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  currentRow++;

  worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
  const dateRangeCell = worksheet.getCell(`A${currentRow}`);
  dateRangeCell.value = `${formattedFromDate.toUpperCase()} TO ${formattedToDate.toUpperCase()}`;
  dateRangeCell.font = { bold: true, size: 12, color: { argb: 'FF333333' } };
  dateRangeCell.fill = rangeFill;
  dateRangeCell.alignment = { horizontal: 'center', vertical: 'middle' };
  currentRow++;

  // Legend row 1: color key — each item merged across a share of the columns
  const legendItems: { text: string; argb?: string; fontArgb: string }[] = [
    { text: 'P = Present', fontArgb: 'FF333333' },
    { text: 'A = Absent', argb: 'FFDC3545', fontArgb: 'FFFFFFFF' },
    { text: 'Off taken', argb: 'FFFFFF00', fontArgb: 'FF333333' },
    { text: '/P = Worked on off', argb: 'FFFFFF00', fontArgb: 'FF333333' },
    { text: 'P = Single punch', argb: 'FFB57EDC', fontArgb: 'FFFFFFFF' },
  ];
  const legendSpan = Math.max(1, Math.floor(colCount / legendItems.length));
  let legendCol = 1;
  legendItems.forEach((item, index) => {
    let end = index === legendItems.length - 1 ? colCount : legendCol + legendSpan - 1;
    if (end > colCount) end = colCount;
    if (end < legendCol) end = legendCol;
    if (end > legendCol) worksheet.mergeCells(currentRow, legendCol, currentRow, end);
    const cell = worksheet.getRow(currentRow).getCell(legendCol);
    cell.value = item.text;
    if (item.argb) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: item.argb } };
    cell.font = { bold: true, size: 9, color: { argb: item.fontArgb } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = bordered;
    legendCol = end + 1;
  });
  currentRow++;

  // Empty row
  currentRow++;

  const totalColumnStart = fixedColumns + dateLabels.length + 1;
  const totalHeaders = ['PRESENT', 'OFFS ASSIGNED', 'OFFS TAKEN', 'ABSENT (NO OFF)'] as const;

  // Header row: day-of-month numbers (Sundays highlighted)
  const dateRow = worksheet.getRow(currentRow);
  ['Emp Code', 'Name', 'Dept'].forEach((header, index) => {
    const cell = dateRow.getCell(index + 1);
    cell.value = header;
    cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
    cell.fill = headerFill;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = bordered;
  });
  dateLabels.forEach((label, index) => {
    const cell = dateRow.getCell(fixedColumns + index + 1);
    cell.value = Number(label);
    cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
    cell.fill = sundays[index] ? sundayFill : dateFill;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = bordered;
  });
  totalHeaders.forEach((header, index) => {
    const cell = dateRow.getCell(totalColumnStart + index);
    cell.value = header;
    cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
    cell.fill = headerFill;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = bordered;
  });
  currentRow++;

  // Data rows
  employees.forEach((emp) => {
    const row = worksheet.getRow(currentRow);
    const fixedValues = [emp.code, emp.name, emp.department];
    fixedValues.forEach((value, index) => {
      const cell = row.getCell(index + 1);
      cell.value = value;
      cell.font = { size: 10, color: { argb: 'FF333333' } };
      cell.alignment = { horizontal: index === 1 ? 'left' : 'center', vertical: 'middle' };
      cell.border = bordered;
    });
    emp.cells.forEach((registerCell, index) => {
      const cell = row.getCell(fixedColumns + index + 1);
      cell.value = registerCell.label;
      const style = cellFills[registerCell.kind];
      if (style.fill) cell.fill = style.fill;
      cell.font = style.font;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = bordered;
    });
    [emp.presentDays, emp.offsAssigned, emp.offsTaken, emp.absentDays].forEach((value, index) => {
      const cell = row.getCell(totalColumnStart + index);
      cell.value = value;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = rangeFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = bordered;
    });
    currentRow++;
  });

  // Column widths
  worksheet.getColumn(1).width = 12;
  worksheet.getColumn(2).width = 25;
  worksheet.getColumn(3).width = 16;
  for (let i = fixedColumns + 1; i <= fixedColumns + dateLabels.length; i++) {
    worksheet.getColumn(i).width = 5.5;
  }
  for (let i = totalColumnStart; i <= colCount; i++) {
    worksheet.getColumn(i).width = 14;
  }
};

export const exportAttendanceRegister = async (fromDate: string, exportToDate: string, location = ''): Promise<void> => {
  const reportData = await getAttendanceRegisterData(fromDate, exportToDate, location);
  if (!reportData) return;

  try {
    const { formattedFromDate, formattedToDate, dateLabels, sundays, employees } = reportData;

    const workbook = new ExcelJS.Workbook();
    const usedSheetNames = new Set<string>();
    const groups = employees.length > 0
      ? groupByLocation(employees, (e) => e.location, (e) => e.name)
      : [{ location: location || 'All Locations', items: [] as AttendanceRegisterEmployee[] }];
    for (const group of groups) {
      const worksheet = workbook.addWorksheet(sheetNameForLocation(group.location, usedSheetNames));
      writeAttendanceRegisterSheet(worksheet, group.location.toUpperCase(), formattedFromDate, formattedToDate, dateLabels, sundays, group.items);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    link.setAttribute('download', `attendance_register_${fromDate}_to_${exportToDate}.xlsx`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (error) {
    console.error('Error exporting attendance register:', error);
  }
};

export interface ShiftMatrixEmployee {
  code: string;
  name: string;
  designation: string;
  department: string;
  location: string;
  values: string[];
}

export interface ShiftReportData {
  dayNames: string[];
  dates: string[];
  dateLabels: string[];
  employees: ShiftMatrixEmployee[];
}

const formatTime12Compact = (time24: any): string => {
  if (!time24) return '';
  
  // Handle Firebase Timestamp objects
  if (time24 && typeof time24 === 'object' && 'toDate' in time24) {
    const date = time24.toDate();
    const h = date.getHours();
    const m = date.getMinutes();
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    if (m === 0) return `${h12}${ampm}`;
    return `${h12}:${String(m).padStart(2, '0')}${ampm}`;
  }
  
  const [hStr, mStr] = String(time24).split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10) || 0;
  
  // Check if hour is valid (not NaN and within 0-23 range)
  if (isNaN(h) || h < 0 || h > 23) {
    console.warn('Invalid time format:', time24);
    return '';
  }
  
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  if (m === 0) return `${h12}${ampm}`;
  return `${h12}:${String(m).padStart(2, '0')}${ampm}`;
};

const formatShiftTime = (startTime: string, endTime: string): string => {
  if (!startTime || !endTime) return '';
  return `${formatTime12Compact(startTime)}-${formatTime12Compact(endTime)}`;
};

const generateDateRange = (fromDate: string, toDate: string): string[] => {
  const start = new Date(fromDate + 'T00:00:00Z');
  const end = new Date(toDate + 'T00:00:00Z');
  const dates: string[] = [];
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    dates.push(d.toISOString().split('T')[0]);
  }
  return dates;
};

export const getShiftReportData = async (fromDate: string, exportToDate: string, location = ''): Promise<ShiftReportData | null> => {
  if (!fromDate || !exportToDate) return null;

  const dateRange = generateDateRange(fromDate, exportToDate);
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const [employeesSnapshot, branchHistory] = await Promise.all([getDocs(collection(db, 'employees')), loadBranchHistory()]);
  const employeeMap: Record<string, { id: string; name: string; designation: string; department: string; workLocation: string; employmentStatus: string; recordCodes: string[] }> = {};
  employeesSnapshot.forEach((doc) => {
    const data = doc.data();
    if (location && !wasAtBranchInRange(branchHistory, doc.id, location, fromDate, exportToDate, data.workLocation ?? '')) return;
    const code = (data.employeeCode ?? '').toString().trim().toLowerCase();
    if (code) {
      employeeMap[code] = {
        id: doc.id,
        name: data.employeeName ?? '',
        designation: data.designation ?? '',
        department: data.department ?? '',
        workLocation: data.workLocation ?? '',
        employmentStatus: data.employmentStatus ?? '',
        recordCodes: [data.employeeCode, data.employeeCodeInDevice]
          .filter(Boolean)
          .map((value) => value.toString().trim().toLowerCase()),
      };
    }
  });

  const reportPunches = await fetchRawPunchesForEmployees(
    fromDate,
    exportToDate,
    Object.values(employeeMap).flatMap((employee) => employee.recordCodes)
  );
  const codesWithRecords = new Set(reportPunches.map((punch) => (punch.userId ?? '').trim().toLowerCase()));

  const shiftsSnapshot = await getDocs(collection(db, 'shifts'));
  const shiftAssignments: Record<string, Record<string, string[]>> = {};

  shiftsSnapshot.forEach((doc) => {
    const data = doc.data();
    const startTime = data.startTime ?? '';
    const endTime = data.endTime ?? '';
    const employees: any[] = data.employees ?? [];

    employees.forEach((emp) => {
      const empCode = (emp.employeeCode ?? '').toString().trim().toLowerCase();
      const empFromDate = emp.fromDate ?? '';
      const empToDate = emp.toDate ?? '';

      if (!empCode || !empFromDate || !empToDate) return;

      if (empToDate < fromDate || empFromDate > exportToDate) return;

      if (!shiftAssignments[empCode]) shiftAssignments[empCode] = {};

      dateRange.forEach((dateStr) => {
        if (dateStr >= empFromDate && dateStr <= empToDate) {
          const times = shiftAssignments[empCode][dateStr] ?? [];
          times.push(formatShiftTime(startTime, endTime));
          shiftAssignments[empCode][dateStr] = times;
        }
      });
    });
  });

  const leavesSnapshot = await getDocs(collection(db, 'leaves'));
  const leaveMap: Record<string, Record<string, string>> = {};

  leavesSnapshot.forEach((doc) => {
    const data = doc.data();
    const type = data.type ?? '';
    const reason = data.reason ?? '';
    const empCode = (data.employeeCode ?? '').toString().trim().toLowerCase();
    if (!empCode) return;

    const dates: string[] = data.dates ?? [];
    const from = data.fromDate;
    const to = data.toDate;

    const leaveDates = new Set<string>();
    if (dates.length > 0) {
      dates.forEach((d) => leaveDates.add(d));
    } else if (from && to) {
      const leaveStart = new Date(from + 'T00:00:00Z');
      const leaveEnd = new Date(to + 'T00:00:00Z');
      for (let d = new Date(leaveStart); d <= leaveEnd; d.setDate(d.getDate() + 1)) {
        leaveDates.add(d.toISOString().split('T')[0]);
      }
    }

    if (!leaveMap[empCode]) leaveMap[empCode] = {};
    const code = getLeaveCode(type, reason);
    leaveDates.forEach((dateStr) => {
      if (dateStr >= fromDate && dateStr <= exportToDate) {
        const halfDayCode = data.duration === 'half_day'
          ? `${code} / ${data.halfDayPeriod === 'first_half' ? 'HD-1' : 'HD-2'}`
          : '';
        if (!leaveMap[empCode][dateStr] || !halfDayCode) leaveMap[empCode][dateStr] = halfDayCode || code;
      }
    });
  });

  // One row per branch stint; days outside a row's stint are blank.
  const stintRows = expandToStints(
    Object.entries(employeeMap).map(([code, info]) => ({ ...info, code })),
    branchHistory,
    fromDate,
    exportToDate,
    location,
  );
  const employees: ShiftMatrixEmployee[] = stintRows
    .filter((info) => {
      const inStint = (dateStr: string) => !outsideStint(info, dateStr);
      const hasShift = Object.keys(shiftAssignments[info.code] ?? {}).some(inStint);
      const hasLeave = Object.keys(leaveMap[info.code] ?? {}).some(inStint);
      const hasRecords = info.recordCodes.some((recordCode) => codesWithRecords.has(recordCode));
      const isInactive = info.employmentStatus.toString().trim().toLowerCase() === 'inactive';
      return (hasShift || hasLeave) && (!isInactive || hasRecords);
    })
    .map((info) => ({
      code: info.code.toUpperCase(),
      name: info.name,
      designation: info.designation,
      department: info.department,
      location: info.workLocation,
      values: dateRange.map((dateStr) => {
        const code = info.code;
        if (outsideStint(info, dateStr)) return '';
        const leaveValue = leaveMap[code]?.[dateStr];
        const shiftValue = (shiftAssignments[code]?.[dateStr] ?? []).join(' · ');
        if (leaveValue?.includes('/ HD-')) return shiftValue ? `${shiftValue} / ${leaveValue}` : leaveValue;
        if (leaveValue) return leaveValue;
        return shiftValue;
      }),
    }));

  employees.sort((a, b) => a.name.localeCompare(b.name));

  const dateLabels = dateRange.map((dateStr) => {
    const d = new Date(dateStr);
    const day = String(d.getDate()).padStart(2, '0');
    const month = d.toLocaleDateString('en-GB', { month: 'short' });
    const year = String(d.getFullYear()).slice(-2);
    return `${day}-${month}-${year}`;
  });

  return {
    dayNames: dateRange.map((dateStr) => dayNames[new Date(dateStr).getDay()]),
    dates: dateRange,
    dateLabels,
    employees,
  };
};

const writeShiftSheet = (
  worksheet: ExcelJS.Worksheet,
  locationLabel: string,
  fromDate: string,
  exportToDate: string,
  dayNames: string[],
  dateLabels: string[],
  employees: ShiftMatrixEmployee[]
): void => {
    const colCount = 4 + dateLabels.length;
    const endCol = worksheetColumnLetter(colCount);

    const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE7F3FF' } };
    const dayFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF0F8FF' } };
    const dateFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE8F0F8' } };
    const titleFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF0F4F8' } };
    const rangeFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE8F0F8' } };
    const thinBorder = { style: 'thin' as const, color: { argb: 'FFCCCCCC' } };

    let currentRow = 1;

    // Title section
    worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
    const locationCell = worksheet.getCell(`A${currentRow}`);
    locationCell.value = locationLabel;
    locationCell.font = { bold: true, size: 14, color: { argb: 'FF333333' } };
    locationCell.fill = titleFill;
    locationCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
    const titleCell = worksheet.getCell(`A${currentRow}`);
    titleCell.value = 'SHIFT ASSIGNMENT REPORT';
    titleCell.font = { bold: true, size: 16, color: { argb: 'FF333333' } };
    titleCell.fill = titleFill;
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
    const dateRangeCell = worksheet.getCell(`A${currentRow}`);
    dateRangeCell.value = `${fromDate.toUpperCase()} TO ${exportToDate.toUpperCase()}`;
    dateRangeCell.font = { bold: true, size: 12, color: { argb: 'FF333333' } };
    dateRangeCell.fill = rangeFill;
    dateRangeCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    // Empty row
    currentRow++;

    // Header row 1: day names
    const dayRow = worksheet.getRow(currentRow);
    ['Emp Code', 'Name', 'Designation', 'Dept'].forEach((header, index) => {
      const cell = dayRow.getCell(index + 1);
      cell.value = header;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = headerFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    });
    dayNames.forEach((day, index) => {
      const cell = dayRow.getCell(index + 5);
      cell.value = day;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = dayFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    });
    currentRow++;

    // Header row 2: dates
    const dateRow = worksheet.getRow(currentRow);
    ['Emp Code', 'Name', 'Designation', 'Dept'].forEach((header, index) => {
      const cell = dateRow.getCell(index + 1);
      cell.value = header;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = headerFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    });
    dateLabels.forEach((label, index) => {
      const cell = dateRow.getCell(index + 5);
      cell.value = label;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = dateFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    });
    currentRow++;

    // Data rows
    employees.forEach((emp) => {
      const row = worksheet.getRow(currentRow);
      const values = [emp.code, emp.name, emp.designation, emp.department, ...emp.values];
      values.forEach((value, index) => {
        const cell = row.getCell(index + 1);
        cell.value = value;
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
      });
      currentRow++;
    });

    // Column widths
    worksheet.getColumn(1).width = 12;
    worksheet.getColumn(2).width = 25;
    worksheet.getColumn(3).width = 18;
    worksheet.getColumn(4).width = 18;
    for (let i = 5; i <= colCount; i++) {
      worksheet.getColumn(i).width = 14;
    }
};

export const exportShiftReport = async (fromDate: string, exportToDate: string, location = ''): Promise<void> => {
  const reportData = await getShiftReportData(fromDate, exportToDate, location);
  if (!reportData) return;

  try {
    const { dayNames, dateLabels, employees } = reportData;

    const workbook = new ExcelJS.Workbook();
    const usedSheetNames = new Set<string>();
    const groups = employees.length > 0
      ? groupByLocation(employees, (e) => e.location, (e) => e.name)
      : [{ location: location || 'All Locations', items: [] as ShiftMatrixEmployee[] }];
    for (const group of groups) {
      const worksheet = workbook.addWorksheet(sheetNameForLocation(group.location, usedSheetNames));
      writeShiftSheet(worksheet, group.location.toUpperCase(), fromDate, exportToDate, dayNames, dateLabels, group.items);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    link.setAttribute('download', `shift_report_${fromDate}_to_${exportToDate}.xlsx`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (error) {
    console.error('Error exporting shift report:', error);
  }
};

export interface EmployeeMasterRecord {
  employeeCode: string;
  employeeCodeInDevice: string;
  employeeId: string;
  employeeName: string;
  officialEmail: string;
  username: string;
  loginId: string;
  dateOfJoining: string;
  employmentType: string;
  designation: string;
  subDesignation: string;
  department: string;
  grade: string;
  group: string;
  reportingManager: string;
  workLocation: string;
  probationPeriod: string;
  confirmationDate: string;
  employmentStatus: string;
  resignDate: string;
}

export interface EmployeeMasterData {
  locationLabel: string;
  employees: EmployeeMasterRecord[];
}

export const getEmployeeMasterData = async (location = '', status = 'Active'): Promise<EmployeeMasterData | null> => {
  const employeesSnapshot = await getDocs(collection(db, 'employees'));
  const employees: any[] = [];

  employeesSnapshot.forEach((doc) => {
    const data = doc.data();
    if (location && data.workLocation !== location) return;
    employees.push({ id: doc.id, ...data });
  });

  const statusLower = status.toLowerCase();
  const records: EmployeeMasterRecord[] = employees
    .filter((employee) => {
      const deviceCode = (employee.employeeCodeInDevice ?? '').toString().trim();
      if (deviceCode.toLowerCase().startsWith('del')) return false;
      const employmentStatus = (employee.employmentStatus ?? '').toString().trim().toLowerCase();
      if (statusLower === 'all') return true;
      if (statusLower === 'inactive') return employmentStatus === 'inactive';
      return employmentStatus !== 'inactive';
    })
    .map((employee) => ({
      employeeCode: (employee.employeeCode ?? '').toString().toUpperCase(),
      employeeCodeInDevice: (employee.employeeCodeInDevice ?? '').toString().toUpperCase(),
      employeeId: (employee.employeeId ?? '').toString().toUpperCase(),
      employeeName: (employee.employeeName ?? '').toString().toUpperCase(),
      officialEmail: (employee.officialEmail ?? '').toString(),
      username: (employee.username ?? '').toString(),
      loginId: (employee.loginId ?? '').toString(),
      dateOfJoining: (employee.dateOfJoining ?? '').toString(),
      employmentType: (employee.employmentType ?? '').toString().toUpperCase(),
      designation: (employee.designation ?? '').toString().toUpperCase(),
      subDesignation: (employee.subDesignation ?? '').toString().toUpperCase(),
      department: (employee.department ?? '').toString().toUpperCase(),
      grade: (employee.grade ?? '').toString().toUpperCase(),
      group: (employee.group ?? '').toString().toUpperCase(),
      reportingManager: (employee.reportingManager ?? '').toString().toUpperCase(),
      workLocation: (employee.workLocation ?? '').toString().toUpperCase(),
      probationPeriod: (employee.probationPeriod ?? '').toString().toUpperCase(),
      confirmationDate: (employee.confirmationDate ?? '').toString(),
      employmentStatus: (employee.employmentStatus ?? '').toString().toUpperCase(),
      resignDate: (employee.resignDate ?? '').toString(),
    }))
    .sort((a, b) => a.employeeName.localeCompare(b.employeeName));

  const locationLabel = location ? location.toUpperCase() : 'ALL LOCATIONS';

  return { locationLabel, employees: records };
};

const writeEmployeeMasterSheet = (
  worksheet: ExcelJS.Worksheet,
  locationLabel: string,
  employees: EmployeeMasterRecord[]
): void => {
    const headers = [
      'Employee Code',
      'Device Code',
      'Employee ID',
      'Employee Name',
      'Official Email',
      'Username',
      'Login ID',
      'Date of Joining',
      'Employment Type',
      'Designation',
      'Sub Designation',
      'Department',
      'Grade',
      'Group',
      'Reporting Manager',
      'Work Location',
      'Probation Period',
      'Confirmation Date',
      'Employment Status',
      'Resign Date',
    ];

    const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE7F3FF' } };
    const titleFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF0F4F8' } };
    const thinBorder = { style: 'thin' as const, color: { argb: 'FFCCCCCC' } };

    const colCount = headers.length;
    const endCol = worksheetColumnLetter(colCount);

    let currentRow = 1;

    worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
    const locationCell = worksheet.getCell(`A${currentRow}`);
    locationCell.value = locationLabel;
    locationCell.font = { bold: true, size: 14, color: { argb: 'FF333333' } };
    locationCell.fill = titleFill;
    locationCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    worksheet.mergeCells(`A${currentRow}:${endCol}${currentRow}`);
    const titleCell = worksheet.getCell(`A${currentRow}`);
    titleCell.value = 'EMPLOYEE MASTER';
    titleCell.font = { bold: true, size: 16, color: { argb: 'FF333333' } };
    titleCell.fill = titleFill;
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    currentRow++;

    currentRow++;

    const headerRow = worksheet.getRow(currentRow);
    headers.forEach((header, index) => {
      const cell = headerRow.getCell(index + 1);
      cell.value = header;
      cell.font = { bold: true, size: 10, color: { argb: 'FF333333' } };
      cell.fill = headerFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    });
    currentRow++;

    employees.forEach((emp) => {
      const row = worksheet.getRow(currentRow);
      const values = [
        emp.employeeCode,
        emp.employeeCodeInDevice,
        emp.employeeId,
        emp.employeeName,
        emp.officialEmail,
        emp.username,
        emp.loginId,
        emp.dateOfJoining,
        emp.employmentType,
        emp.designation,
        emp.subDesignation,
        emp.department,
        emp.grade,
        emp.group,
        emp.reportingManager,
        emp.workLocation,
        emp.probationPeriod,
        emp.confirmationDate,
        emp.employmentStatus,
        emp.resignDate,
      ];
      values.forEach((value, index) => {
        const cell = row.getCell(index + 1);
        cell.value = value;
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
        cell.border = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
      });
      currentRow++;
    });

    worksheet.getColumn(1).width = 15;
    worksheet.getColumn(2).width = 15;
    worksheet.getColumn(3).width = 15;
    worksheet.getColumn(4).width = 30;
    worksheet.getColumn(5).width = 30;
    worksheet.getColumn(6).width = 18;
    worksheet.getColumn(7).width = 18;
    worksheet.getColumn(8).width = 15;
    worksheet.getColumn(9).width = 18;
    worksheet.getColumn(10).width = 20;
    worksheet.getColumn(11).width = 20;
    worksheet.getColumn(12).width = 20;
    worksheet.getColumn(13).width = 12;
    worksheet.getColumn(14).width = 12;
    worksheet.getColumn(15).width = 25;
    worksheet.getColumn(16).width = 20;
    worksheet.getColumn(17).width = 18;
    worksheet.getColumn(18).width = 18;
    worksheet.getColumn(19).width = 18;
    worksheet.getColumn(20).width = 15;
};

export const exportEmployeeMaster = async (location = '', status = 'Active'): Promise<void> => {
  const reportData = await getEmployeeMasterData(location, status);
  if (!reportData) return;

  const { locationLabel, employees } = reportData;

  try {
    const workbook = new ExcelJS.Workbook();
    const usedSheetNames = new Set<string>();
    const groups = employees.length > 0
      ? groupByLocation(employees, (e) => e.workLocation, (e) => e.employeeName)
      : [{ location: location || 'All Locations', items: [] as EmployeeMasterRecord[] }];
    for (const group of groups) {
      const worksheet = workbook.addWorksheet(sheetNameForLocation(group.location, usedSheetNames));
      writeEmployeeMasterSheet(worksheet, group.location.toUpperCase(), group.items);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    const timestamp = new Date().toISOString().split('T')[0];
    link.setAttribute('download', `employee_master_${locationLabel.replace(/\s+/g, '_').toLowerCase()}_${timestamp}.xlsx`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (error) {
    console.error('Error exporting employee master:', error);
  }
};
