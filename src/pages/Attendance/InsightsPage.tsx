import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Lightbulb, X, ArrowLeft } from 'lucide-react';
import { Timestamp, collection, getDocs, getFirestore, orderBy, query, where } from 'firebase/firestore';
import { PageContainer, RedSpinner } from '@/components/common';
import { ChartBreakdown, PieChart } from '@/pages/DMS/dashboard/PieChart';
import { useAuthContext } from '@/contexts/AuthContext';
import { useRole } from '@/permissions';
import { branchOnDate, groupHistoryByEmployee } from '@/utils/branchHistory';
import { getAllBranchHistory } from '@/services/firestore/branchTransferService';

interface Employee {
  employeeCode?: string;
  employeeCodeInDevice?: string;
  employeeName?: string;
  designation?: string;
  subDesignation?: string;
  workLocation?: string;
  department?: string;
  dateOfJoining?: string;
  resignDate?: string;
  employmentStatus?: string;
}

interface RawPunch {
  userId?: string;
  logDate?: any;
  direction?: string;
}

interface ShiftEmployee {
  employeeCode?: string;
  fromDate?: string;
  toDate?: string;
}

interface Shift {
  employees?: ShiftEmployee[];
  startTime?: string;
  endTime?: string;
}

interface LeaveRecord {
  type?: 'leave' | 'weekoff';
  employeeCode?: string;
  dates?: string[];
  fromDate?: string;
  toDate?: string;
  duration?: 'full_day' | 'half_day';
  days?: string[];
  status?: string;
}

interface ChartEmployee {
  name: string;
  employeeCode: string;
  subDesignation: string;
  shiftTime: string;
  shiftBuckets: (keyof DepartmentShiftCounts)[];
}

interface AttendanceChart {
  totalActiveEmployees?: number;
  assignedPresentCount?: number;
  assignedTotalCount?: number;
  assignedPresentEmployees?: ChartEmployee[];
  assignedAbsentEmployees?: ChartEmployee[];
  key: string;
  title: string;
  data: Array<{ label: string; value: number; color: string; total?: number }>;
  employeesByDesignation: Record<string, ChartEmployee[]>;
  employeesByDepartment?: Record<string, ChartEmployee[]>;
  departmentData?: Array<{ label: string; value: number; color: string; total?: number }>;
  departmentShiftRows?: [string, DepartmentShiftCounts][];
  emptyText: string;
}

interface DepartmentShiftCounts {
  morning: number;
  mid: number;
  night: number;
}

const CHART_COLORS = ['#2563eb', '#16a34a', '#ea580c', '#9333ea', '#db2777', '#0891b2', '#ca8a04', '#4f46e5'];

const SHIFT_WINDOWS = [
  { key: 'morning', start: 8 * 60, end: 16 * 60 },
  { key: 'mid', start: 16 * 60, end: 24 * 60 },
  { key: 'night', start: 22 * 60, end: 32 * 60 }, // 10 PM to 8 AM next day
] as const;

const categorizeShiftTime = (shiftTime: string): Array<keyof DepartmentShiftCounts> => {
  const [startStr, endStr] = shiftTime.split('-').map((s) => s.trim());
  if (!startStr || !endStr) return [];

  const [startHour, startMinute] = startStr.split(':').map(Number);
  const [endHour, endMinute] = endStr.split(':').map(Number);
  if ([startHour, startMinute, endHour, endMinute].some((value) => Number.isNaN(value))) return [];

  let start = startHour * 60 + startMinute;
  let end = endHour * 60 + endMinute;
  if (end <= start) end += 24 * 60;

  const overlaps = SHIFT_WINDOWS.map((window) => ({
    key: window.key,
    overlap: Math.max(0, Math.min(end, window.end) - Math.max(start, window.start)),
  }));

  const maxOverlap = Math.max(0, ...overlaps.map((item) => item.overlap));
  if (maxOverlap === 0) return [];
  return overlaps.filter((item) => item.overlap === maxOverlap).map((item) => item.key);
};

const getShiftBucketFromPunch = (date: Date): keyof DepartmentShiftCounts | null => {
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  if (minutes >= 8 * 60 && minutes < 16 * 60) return 'morning';
  if (minutes >= 16 * 60 && minutes < 22 * 60) return 'mid';
  return 'night';
};

const toDate = (logDate: any): Date | null => {
  if (!logDate) return null;
  if (logDate?.toDate) return logDate.toDate();
  if (logDate instanceof Date) return logDate;
  return null;
};

const formatLocalDate = (date: Date | null): string => {
  if (!date) return '';
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const shiftDate = (dateStr: string, days: number): string => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return formatLocalDate(d);
};

const isFutureDate = (dateStr: string): boolean => dateStr > formatLocalDate(new Date());

const isNightShift = (shift: Shift): boolean => {
  if (!shift?.startTime || !shift?.endTime) return false;
  const [sh, sm] = shift.startTime.split(':').map(Number);
  const [eh, em] = shift.endTime.split(':').map(Number);
  return (eh * 60 + em) <= (sh * 60 + sm);
};

const getShiftsForEmployee = (employeeCode: string, dateStr: string, shifts: Shift[]): Shift[] => {
  const key = employeeCode.trim().toLowerCase();
  return shifts.filter((shift) => shift.employees?.some((emp) => {
    const code = emp.employeeCode?.trim().toLowerCase();
    return code === key
      && (!emp.fromDate || dateStr >= emp.fromDate)
      && (!emp.toDate || dateStr <= emp.toDate);
  }));
};

const getAttendanceDate = (punch: RawPunch, shifts: Shift[]): string | null => {
  const d = toDate(punch.logDate);
  if (!d || !punch.userId) return null;
  const dateStr = formatLocalDate(d);
  const userId = punch.userId.trim().toLowerCase();
  if (punch.direction !== 'out') return dateStr;

  // An out-punch belongs to the previous day when that day had a night shift
  // whose end window covers the punch time (matches /attendance/records).
  const timeMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const prevDay = new Date(dateStr + 'T00:00:00Z');
  prevDay.setUTCDate(prevDay.getUTCDate() - 1);
  const prevDateStr = formatLocalDate(prevDay);
  const prevNightShifts = getShiftsForEmployee(userId, prevDateStr, shifts).filter(isNightShift);
  const belongsToPrevious = prevNightShifts.some((shift) => {
    const [eh, em] = shift.endTime!.split(':').map(Number);
    return timeMin <= eh * 60 + em + 120;
  });
  return belongsToPrevious ? prevDateStr : dateStr;
};

const ALL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const getStableEmployeeCode = (employee: Employee): string | null =>
  employee.employeeCode?.trim().toLowerCase()
  || employee.employeeCodeInDevice?.trim().toLowerCase()
  || null;

const isEmployeeActiveOnDate = (employee: Employee, dateStr: string): boolean => {
  if (employee.dateOfJoining && employee.dateOfJoining > dateStr) return false;
  if (employee.resignDate && employee.resignDate < dateStr) return false;
  // Also exclude stale records marked inactive without a resign date.
  if (!employee.resignDate && employee.employmentStatus?.trim().toLowerCase() === 'inactive') return false;
  return true;
};

const isOnLeaveOrWeekOff = (employeeCode: string, dateStr: string, leaves: LeaveRecord[]): boolean => {
  const key = employeeCode.trim().toLowerCase();
  const dayName = ALL_DAYS[new Date(dateStr + 'T00:00:00Z').getUTCDay()];
  return leaves.some((leave) => {
    const code = (leave.employeeCode ?? '').toString().trim().toLowerCase();
    if (code !== key) return false;

    if (leave.type === 'weekoff') {
      return leave.days?.map((d) => d.toLowerCase()).includes(dayName.toLowerCase()) ?? false;
    }

    if (leave.status && leave.status !== 'approved') return false;

    // Half-day leaves are still expected to be present; only full-day leaves count as absent.
    if (leave.duration === 'half_day') return false;

    if (leave.dates && leave.dates.includes(dateStr)) return true;
    if (leave.fromDate && leave.toDate && dateStr >= leave.fromDate && dateStr <= leave.toDate) return true;
    return false;
  });
};

const getToday = (): string => formatLocalDate(new Date());

type OpenEmployeeGroup = (group: { chartTitle: string; groupLabel: string; employees: ChartEmployee[] }) => void;

const flattenChartEmployees = (employeesByGroup?: Record<string, ChartEmployee[]>): ChartEmployee[] =>
  Object.values(employeesByGroup ?? {}).flat().sort((a, b) => a.name.localeCompare(b.name));

const renderCountLink = (
  value: number,
  employees: ChartEmployee[] | undefined,
  numberClass: string,
  group: { chartTitle: string; groupLabel: string },
  openGroup: OpenEmployeeGroup,
) =>
  employees && employees.length > 0 ? (
    <button
      type="button"
      onClick={() => openGroup({ ...group, employees })}
      className={`${numberClass} underline underline-offset-2 hover:text-primary-600`}
    >
      {value}
    </button>
  ) : (
    <span className={numberClass}>{value}</span>
  );

const chartCountSuffix = (chart: AttendanceChart): string =>
  chart.key === 'assigned' ? 'total employees are assigned' : 'total employees are present';

const chartCenterClass = (chart: AttendanceChart): string =>
  chart.key === 'assigned' ? 'fill-info-600' : 'fill-success-600';

const activeTotalClass = 'text-sm font-semibold text-secondary-700';

const renderTotalsSummary = (chart: AttendanceChart, openGroup: OpenEmployeeGroup) => {
  if (chart.totalActiveEmployees === undefined) return undefined;
  const total = chart.data.reduce((sum, item) => sum + item.value, 0);
  return (
    <div className="text-center">
      {chart.key === 'assigned' ? (
        renderCountLink(total, flattenChartEmployees(chart.employeesByDesignation), 'text-lg font-bold text-info-600', { chartTitle: chart.title, groupLabel: 'Assigned Employees' }, openGroup)
      ) : (
        renderCountLink(total, flattenChartEmployees(chart.employeesByDesignation), 'text-lg font-bold text-success-600', { chartTitle: chart.title, groupLabel: 'Present Employees' }, openGroup)
      )}
      <span className="text-sm text-secondary-600"> out of </span>
      <span className={activeTotalClass}>{chart.totalActiveEmployees}</span>
      <span className="text-sm text-secondary-600"> {chartCountSuffix(chart)}</span>
    </div>
  );
};

const renderAssignedPresenceSummary = (chart: AttendanceChart, openGroup: OpenEmployeeGroup) => {
  if (chart.key !== 'actual' || chart.assignedTotalCount === undefined) return undefined;
  return (
    <>
      <div className="text-center">
        {renderCountLink(chart.assignedPresentCount ?? 0, chart.assignedPresentEmployees, 'text-lg font-bold text-violet-600', { chartTitle: 'Actual', groupLabel: 'Assigned Employees present' }, openGroup)}
        <span className="text-sm text-secondary-600"> of </span>
        <span className="text-sm font-semibold text-secondary-900">{chart.assignedTotalCount}</span>
        <span className="text-sm text-secondary-600"> assigned employees present</span>
      </div>
      {(chart.assignedAbsentEmployees?.length ?? 0) > 0 && (
        <div className="text-center">
          <button
            type="button"
            onClick={() => openGroup({ chartTitle: 'Absent', groupLabel: 'Absent Employees', employees: chart.assignedAbsentEmployees ?? [] })}
            className="text-sm text-info-600 underline underline-offset-2 hover:text-primary-600"
          >
            View absent employees
          </button>
        </div>
      )}
    </>
  );
};
const SHIFT_COLUMNS: { key: keyof DepartmentShiftCounts; title: string; sub: string; headerBg: string; headerText: string }[] = [
  { key: 'morning', title: 'Morning', sub: '8 AM–4 PM', headerBg: 'bg-green-100', headerText: 'text-green-800' },
  { key: 'mid', title: 'Mid', sub: '4 PM–12 AM', headerBg: 'bg-orange-100', headerText: 'text-orange-800' },
  { key: 'night', title: 'Night', sub: '10 PM–8 AM', headerBg: 'bg-indigo-100', headerText: 'text-indigo-800' },
];

const DepartmentShiftTable: React.FC<{ rows: [string, DepartmentShiftCounts][]; employeesByDepartment: Record<string, ChartEmployee[]>; title?: string }> = ({ rows, employeesByDepartment, title = 'Department-wise Shift Availability' }) => {
  const totals = useMemo(() => rows.reduce((acc, [, counts]) => {
    acc.morning += counts.morning;
    acc.mid += counts.mid;
    acc.night += counts.night;
    return acc;
  }, { morning: 0, mid: 0, night: 0 }), [rows]);

  const [selectedDepartment, setSelectedDepartment] = useState<string | null>(null);
  const selectedEmployees = selectedDepartment ? employeesByDepartment[selectedDepartment] ?? [] : [];

  if (rows.length === 0) return null;

  return (
    <>
      <div className="card p-5 bg-white border border-secondary-200 mb-6">
        <h3 className="text-lg font-semibold text-secondary-900 mb-4">{title}</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="text-secondary-900">
                <th className="px-4 py-3 text-left text-base font-bold bg-secondary-200 border border-secondary-200">Department</th>
                {SHIFT_COLUMNS.map((col) => (
                  <th key={col.key} className={`px-4 py-3 text-center text-base font-bold border border-secondary-200 ${col.headerBg} ${col.headerText}`}>
                    <div>{col.title}</div>
                    <div className="text-xs font-normal opacity-80">{col.sub}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([department, counts]) => {
                const hasEmployees = (employeesByDepartment[department]?.length ?? 0) > 0;
                return (
                  <tr
                    key={department}
                    onClick={() => hasEmployees && setSelectedDepartment(department)}
                    className={`border-b border-secondary-200 ${hasEmployees ? 'cursor-pointer hover:bg-secondary-100' : 'hover:bg-secondary-50'}`}
                  >
                    <td className={`px-3 py-2 font-medium border border-secondary-200 ${hasEmployees ? 'text-info-600 underline underline-offset-2 hover:text-purple-600' : 'text-secondary-900'}`}>{department}</td>
                    {SHIFT_COLUMNS.map((col) => (
                      <td
                        key={col.key}
                        className={`px-3 py-2 text-center font-semibold border border-secondary-200 ${
                          counts[col.key] === 0
                            ? 'text-red-600'
                            : hasEmployees
                              ? 'text-info-600 underline underline-offset-2 hover:text-purple-600'
                              : 'text-secondary-900'
                        }`}
                      >
                        {counts[col.key]}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="bg-secondary-100 font-semibold text-secondary-900">
                <td className="px-3 py-2 border border-secondary-200">Total</td>
                {SHIFT_COLUMNS.map((col) => (
                  <td key={col.key} className="px-3 py-2 text-center font-semibold text-secondary-900 border border-secondary-200">
                    {totals[col.key]}
                  </td>
                ))}
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {selectedDepartment && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setSelectedDepartment(null)}
        >
          <div
            className="w-full max-w-2xl overflow-hidden rounded-xl bg-white shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between border-b border-secondary-200 p-5">
              <div>
                <h2 className="text-lg font-semibold text-secondary-900">{selectedDepartment}</h2>
                <p className="text-sm text-secondary-500">Employee shift breakdown</p>
              </div>
              <button
                onClick={() => setSelectedDepartment(null)}
                className="rounded-lg p-1.5 text-secondary-500 hover:bg-secondary-100 hover:text-secondary-900"
                aria-label="Close employee shift breakdown"
              >
                <X size={20} />
              </button>
            </div>
            <div className="max-h-96 overflow-y-auto p-5">
              {selectedEmployees.length === 0 ? (
                <p className="text-center text-secondary-500 py-8">No employees to display.</p>
              ) : (
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="text-secondary-900">
                      <th className="px-3 py-2 text-left font-semibold bg-secondary-200 border border-secondary-200">Employee</th>
                      {SHIFT_COLUMNS.map((col) => (
                        <th key={col.key} className={`px-3 py-2 text-center font-semibold border border-secondary-200 ${col.headerBg} ${col.headerText}`}>
                          <div>{col.title}</div>
                          <div className="text-xs font-normal opacity-80">{col.sub}</div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {selectedEmployees.map((employee) => {
                      const buckets = employee.shiftBuckets ?? categorizeShiftTime(employee.shiftTime || '');
                      return (
                        <tr key={employee.employeeCode} className="border-b border-secondary-200">
                          <td className="px-3 py-2 font-medium text-secondary-900 border border-secondary-200">{employee.name}</td>
                          {SHIFT_COLUMNS.map((col) => (
                            <td key={col.key} className="px-3 py-2 text-center border border-secondary-200">
                              {buckets.includes(col.key) && (
                                <span className="inline-block w-4 h-4 rounded-full bg-green-500" />
                              )}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export const InsightsPage: React.FC = () => {
  const navigate = useNavigate();
  const { currentUser, userData } = useAuthContext();
  const { isBranchManager } = useRole();
  const [selectedDate, setSelectedDate] = useState(getToday);
  const [charts, setCharts] = useState<AttendanceChart[]>([]);
  const [attendanceLoading, setAttendanceLoading] = useState(true);
  const [branchesLoading, setBranchesLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<{ chartTitle: string; groupLabel: string; employees: ChartEmployee[] } | null>(null);
  const [branchOptions, setBranchOptions] = useState<string[]>([]);
  const [branchFilter, setBranchFilter] = useState('');
  const [managerBranchName, setManagerBranchName] = useState<string | null>(null);

  useEffect(() => {
    const resolveBranches = async () => {
      setBranchesLoading(true);
      setError(null);
      try {
        const firestore = getFirestore();
        if (isBranchManager && currentUser) {
          const branchQuery = query(collection(firestore, 'branches'), where('managerId', '==', currentUser.uid));
          const branchSnapshot = await getDocs(branchQuery);
          const branchName = branchSnapshot.empty ? '' : (branchSnapshot.docs[0].data().name || '');
          setManagerBranchName(branchName);
          setBranchFilter(branchName);
        } else {
          const branchesSnapshot = await getDocs(collection(firestore, 'branches'));
          setBranchOptions(branchesSnapshot.docs.map((b) => b.data().name).filter(Boolean).sort());
        }
      } catch (err) {
        console.error('Error resolving branches:', err);
        setError('Failed to load branches. Please try again.');
      } finally {
        setBranchesLoading(false);
      }
    };
    resolveBranches();
  }, [currentUser, userData]);

  useEffect(() => {
    const fetchAttendanceInsights = async () => {
      if (!selectedDate || branchesLoading) return;

      setAttendanceLoading(true);
      setError(null);
      try {
        const firestore = getFirestore();
        const futureDateSelected = isFutureDate(selectedDate);

        // 1. Fetch employees first. A branch filter matches the branch each
        // employee belonged to on the selected date (employeeBranchHistory),
        // falling back to workLocation for employees without history.
        const [employeesSnapshot, history] = await Promise.all([
          getDocs(collection(firestore, 'employees')),
          branchFilter ? getAllBranchHistory().then(groupHistoryByEmployee) : Promise.resolve(new Map()),
        ]);

        const employees = employeesSnapshot.docs
          .filter((employee) => !branchFilter
            || branchOnDate(history, employee.id, selectedDate, employee.data().workLocation ?? '') === branchFilter)
          .map((employee) => employee.data() as Employee)
          .filter((employee) => isEmployeeActiveOnDate(employee, selectedDate));
        const hasActiveEmployees = employees.length > 0;

        // If a specific branch is selected but has no active employees on this date,
        // skip the remaining fetches and show zero results.
        if (branchFilter && employees.length === 0) {
          const emptyCharts: AttendanceChart[] = [{
            key: 'assigned',
            title: 'Assigned',
            data: [],
            employeesByDesignation: {},
            employeesByDepartment: {},
            departmentData: [],
            departmentShiftRows: [],
            emptyText: 'No active employees for this date.',
          }];
          if (!futureDateSelected) {
            emptyCharts.push({
              key: 'actual',
              title: 'Actual',
              data: [],
              employeesByDesignation: {},
              employeesByDepartment: {},
              departmentData: [],
              departmentShiftRows: [],
              emptyText: 'No active employees for this date.',
            });
          }
          setCharts(emptyCharts);
          setAttendanceLoading(false);
          return;
        }

        const employeeByCode = new Map<string, Employee>();
        const branchEmployeeCodes = new Set<string>();
        const branchUserIdSet = new Set<string>();
        employees.forEach((employee) => {
          [employee.employeeCodeInDevice, employee.employeeCode].forEach((code) => {
            if (!code) return;
            const normalized = code.trim().toLowerCase();
            employeeByCode.set(normalized, employee);
            branchEmployeeCodes.add(normalized);
            // Keep the original casing for the Firestore 'in' filter, which is
            // case-sensitive — rawPunches.userId is stored as e.g. 'BR012'.
            branchUserIdSet.add(code.trim());
          });
        });

        // Build the list of user IDs to query. Firestore 'in' supports up to 30 values.
        const branchUserIds = Array.from(branchUserIdSet);
        const canFilterByUserIds = branchFilter && branchUserIds.length > 0 && branchUserIds.length <= 30;

        // 2. Fetch punches, leaves, and shifts. Use 'in' filters when we have a small,
        // known set of employee codes for the selected branch to avoid reading unrelated
        // documents. Shifts are an array-of-objects in each document, so they still
        // require in-memory filtering unless we later denormalize employeeCodes.
        // Expand the punch query by one day on each side so night-shift out-punches on
        // adjacent calendar days are included (same as /attendance/records).
        const queryFrom = shiftDate(selectedDate, -1);
        const queryTo = shiftDate(selectedDate, 1);
        const startOfDay = Timestamp.fromDate(new Date(`${queryFrom}T00:00:00Z`));
        const endOfDay = Timestamp.fromDate(new Date(`${queryTo}T23:59:59.999Z`));

        const punchesQuery = canFilterByUserIds
          ? query(
              collection(firestore, 'rawPunches'),
              where('logDate', '>=', startOfDay),
              where('logDate', '<=', endOfDay),
              where('userId', 'in', branchUserIds),
              orderBy('logDate')
            )
          : query(
              collection(firestore, 'rawPunches'),
              where('logDate', '>=', startOfDay),
              where('logDate', '<=', endOfDay),
              orderBy('logDate')
            );

        const leavesQuery = canFilterByUserIds
          ? query(collection(firestore, 'leaves'), where('employeeCode', 'in', branchUserIds))
          : collection(firestore, 'leaves');

        const [punchesSnapshot, shiftsSnapshot, leavesSnapshot] = await Promise.all([
          futureDateSelected ? Promise.resolve(null) : getDocs(punchesQuery),
          getDocs(collection(firestore, 'shifts')),
          getDocs(leavesQuery),
        ]);

        const shifts = shiftsSnapshot.docs.map((shiftDocument) => shiftDocument.data() as Shift);
        const leaves = leavesSnapshot.docs.map((leaveDocument) => leaveDocument.data() as LeaveRecord);

        const shiftTimesByEmployee = new Map<string, string[]>();
        shifts.forEach((shift) => {
          shift.employees?.forEach((shiftEmployee) => {
            const employeeCode = shiftEmployee.employeeCode?.trim().toLowerCase();
            if (!employeeCode || !branchEmployeeCodes.has(employeeCode)) return;
            const isAssignedForDate = (!shiftEmployee.fromDate || selectedDate >= shiftEmployee.fromDate)
              && (!shiftEmployee.toDate || selectedDate <= shiftEmployee.toDate);
            if (isAssignedForDate) {
              const times = shiftTimesByEmployee.get(employeeCode) ?? [];
              times.push(`${shift.startTime || '—'} - ${shift.endTime || '—'}`);
              shiftTimesByEmployee.set(employeeCode, times);
            }
          });
        });

        // Track total employees per designation and department (shared denominators
        // for both the assigned and actual views).
        const totalEmployeesByDesignation = new Map<string, Set<string>>();
        const totalEmployeesByDepartment = new Map<string, Set<string>>();
        employees.forEach((employee) => {
          const employeeCode = getStableEmployeeCode(employee);
          if (!employeeCode) return;

          const designation = employee.designation?.trim() || 'Unassigned Designation';
          if (!totalEmployeesByDesignation.has(designation)) totalEmployeesByDesignation.set(designation, new Set());
          totalEmployeesByDesignation.get(designation)!.add(employeeCode);

          const department = employee.department?.trim() || 'Unassigned Department';
          if (!totalEmployeesByDepartment.has(department)) totalEmployeesByDepartment.set(department, new Set());
          totalEmployeesByDepartment.get(department)!.add(employeeCode);
        });

        // Assigned view: employees with a shift assignment covering the date,
        // excluding those on approved full-day leave or weekly off.
        const assignedEmployeeCodes = new Set<string>();
        let hasAnyShiftAssignments = false;
        shifts.forEach((shift) => {
          shift.employees?.forEach((shiftEmployee) => {
            const employeeCode = shiftEmployee.employeeCode?.trim().toLowerCase();
            if (!employeeCode || !branchEmployeeCodes.has(employeeCode)) return;
            const isAssignedForDate = (!shiftEmployee.fromDate || selectedDate >= shiftEmployee.fromDate)
              && (!shiftEmployee.toDate || selectedDate <= shiftEmployee.toDate);
            if (!isAssignedForDate) return;
            hasAnyShiftAssignments = true;

            if (!employeeByCode.has(employeeCode)) return;

            // Exclude employees on approved full-day leave or weekly off.
            if (isOnLeaveOrWeekOff(employeeCode, selectedDate, leaves)) return;

            assignedEmployeeCodes.add(employeeCode);
          });
        });

        // Actual view: employees with at least one punch attributed to the date.
        const actualEmployeeCodes = new Set<string>();
        const firstPunchByEmployee = new Map<string, Date>();
        const anyPunchByEmployee = new Map<string, Date>();

        if (!futureDateSelected) {
          punchesSnapshot?.docs.forEach((punchDocument) => {
            const punch = punchDocument.data() as RawPunch;
            const employeeCode = punch.userId?.trim().toLowerCase();
            if (!employeeCode || !branchEmployeeCodes.has(employeeCode)) return;

            const punchDate = toDate(punch.logDate);
            if (!punchDate) return;

            // Attribute the punch to the correct attendance day, matching the logic
            // used by /attendance/records. This ensures night-shift out-punches that
            // occur after midnight are counted for the previous day.
            const attendanceDate = getAttendanceDate(punch, shifts);
            if (attendanceDate !== selectedDate) return;

            if (employeeByCode.has(employeeCode)) actualEmployeeCodes.add(employeeCode);

            if (punch.direction !== 'out') {
              const existing = firstPunchByEmployee.get(employeeCode);
              if (!existing || punchDate < existing) firstPunchByEmployee.set(employeeCode, punchDate);
            }
            const existingAny = anyPunchByEmployee.get(employeeCode);
            if (!existingAny || punchDate < existingAny) anyPunchByEmployee.set(employeeCode, punchDate);
          });
        }

        const groupByDesignationAndDepartment = (codes: Set<string>) => {
          const byDesignation = new Map<string, Set<string>>();
          const byDepartment = new Map<string, Set<string>>();
          codes.forEach((employeeCode) => {
            const employee = employeeByCode.get(employeeCode);
            if (!employee) return;

            const designation = employee.designation?.trim() || 'Unassigned Designation';
            if (!byDesignation.has(designation)) byDesignation.set(designation, new Set());
            byDesignation.get(designation)!.add(employeeCode);

            const department = employee.department?.trim() || 'Unassigned Department';
            if (!byDepartment.has(department)) byDepartment.set(department, new Set());
            byDepartment.get(department)!.add(employeeCode);
          });
          return { byDesignation, byDepartment };
        };

        const assignedGroups = groupByDesignationAndDepartment(assignedEmployeeCodes);
        const actualGroups = groupByDesignationAndDepartment(actualEmployeeCodes);

        // Share color assignments across both views so a designation/department
        // keeps the same color in the assigned and actual charts.
        const designationColors = new Map(
          Array.from(new Set([...assignedGroups.byDesignation.keys(), ...actualGroups.byDesignation.keys()]))
            .sort()
            .map((designation, index) => [designation, CHART_COLORS[index % CHART_COLORS.length]]),
        );
        const departmentColors = new Map(
          Array.from(new Set([...assignedGroups.byDepartment.keys(), ...actualGroups.byDepartment.keys()]))
            .sort()
            .map((department, index) => [department, CHART_COLORS[index % CHART_COLORS.length]]),
        );

        const getAssignedShiftBuckets = (employeeCode: string): (keyof DepartmentShiftCounts)[] => {
          const assignedTimes = shiftTimesByEmployee.get(employeeCode);
          if (!assignedTimes || assignedTimes.length === 0) return [];
          return [...new Set(assignedTimes.flatMap((time) => categorizeShiftTime(time)))];
        };

        const getPunch = (employeeCode: string): Date | undefined =>
          firstPunchByEmployee.get(employeeCode) ?? anyPunchByEmployee.get(employeeCode);

        const getActualShiftBuckets = (employeeCode: string): (keyof DepartmentShiftCounts)[] => {
          const punch = getPunch(employeeCode);
          const bucket = punch ? getShiftBucketFromPunch(punch) : null;
          return bucket ? [bucket] : [];
        };

        const formatPunchTime = (punch: Date): string =>
          `${String(punch.getUTCHours()).padStart(2, '0')}:${String(punch.getUTCMinutes()).padStart(2, '0')} (punch)`;

        const makeChartEmployee = (
          employeeCode: string,
          getShiftBuckets: (employeeCode: string) => (keyof DepartmentShiftCounts)[],
          getShiftTime: (employeeCode: string) => string,
        ): ChartEmployee => {
          const employee = employeeByCode.get(employeeCode);
          return {
            name: employee?.employeeName || employeeCode,
            employeeCode: employee?.employeeCode || employeeCode,
            subDesignation: employee?.subDesignation || '—',
            shiftTime: getShiftTime(employeeCode),
            shiftBuckets: getShiftBuckets(employeeCode),
          };
        };

        const byEmployeeName = (first: ChartEmployee, second: ChartEmployee) => first.name.localeCompare(second.name);

        const buildView = (
          groups: { byDesignation: Map<string, Set<string>>; byDepartment: Map<string, Set<string>> },
          getShiftBuckets: (employeeCode: string) => (keyof DepartmentShiftCounts)[],
          getShiftTime: (employeeCode: string) => string,
        ) => {
          const toChartEmployee = (employeeCode: string): ChartEmployee =>
            makeChartEmployee(employeeCode, getShiftBuckets, getShiftTime);

          const designationData = Array.from(groups.byDesignation.entries())
            .map(([label, employeesPresent]) => ({
              label,
              value: employeesPresent.size,
              total: totalEmployeesByDesignation.get(label)?.size || employeesPresent.size,
              color: designationColors.get(label) || CHART_COLORS[0],
            }))
            .sort((first, second) => second.value - first.value);

          const departmentData = Array.from(groups.byDepartment.entries())
            .map(([label, employeesPresent]) => ({
              label,
              value: employeesPresent.size,
              total: totalEmployeesByDepartment.get(label)?.size || employeesPresent.size,
              color: departmentColors.get(label) || CHART_COLORS[0],
            }))
            .sort((first, second) => second.value - first.value);

          const employeesByDesignation = Object.fromEntries(
            Array.from(groups.byDesignation.entries()).map(([designation, employeeCodes]) => [
              designation,
              Array.from(employeeCodes).map(toChartEmployee).sort((first, second) => first.name.localeCompare(second.name)),
            ]),
          );

          const employeesByDepartment = Object.fromEntries(
            Array.from(groups.byDepartment.entries()).map(([department, employeeCodes]) => [
              department,
              Array.from(employeeCodes).map(toChartEmployee).sort((first, second) => first.name.localeCompare(second.name)),
            ]),
          );

          const departmentShiftMap = new Map<string, DepartmentShiftCounts>();
          totalEmployeesByDepartment.forEach((_, department) => {
            departmentShiftMap.set(department, { morning: 0, mid: 0, night: 0 });
          });
          groups.byDepartment.forEach((codes, department) => {
            const counts = departmentShiftMap.get(department) ?? { morning: 0, mid: 0, night: 0 };
            codes.forEach((code) => {
              getShiftBuckets(code).forEach((bucket) => counts[bucket]++);
            });
            departmentShiftMap.set(department, counts);
          });

          const departmentShiftRows = Array.from(departmentShiftMap.entries()).sort(([deptA, countsA], [deptB, countsB]) => {
            const totalA = countsA.morning + countsA.mid + countsA.night;
            const totalB = countsB.morning + countsB.mid + countsB.night;
            if (totalB !== totalA) return totalB - totalA;
            return deptA.localeCompare(deptB);
          });

          return { designationData, departmentData, employeesByDesignation, employeesByDepartment, departmentShiftRows };
        };

        const getAssignedShiftTime = (code: string) => shiftTimesByEmployee.get(code)?.join(' · ') || 'No shift assigned';
        const assignedView = buildView(assignedGroups, getAssignedShiftBuckets, getAssignedShiftTime);

        const assignedEmptyText = !hasActiveEmployees
          ? 'No active employees for this date.'
          : hasAnyShiftAssignments
            ? 'No employees scheduled to work on this date.'
            : 'No shifts assigned for this date.';

        const nextCharts: AttendanceChart[] = [{
          key: 'assigned',
          title: 'Assigned',
          data: assignedView.designationData,
          employeesByDesignation: assignedView.employeesByDesignation,
          employeesByDepartment: assignedView.employeesByDepartment,
          departmentData: assignedView.departmentData,
          departmentShiftRows: assignedView.departmentShiftRows,
          emptyText: assignedEmptyText,
        }];

        if (!futureDateSelected) {
          const actualView = buildView(
            actualGroups,
            getActualShiftBuckets,
            (code) => {
              const punch = getPunch(code);
              return punch ? formatPunchTime(punch) : 'No punch';
            },
          );
          const presentAssignedCodes = Array.from(assignedEmployeeCodes)
            .filter((code) => actualEmployeeCodes.has(code));
          const toAssignedEmployee = (code: string) => makeChartEmployee(code, getAssignedShiftBuckets, getAssignedShiftTime);
          const assignedPresentEmployees = presentAssignedCodes.map(toAssignedEmployee).sort(byEmployeeName);
          const assignedAbsentEmployees = Array.from(assignedEmployeeCodes)
            .filter((code) => !actualEmployeeCodes.has(code))
            .map(toAssignedEmployee)
            .sort(byEmployeeName);
          nextCharts.push({
            key: 'actual',
            title: 'Actual',
            data: actualView.designationData,
            assignedPresentCount: presentAssignedCodes.length,
            assignedTotalCount: assignedEmployeeCodes.size,
            assignedPresentEmployees,
            assignedAbsentEmployees,
            employeesByDesignation: actualView.employeesByDesignation,
            employeesByDepartment: actualView.employeesByDepartment,
            departmentData: actualView.departmentData,
            departmentShiftRows: actualView.departmentShiftRows,
            emptyText: !hasActiveEmployees
              ? 'No active employees for this date.'
              : 'No data. No punches yet for this date.',
          });
        }

        setCharts(nextCharts.map((chart) => ({ ...chart, totalActiveEmployees: employees.length })));
      } catch (error) {
        console.error('Error fetching attendance insights:', error);
        setError('Failed to load attendance insights. Please try again.');
        setCharts([]);
      } finally {
        setAttendanceLoading(false);
      }
    };

    fetchAttendanceInsights();
  }, [selectedDate, branchFilter, branchesLoading]);

  const handleDesignationClick = (chart: AttendanceChart, designation: string) => {
    const employees = chart.employeesByDesignation[designation] ?? [];
    if (employees.length > 0) setSelectedGroup({ chartTitle: chart.title, groupLabel: designation, employees });
  };

  const handleDepartmentClick = (chart: AttendanceChart, department: string) => {
    const employees = chart.employeesByDepartment?.[department] ?? [];
    if (employees.length > 0) setSelectedGroup({ chartTitle: chart.title, groupLabel: department, employees });
  };

  return (
    <PageContainer>
      <div className="mt-4 flex items-center gap-3 py-3">
        <button
          onClick={() => navigate('/attendance')}
          className="p-1.5 rounded-lg hover:bg-secondary-100 transition-colors"
          aria-label="Go back"
        >
          <ArrowLeft size={20} className="text-secondary-600" />
        </button>
        <div>
          <h1 className="text-xl font-semibold text-secondary-900">Attendance Insights</h1>
        </div>
      </div>

      <div className="mt-4">
        <div className="card p-6 max-w-xl">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-12 h-12 rounded-full bg-amber-100 flex items-center justify-center">
              <Lightbulb className="w-6 h-6 text-amber-600" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-secondary-900">Attendance Insights</h2>
              <p className="text-sm text-secondary-500">View attendance breakdown for all employees.</p>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="insights-date" className="block mb-2 text-sm font-medium text-secondary-700">
                Date
              </label>
              <input
                id="insights-date"
                type="date"
                value={selectedDate}
                onChange={(event) => setSelectedDate(event.target.value)}
                className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
              />
            </div>
            <div>
              <label htmlFor="insights-branch" className="block mb-2 text-sm font-medium text-secondary-700">
                Branch
              </label>
              <select
                id="insights-branch"
                value={branchFilter}
                onChange={(event) => setBranchFilter(event.target.value)}
                disabled={isBranchManager || branchesLoading}
                className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
              >
                {branchesLoading ? (
                  <option value="">Loading branches...</option>
                ) : isBranchManager ? (
                  <option value={managerBranchName ?? ''}>{managerBranchName || 'No branch assigned'}</option>
                ) : (
                  <>
                    <option value="">All Branches</option>
                    {branchOptions.map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </>
                )}
              </select>
            </div>
          </div>
        </div>

        <div className="mt-6">
          {attendanceLoading || branchesLoading ? (
            <div className="text-center py-8 text-secondary-500 flex flex-col items-center gap-2">
              <RedSpinner />
              <span>{branchesLoading ? 'Loading branches...' : 'Loading attendance insights...'}</span>
            </div>
          ) : error ? (
            <div className="card p-6 text-center border-red-200 bg-red-50 text-red-700">
              <p className="font-medium">{error}</p>
              <button
                onClick={() => window.location.reload()}
                className="mt-3 px-4 py-2 text-sm font-medium bg-white border border-red-200 rounded-lg hover:bg-red-100 transition-colors"
              >
                Retry
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className={`grid gap-4 ${charts.length > 1 ? 'lg:grid-cols-2' : ''}`}>
                {charts.map((chart) => (
                  <PieChart
                    key={chart.key}
                    title={chart.title}
                    data={chart.data}
                    emptyText={chart.emptyText}
                    overallTotalEmployees={chart.totalActiveEmployees}
                    totalEmployeesLabel={
                      chart.key === 'assigned'
                        ? 'total employees are assigned'
                        : chart.key === 'actual'
                          ? 'total employees are present'
                          : undefined
                    }
                    totalLabel={chart.key === 'assigned' ? 'Assigned' : undefined}
                    percentageLabel={chart.key === 'assigned' ? 'of total employees assigned' : undefined}
                    totalsLine={renderTotalsSummary(chart, setSelectedGroup)}
                    summaryLine={renderAssignedPresenceSummary(chart, setSelectedGroup)}
                    centerValueClassName={chartCenterClass(chart)}
                    titleUppercase
                    showDetails={false}
                    className="min-w-0"
                  />
                ))}
              </div>
              <div className={`grid gap-4 ${charts.length > 1 ? 'lg:grid-cols-2' : ''}`}>
                {charts.map((chart) => (
                  <div key={chart.key} className="card p-5 bg-white border border-secondary-200 min-w-0">
                    <ChartBreakdown
                      title={`By Designation (${chart.title})`}
                      data={chart.data}
                      emptyText={chart.emptyText}
                      onLabelClick={(designation) => handleDesignationClick(chart, designation)}
                      showPercentage={false}
                    />
                  </div>
                ))}
              </div>
              <div className={`grid gap-4 ${charts.length > 1 ? 'lg:grid-cols-2' : ''}`}>
                {charts.map((chart) => (
                  <div key={chart.key} className="card p-5 bg-white border border-secondary-200 min-w-0">
                    <ChartBreakdown
                      title={`By Department (${chart.title})`}
                      data={chart.departmentData ?? []}
                      emptyText={chart.emptyText}
                      onLabelClick={(department) => handleDepartmentClick(chart, department)}
                      showPercentage={false}
                    />
                  </div>
                ))}
              </div>
              {charts.map((chart) => (
                <DepartmentShiftTable
                  key={chart.key}
                  rows={chart.departmentShiftRows ?? []}
                  employeesByDepartment={chart.employeesByDepartment ?? {}}
                  title={`Department-wise Shift Availability (${chart.title})`}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {selectedGroup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg overflow-hidden rounded-xl bg-white shadow-xl">
            <div className="flex items-start justify-between border-b border-secondary-200 p-5">
              <div>
                <h2 className="text-lg font-semibold text-secondary-900">{selectedGroup.groupLabel}</h2>
              </div>
              <button
                onClick={() => setSelectedGroup(null)}
                className="rounded-lg p-1.5 text-secondary-500 hover:bg-secondary-100 hover:text-secondary-900"
                aria-label="Close employee list"
              >
                <X size={20} />
              </button>
            </div>
            <div className="max-h-96 overflow-y-auto p-5">
              <div className="space-y-3">
                {selectedGroup.employees.map((employee) => (
                  <div key={employee.employeeCode} className="rounded-lg border border-secondary-200 p-3">
                    <p className="font-medium text-black">{employee.name}</p>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-secondary-500">
                      <span className="text-indigo-700">{employee.employeeCode}</span>
                      {employee.subDesignation !== '—' && (
                        <span className="text-indigo-700">{employee.subDesignation}</span>
                      )}
                      {employee.shiftTime && !employee.shiftTime.includes('(punch)') && employee.shiftTime !== 'No shift assigned' && (
                        <span className="text-green-700">Shift: {employee.shiftTime}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </PageContainer>
  );
};
