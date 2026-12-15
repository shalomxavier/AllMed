import { useState, useEffect, useRef, useMemo } from 'react';
import { ArrowLeft, Search, Calendar, ChevronLeft, ChevronRight, Clock, X, Filter, Pencil, Trash2, History, Plus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import * as XLSX from 'xlsx';
import { collection, getDocs, query, orderBy, limit, startAfter, where, Timestamp, QueryDocumentSnapshot, DocumentData, doc, updateDoc, deleteDoc, addDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '@/firebase/firebase';
import { useAuthContext } from '@/contexts/AuthContext';
import { useRole, usePermissions } from '@/permissions';
import { RedSpinner, useToast } from '@/components/common';
import { timeToMinutes } from '@/utils/shiftAssignments';
import { branchOnDate, groupHistoryByEmployee, wasAtBranchInRange, type BranchHistoryEntry } from '@/utils/branchHistory';
import { getAllBranchHistory } from '@/services/firestore/branchTransferService';
import {
  assignSessionsToShifts,
  computeShiftMetrics,
  outPunchBelongsToPreviousDay,
  pairPunchSessions,
  shiftDateAdd,
  type PunchSession,
  type ShiftTiming,
  type TimedPunch,
} from '@/utils/shiftAttendance';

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

const PAGE_SIZE = 50;

const toDate = (logDate: any): Date | null => {
  if (!logDate) return null;
  if (logDate?.toDate) return logDate.toDate();
  if (logDate instanceof Date) return logDate;
  return null;
};

const formatTimeHHMM = (date: Date | null): string => {
  if (!date) return '';
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
};

const formatMinutes = (minutes: number): string => {
  if (!isFinite(minutes) || minutes <= 0) return '';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
};

const formatLocalDate = (date: Date | null): string => {
  if (!date) return '';
  // Treat stored Firestore UTC timestamps as wall-clock dates.
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

interface PunchRef {
  id: string;
  time: Date;
  direction: 'in' | 'out';
  isEdited?: boolean;
}

interface HalfDayLeave {
  duration: 'half_day';
  halfDayPeriod: 'first_half' | 'second_half';
}

interface DailyRecord {
  id: string;
  userId: string;
  employeeName: string;
  department: string;
  location: string;
  shift: any | null;
  date: Date | null;
  inTime: Date | null;
  outTime: Date | null;
  inTimes: Date[];
  outTimes: Date[];
  inPunches: PunchRef[];
  outPunches: PunchRef[];
  workingDurationMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  overtimeMinutes: number;
  halfDayPeriod?: 'first_half' | 'second_half';
}

interface AnalyzeResult {
  type: 'in' | 'out';
  userId: string;
  employeeName: string;
  location: string;
  date: Date | null;
  shift: any | null;
  shiftTime: string;
  actualTime: Date;
  deviationMinutes: number;
  deviationLabel: string;
}

const SEARCH_LIMIT = 1000;
const ANALYSIS_THRESHOLD_MINUTES = 120;

export const RawPunchesPage: React.FC = () => {
  const navigate = useNavigate();
  const { currentUser, userData } = useAuthContext();
  const { isBranchManager } = useRole();
  const { hasPermission: checkPermission } = usePermissions();
  const { showToast } = useToast();
  const canAddPunch = checkPermission('attendanceLogs', 'rawPunches', 'add');
  const canEditPunch = checkPermission('attendanceLogs', 'rawPunches', 'edit');
  const canDeletePunch = checkPermission('attendanceLogs', 'rawPunches', 'delete');
  const canViewChangeTracker = checkPermission('attendanceLogs', 'changeTracker', 'view');

  const [allPunches, setAllPunches] = useState<RawPunch[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [employeeMap, setEmployeeMap] = useState<Record<string, string>>({});
  const [departmentMap, setDepartmentMap] = useState<Record<string, string>>({});
  const [workLocationMap, setWorkLocationMap] = useState<Record<string, string>>({});
  const [employeeDocIdMap, setEmployeeDocIdMap] = useState<Record<string, string>>({});
  const [branchHistory, setBranchHistory] = useState<Map<string, BranchHistoryEntry[]>>(new Map());
  const [employeeCodeOriginalMap, setEmployeeCodeOriginalMap] = useState<Record<string, string>>({});
  const [branchesList, setBranchesList] = useState<{ id: string; name: string; employeeIds: string[] }[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const [shiftsMap, setShiftsMap] = useState<Record<string, any[]>>({});
  const [halfDayLeavesMap, setHalfDayLeavesMap] = useState<Record<string, Record<string, HalfDayLeave>>>({});
  const [employeeLeaveCodeMap, setEmployeeLeaveCodeMap] = useState<Record<string, string>>({});
  const [employeesLoaded, setEmployeesLoaded] = useState(false);
  const [locationFilter, setLocationFilter] = useState('');
  const [managerBranch, setManagerBranch] = useState<string | null>(null);
  const [fromDate, setFromDate] = useState('');
  const [toDateFilter, setToDateFilter] = useState('');
  const [lastDoc, setLastDoc] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [exportFromDate, setExportFromDate] = useState('');
  const [exportToDate, setExportToDate] = useState('');
  const activeFilters = useRef({ fromDate: '', toDateFilter: '', locationFilter: '' });
  const [isAnalyzeModalOpen, setIsAnalyzeModalOpen] = useState(false);
  const [analyzeResults, setAnalyzeResults] = useState<AnalyzeResult[]>([]);
  const [analyzeFromDate, setAnalyzeFromDate] = useState('');
  const [analyzeToDate, setAnalyzeToDate] = useState('');
  const [analyzeLocationFilter, setAnalyzeLocationFilter] = useState('');
  const [analyzeSearchQuery, setAnalyzeSearchQuery] = useState('');
  const [isFixing, setIsFixing] = useState(false);
  const [expandedTimeCells, setExpandedTimeCells] = useState<Set<string>>(new Set());
  const [columnFilter, setColumnFilter] = useState<'late' | 'early' | null>(null);
  const [showTooltip, setShowTooltip] = useState<'late' | 'early' | null>(null);
  const [editingPunch, setEditingPunch] = useState<{ punch: PunchRef; record: DailyRecord } | null>(null);
  const [editTimeValue, setEditTimeValue] = useState('');
  const [editDirectionValue, setEditDirectionValue] = useState<'in' | 'out'>('in');
  const [deletingPunch, setDeletingPunch] = useState<{ punch: PunchRef; record: DailyRecord } | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editedPunchIds, setEditedPunchIds] = useState<Set<string>>(new Set());
  const [addingPunch, setAddingPunch] = useState<{ record: DailyRecord; direction: 'in' | 'out' } | null>(null);
  const [addTimeValue, setAddTimeValue] = useState('');

  useEffect(() => {
    if (!currentUser) return;
    const fetchEditedIds = async () => {
      try {
        const snapshot = await getDocs(query(collection(db, 'punchAuditLog'), where('action', '==', 'edit')));
        const ids = new Set<string>(snapshot.docs.map((doc) => doc.data().punchId as string));
        setEditedPunchIds(ids);
      } catch (error) {
        console.error('Error fetching edited punch IDs:', error);
      }
    };
    fetchEditedIds();
  }, [currentUser]);

  useEffect(() => {
    if (!loading) {
      setShowTooltip('late');
      const timer1 = setTimeout(() => {
        setShowTooltip('early');
      }, 3000);
      const timer2 = setTimeout(() => {
        setShowTooltip(null);
      }, 6000);
      return () => {
        clearTimeout(timer1);
        clearTimeout(timer2);
      };
    }
  }, [loading]);

  const handleColumnFilter = (filter: 'late' | 'early' | null) => {
    setColumnFilter(filter);
    setCurrentPageIndex(0);
  };

  const toggleTimeCell = (recordId: string, type: 'in' | 'out') => {
    const key = `${recordId}-${type}`;
    setExpandedTimeCells((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderTimeCell = (record: DailyRecord, type: 'in' | 'out') => {
    const punches = type === 'in' ? record.inPunches : record.outPunches;
    const key = `${record.id}-${type}`;
    const expanded = expandedTimeCells.has(key);
    const hasMultiple = punches.length > 1;
    if (punches.length === 0) return (
      <div className="flex items-center justify-center w-[42px]">
        {canAddPunch && (
          <button
            onClick={(e) => { e.stopPropagation(); setAddingPunch({ record, direction: type }); setAddTimeValue(''); }}
            className="p-0.5 rounded text-red-500 hover:text-red-700 hover:bg-red-50 transition-colors"
            title={`Add ${type} time`}
          >
            <Plus size={14} />
          </button>
        )}
      </div>
    );

    const renderPunchItem = (punch: PunchRef, isSecondary: boolean = false) => (
      <div key={punch.id} className="group/punch flex items-center gap-1">
        <span className={`${isSecondary ? 'text-secondary-500' : ''} ${punch.isEdited ? 'text-amber-700 font-medium' : ''}`}>{formatTimeHHMM(punch.time)}</span>
        {(canEditPunch || canDeletePunch) && (
          <div className="flex items-center gap-0.5 ml-0.5 opacity-0 group-hover/punch:opacity-100 transition-opacity">
            {canEditPunch && (
              <button
                onClick={(e) => { e.stopPropagation(); openEditPunch(punch, record); }}
                className="p-0.5 rounded text-blue-500 hover:text-secondary-700 hover:bg-secondary-100 transition-colors"
                title="Edit time"
              >
                <Pencil size={12} />
              </button>
            )}
            {hasMultiple && canDeletePunch && (
              <button
                onClick={(e) => { e.stopPropagation(); setDeletingPunch({ punch, record }); }}
                className="p-0.5 rounded text-red-500 hover:text-red-700 hover:bg-red-50 transition-colors"
                title="Delete punch"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        )}
      </div>
    );

    if (punches.length === 1) return renderPunchItem(punches[0]);

    return (
      <div className="flex flex-col gap-0.5">
        <div className="group/punch flex items-center gap-1">
          <span className={punches[0].isEdited ? 'text-amber-700 font-medium' : ''}>{formatTimeHHMM(punches[0].time)}</span>
          {!expanded && (
            <button
              onClick={() => toggleTimeCell(record.id, type)}
              className="text-secondary-500 hover:text-secondary-700 focus:outline-none"
              aria-label="Expand"
            >
              <ChevronRight size={14} />
            </button>
          )}
          {expanded && (
            <>
              {(canEditPunch || canDeletePunch) && (
                <div className="flex items-center gap-0.5 ml-0.5 opacity-0 group-hover/punch:opacity-100 transition-opacity">
                  {canEditPunch && (
                    <button
                      onClick={(e) => { e.stopPropagation(); openEditPunch(punches[0], record); }}
                      className="p-0.5 rounded text-blue-500 hover:text-secondary-700 hover:bg-secondary-100 transition-colors"
                      title="Edit time"
                    >
                      <Pencil size={12} />
                    </button>
                  )}
                  {canDeletePunch && (
                    <button
                      onClick={(e) => { e.stopPropagation(); setDeletingPunch({ punch: punches[0], record }); }}
                      className="p-0.5 rounded text-red-500 hover:text-red-700 hover:bg-red-50 transition-colors"
                      title="Delete punch"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              )}
              <button
                onClick={() => toggleTimeCell(record.id, type)}
                className="text-secondary-500 hover:text-secondary-700 focus:outline-none"
                aria-label="Collapse"
              >
                <ChevronRight size={14} className="rotate-90" />
              </button>
            </>
          )}
        </div>
        {expanded && punches.slice(1).map((punch) => renderPunchItem(punch, true))}
      </div>
    );
  };

  const openEditPunch = (punch: PunchRef, record: DailyRecord) => {
    const hours = String(punch.time.getUTCHours()).padStart(2, '0');
    const minutes = String(punch.time.getUTCMinutes()).padStart(2, '0');
    setEditTimeValue(`${hours}:${minutes}`);
    setEditDirectionValue(punch.direction);
    setEditingPunch({ punch, record });
  };

  const handleSaveEdit = async () => {
    if (!editingPunch || !editTimeValue || !currentUser || !canEditPunch) return;
    setIsSavingEdit(true);
    try {
      const { punch, record } = editingPunch;
      const [hours, minutes] = editTimeValue.split(':').map(Number);
      const originalDate = punch.time;
      const originalDirection = punch.direction;
      const newDate = new Date(Date.UTC(
        originalDate.getUTCFullYear(),
        originalDate.getUTCMonth(),
        originalDate.getUTCDate(),
        hours,
        minutes,
        0,
        0
      ));
      const newTimestamp = Timestamp.fromDate(newDate);
      const newDirection = editDirectionValue;

      // Write audit log
      await addDoc(collection(db, 'punchAuditLog'), {
        punchId: punch.id,
        action: 'edit',
        userId: record.userId,
        employeeName: record.employeeName,
        previousLogDate: Timestamp.fromDate(originalDate),
        newLogDate: newTimestamp,
        previousDirection: originalDirection,
        newDirection,
        direction: newDirection,
        editedBy: currentUser.uid,
        editedByName: userData?.name ?? '',
        editedAt: serverTimestamp(),
      });

      // Update the punch
      await updateDoc(doc(db, 'rawPunches', punch.id), { logDate: newTimestamp, direction: newDirection });

      // Update local state
      setAllPunches((prev) => prev.map((p) => p.id === punch.id ? { ...p, logDate: newTimestamp, direction: newDirection } : p));
      setEditedPunchIds((prev) => new Set([...prev, punch.id]));
      setEditingPunch(null);
      showToast('success', 'Punch updated successfully');
    } catch (error) {
      console.error('Error editing punch:', error);
      showToast('error', 'Failed to update punch time');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingPunch || !currentUser || !canDeletePunch) return;
    setIsSavingEdit(true);
    try {
      const { punch, record } = deletingPunch;

      // Write audit log BEFORE deleting
      await addDoc(collection(db, 'punchAuditLog'), {
        punchId: punch.id,
        action: 'delete',
        userId: record.userId,
        employeeName: record.employeeName,
        deletedLogDate: Timestamp.fromDate(punch.time),
        direction: punch.direction,
        editedBy: currentUser.uid,
        editedByName: userData?.name ?? '',
        editedAt: serverTimestamp(),
      });

      // Hard-delete the punch
      await deleteDoc(doc(db, 'rawPunches', punch.id));

      // Update local state
      setAllPunches((prev) => prev.filter((p) => p.id !== punch.id));
      setDeletingPunch(null);
      showToast('success', 'Punch deleted successfully');
    } catch (error) {
      console.error('Error deleting punch:', error);
      showToast('error', 'Failed to delete punch');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleAddPunch = async () => {
    if (!addingPunch || !addTimeValue || !currentUser || !canAddPunch) return;
    setIsSavingEdit(true);
    try {
      const { record, direction } = addingPunch;
      const recordDate = record.date!;
      const [hours, minutes] = addTimeValue.split(':').map(Number);
      const punchDate = new Date(Date.UTC(
        recordDate.getUTCFullYear(),
        recordDate.getUTCMonth(),
        recordDate.getUTCDate(),
        hours,
        minutes,
        0,
        0
      ));
      const logDate = Timestamp.fromDate(punchDate);

      // Create the new punch document
      const newPunchDoc = await addDoc(collection(db, 'rawPunches'), {
        userId: record.userId,
        direction,
        logDate,
        month: recordDate.getUTCMonth() + 1,
        year: recordDate.getUTCFullYear(),
        sourceTable: 'manual',
      });

      // Write audit log
      await addDoc(collection(db, 'punchAuditLog'), {
        punchId: newPunchDoc.id,
        action: 'add',
        userId: record.userId,
        employeeName: record.employeeName,
        newLogDate: logDate,
        direction,
        editedBy: currentUser.uid,
        editedByName: userData?.name ?? '',
        editedAt: serverTimestamp(),
      });

      // Update local state
      setAllPunches((prev) => [...prev, { id: newPunchDoc.id, userId: record.userId, direction, logDate, month: recordDate.getUTCMonth() + 1, year: recordDate.getUTCFullYear(), sourceTable: 'manual' }]);
      setEditedPunchIds((prev) => new Set([...prev, newPunchDoc.id]));
      setAddingPunch(null);
      showToast('success', `${direction === 'in' ? 'In' : 'Out'} time added successfully`);
    } catch (error) {
      console.error('Error adding punch:', error);
      showToast('error', 'Failed to add punch');
    } finally {
      setIsSavingEdit(false);
    }
  };

  useEffect(() => {
    const today = new Date();
    const firstDayOfMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    const formatDateLocal = (date: Date) => {
      // Use UTC components to match the wall-clock interpretation of stored timestamps.
      const year = date.getUTCFullYear();
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const day = String(date.getUTCDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    };
    const from = formatDateLocal(firstDayOfMonth);
    const to = formatDateLocal(today);
    setFromDate(from);
    setToDateFilter(to);
    setExportFromDate(from);
    setExportToDate(to);
  }, []);

  // Returns null when no branch filter is active (i.e. show everything).
  // Returns a (possibly empty) array of matching userIds when a branch IS selected,
  // so that a branch with zero matching employees correctly shows zero results
  // instead of silently falling back to "no filter".
  // Matches by employee.workLocation (same source of truth used by EmployeesPage,
  // ReportsPage, InsightsPage) rather than branches.employeeIds, which can go stale.
  // Branch membership is resolved per date from employeeBranchHistory, so a
  // transferred employee belongs to each branch only for their stint there.
  const getUserIdsForBranch = (branchName: string, from: string, to: string): string[] | null => {
    if (!branchName) return null;
    return Object.entries(workLocationMap)
      .filter(([key, loc]) => wasAtBranchInRange(branchHistory, employeeDocIdMap[key] ?? '', branchName, from || '0000-01-01', to || '9999-12-31', loc))
      .map(([key]) => employeeCodeOriginalMap[key] ?? key);
  };

  const recordLocation = (key: string, attendanceDate: string): string =>
    branchOnDate(branchHistory, employeeDocIdMap[key] ?? '', attendanceDate, workLocationMap[key] || '');

  const buildQueryConstraints = (from: string, to: string, userIds: string[] | null, cursor?: QueryDocumentSnapshot<DocumentData>) => {
    const constraints: any[] = [orderBy('logDate', 'desc')];

    // Expand the actual Firestore query by one day on each side so night-shift
    // out-punches on adjacent calendar days are available for merging.
    const shiftDate = (dateStr: string, days: number): string => {
      const d = new Date(dateStr + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + days);
      return formatLocalDate(d);
    };
    const queryFrom = from ? shiftDate(from, -1) : '';
    const queryTo = to ? shiftDate(to, 1) : '';

    if (queryFrom) {
      const fromTs = Timestamp.fromDate(new Date(queryFrom + 'T00:00:00Z'));
      constraints.push(where('logDate', '>=', fromTs));
    }
    if (queryTo) {
      const toTs = Timestamp.fromDate(new Date(queryTo + 'T23:59:59Z'));
      constraints.push(where('logDate', '<=', toTs));
    }
    if (userIds && userIds.length > 0) {
      constraints.push(where('userId', 'in', userIds.slice(0, 30)));
    }
    if (cursor) constraints.push(startAfter(cursor));
    constraints.push(limit(SEARCH_LIMIT));
    return constraints;
  };

  const fetchPage = async (from = fromDate, to = toDateFilter, loc = locationFilter) => {
    if (!currentUser) return;
    activeFilters.current = { fromDate: from, toDateFilter: to, locationFilter: loc };
    setLoading(true);
    try {
      const userIds = getUserIdsForBranch(loc, from, to);
      // Branch selected but no employees match it: show zero results instead of
      // silently skipping the filter (Firestore 'in' rejects empty arrays).
      if (userIds !== null && userIds.length === 0) {
        setAllPunches([]);
        setLastDoc(null);
        setHasMore(false);
        setCurrentPageIndex(0);
        return;
      }
      const constraints = buildQueryConstraints(from, to, userIds);
      const snapshot = await getDocs(query(collection(db, 'rawPunches'), ...constraints));
      console.log('[fetchPage] docs returned:', snapshot.docs.length, 'hasMore:', snapshot.docs.length === SEARCH_LIMIT);
      const data: RawPunch[] = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      setAllPunches(data);
      setLastDoc(snapshot.docs[snapshot.docs.length - 1] ?? null);
      setHasMore(snapshot.docs.length === SEARCH_LIMIT);
      setCurrentPageIndex(0);
    } catch (error) {
      console.error('Error fetching rawPunches:', error);
    } finally {
      setLoading(false);
    }
  };

  // When searching, in-memory filtering must run against every matching record in the
  // date range, not just the first SEARCH_LIMIT batch — otherwise results outside the
  // initially-loaded page silently disappear from the search. Loop through all pages.
  const fetchAllForSearch = async (from = fromDate, to = toDateFilter, loc = locationFilter) => {
    if (!currentUser) return;
    activeFilters.current = { fromDate: from, toDateFilter: to, locationFilter: loc };
    setLoading(true);
    try {
      const userIds = getUserIdsForBranch(loc, from, to);
      if (userIds !== null && userIds.length === 0) {
        setAllPunches([]);
        setLastDoc(null);
        setHasMore(false);
        setCurrentPageIndex(0);
        return;
      }
      const all: RawPunch[] = [];
      let cursor: QueryDocumentSnapshot<DocumentData> | undefined = undefined;
      while (true) {
        const constraints = buildQueryConstraints(from, to, userIds, cursor);
        const snapshot = await getDocs(query(collection(db, 'rawPunches'), ...constraints));
        const data: RawPunch[] = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
        all.push(...data);
        if (snapshot.docs.length < SEARCH_LIMIT) break;
        cursor = snapshot.docs[snapshot.docs.length - 1];
      }
      setAllPunches(all);
      setLastDoc(null);
      setHasMore(false);
      setCurrentPageIndex(0);
    } catch (error) {
      console.error('Error fetching all rawPunches for search:', error);
    } finally {
      setLoading(false);
    }
  };

  const fetchMorePunches = async () => {
    if (!currentUser || !lastDoc || loadingMore) return;
    const { fromDate: from, toDateFilter: to, locationFilter: loc } = activeFilters.current;
    setLoadingMore(true);
    try {
      const userIds = getUserIdsForBranch(loc, from, to);
      if (userIds !== null && userIds.length === 0) {
        setHasMore(false);
        return;
      }
      const constraints = buildQueryConstraints(from, to, userIds, lastDoc);
      const snapshot = await getDocs(query(collection(db, 'rawPunches'), ...constraints));
      const data: RawPunch[] = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      setAllPunches((prev) => {
        const merged = [...prev, ...data];
        setCurrentPageIndex(Math.floor(prev.length / PAGE_SIZE));
        return merged;
      });
      setLastDoc(snapshot.docs[snapshot.docs.length - 1] ?? null);
      setHasMore(snapshot.docs.length === SEARCH_LIMIT);
    } catch (error) {
      console.error('Error fetching more rawPunches:', error);
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!currentUser) return;
    setEmployeesLoaded(false);
    fetchEmployees();
    fetchShifts();
    fetchBranches();
    fetchHalfDayLeaves();
  }, [currentUser]);

  useEffect(() => {
    const resolveManagerBranch = async () => {
      if (isBranchManager && currentUser) {
        try {
          const branchQuery = query(collection(db, 'branches'), where('managerId', '==', currentUser.uid));
          const branchSnapshot = await getDocs(branchQuery);
          const branchName = branchSnapshot.empty ? '' : (branchSnapshot.docs[0].data().name || '');
          setManagerBranch(branchName);
          setLocationFilter(branchName);
        } catch (err) {
          console.error('Error resolving manager branch:', err);
          setManagerBranch('');
        }
      }
    };
    resolveManagerBranch();
  }, [currentUser, userData]);

  useEffect(() => {
    if (!currentUser || !employeesLoaded) return;
    if (debouncedSearch.trim()) {
      fetchAllForSearch(fromDate, toDateFilter, locationFilter);
    } else {
      fetchPage(fromDate, toDateFilter, locationFilter);
    }
  }, [currentUser, employeesLoaded]);

  useEffect(() => {
    if (!currentUser || !employeesLoaded) return;
    setLastDoc(null);
    setHasMore(false);
    if (debouncedSearch.trim()) {
      fetchAllForSearch(fromDate, toDateFilter, locationFilter);
    } else {
      fetchPage(fromDate, toDateFilter, locationFilter);
    }
  }, [fromDate, toDateFilter, locationFilter, debouncedSearch]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 500);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setCurrentPageIndex(0);
  }, [debouncedSearch, fromDate, toDateFilter, locationFilter]);


  const fetchEmployees = async () => {
    if (!currentUser) return;
    try {
      const map: Record<string, string> = {};
      const deptMap: Record<string, string> = {};
      const workLocMap: Record<string, string> = {};
      const originalCaseMap: Record<string, string> = {};
      const leaveCodeMap: Record<string, string> = {};
      const docIdMap: Record<string, string> = {};
      const [snapshot, history] = await Promise.all([getDocs(collection(db, 'employees')), getAllBranchHistory()]);
      snapshot.forEach((doc) => {
        const data = doc.data();
        const rawCode = (data.employeeCodeInDevice ?? '').toString().trim();
        const key = rawCode.toLowerCase();
        if (key) {
          docIdMap[key] = doc.id;
          map[key] = data.employeeName ?? '';
          deptMap[key] = data.department ?? '';
          workLocMap[key] = data.workLocation ?? '';
          originalCaseMap[key] = rawCode;
          leaveCodeMap[key] = (data.employeeCode ?? rawCode).toString().trim().toLowerCase();
        }
      });
      setEmployeeMap(map);
      setDepartmentMap(deptMap);
      setWorkLocationMap(workLocMap);
      setEmployeeCodeOriginalMap(originalCaseMap);
      setEmployeeLeaveCodeMap(leaveCodeMap);
      setEmployeeDocIdMap(docIdMap);
      setBranchHistory(groupHistoryByEmployee(history));
      setEmployeesLoaded(true);
    } catch (error) {
      console.error('Error fetching employees:', error);
    }
  };

  const fetchHalfDayLeaves = async () => {
    try {
      const snapshot = await getDocs(collection(db, 'leaves'));
      const map: Record<string, Record<string, HalfDayLeave>> = {};
      snapshot.forEach((leaveDoc) => {
        const data = leaveDoc.data();
        if (data.duration !== 'half_day' || (data.status && data.status !== 'approved') || !['first_half', 'second_half'].includes(data.halfDayPeriod)) return;
        const employeeCode = (data.employeeCode ?? '').toString().trim().toLowerCase();
        if (!employeeCode) return;
        const dates: string[] = data.dates?.length ? data.dates : data.fromDate ? [data.fromDate] : [];
        if (!map[employeeCode]) map[employeeCode] = {};
        dates.forEach((date) => {
          map[employeeCode][date] = { duration: 'half_day', halfDayPeriod: data.halfDayPeriod };
        });
      });
      setHalfDayLeavesMap(map);
    } catch (error) {
      console.error('Error fetching half-day leaves:', error);
    }
  };

  const fetchBranches = async () => {
    try {
      const snapshot = await getDocs(collection(db, 'branches'));
      const list = snapshot.docs.map((b) => ({ id: b.id, name: b.data().name || '', employeeIds: b.data().employeeIds || [] }));
      setBranchesList(list);
    } catch (error) {
      console.error('Error fetching branches:', error);
    }
  };

  const fetchShifts = async () => {
    if (!currentUser) return;
    try {
      const snapshot = await getDocs(collection(db, 'shifts'));
      const map: Record<string, any[]> = {};
      snapshot.forEach((doc) => {
        const data = doc.data();
        const employees: any[] = data.employees ?? [];
        employees.forEach((emp) => {
          const code = (emp.employeeCode ?? '').toString().trim().toLowerCase();
          if (code) {
            if (!map[code]) map[code] = [];
            map[code].push({
              name: data.name ?? '',
              startTime: data.startTime,
              endTime: data.endTime,
              fromDate: emp.fromDate,
              toDate: emp.toDate,
              id: doc.id
            });
          }
        });
      });
      setShiftsMap(map);
    } catch (error) {
      console.error('Error fetching shifts:', error);
    }
  };


  const handleNextPage = () => {
    if (currentPageIndex < totalPages - 1) {
      setCurrentPageIndex(currentPageIndex + 1);
    } else if (hasMore) {
      fetchMorePunches();
    }
  };

  const handlePrevPage = () => {
    if (currentPageIndex > 0) {
      setCurrentPageIndex(currentPageIndex - 1);
    }
  };

  const openAnalyzeModal = () => {
    setAnalyzeFromDate(fromDate);
    setAnalyzeToDate(toDateFilter);
    setAnalyzeLocationFilter(locationFilter);
    setAnalyzeSearchQuery(searchQuery);
    runAnalysis(fromDate, toDateFilter);
    setIsAnalyzeModalOpen(true);
  };

  const runAnalysis = (from: string, to: string) => {
    const filteredByDate = dailyRecords.filter((record) => {
      if (!record.date) return false;
      const dateStr = formatLocalDate(record.date);
      if (from && dateStr < from) return false;
      if (to && dateStr > to) return false;
      return true;
    });

    const buildAnomaly = (
      type: 'in' | 'out',
      record: DailyRecord,
      actualTime: Date,
      shiftTime: string
    ): AnalyzeResult | null => {
      const [h, m] = shiftTime.split(':').map(Number);
      const shiftMin = h * 60 + m;
      const actualMin = actualTime.getUTCHours() * 60 + actualTime.getUTCMinutes();
      const diffMin = actualMin - shiftMin;
      if (Math.abs(diffMin) <= ANALYSIS_THRESHOLD_MINUTES) return null;
      return {
        type,
        userId: record.userId,
        employeeName: record.employeeName,
        location: record.location,
        date: record.date,
        shift: record.shift,
        shiftTime,
        actualTime,
        deviationMinutes: diffMin,
        deviationLabel:
          diffMin < 0
            ? `${Math.round(Math.abs(diffMin) / 60)}h early`
            : `${Math.round(Math.abs(diffMin) / 60)}h ${type === 'in' ? 'late' : 'overtime'}`,
      };
    };

    const anomalies = filteredByDate.flatMap((record) => {
      const items: AnalyzeResult[] = [];
      const shift = record.shift;
      if (!shift) return items;

      if (record.halfDayPeriod !== 'first_half') record.inTimes.forEach((inTime) => {
        const anomaly = shift.startTime ? buildAnomaly('in', record, inTime, shift.startTime) : null;
        if (anomaly) items.push(anomaly);
      });

      if (record.halfDayPeriod !== 'second_half') record.outTimes.forEach((outTime) => {
        const anomaly = shift.endTime ? buildAnomaly('out', record, outTime, shift.endTime) : null;
        if (anomaly) items.push(anomaly);
      });

      return items;
    });

    setAnalyzeResults(anomalies);
  };

  const filteredAnalyzeResults = useMemo(() => {
    const search = analyzeSearchQuery.trim().toLowerCase();
    return analyzeResults.filter((result) => {
      if (analyzeLocationFilter && result.location !== analyzeLocationFilter) return false;
      if (!search) return true;
      const date = result.date ? formatLocalDate(result.date) : '';
      return (
        result.userId.toLowerCase().includes(search) ||
        result.employeeName.toLowerCase().includes(search) ||
        result.location.toLowerCase().includes(search) ||
        result.type.includes(search) ||
        date.includes(search)
      );
    });
  }, [analyzeResults, analyzeLocationFilter, analyzeSearchQuery]);

  const findPunchToFixInArray = (result: AnalyzeResult, punches: RawPunch[]): RawPunch | null => {
    if (!result.date || !result.actualTime) return null;
    const targetDateStr = formatLocalDate(result.date);
    const targetUserId = result.userId.trim().toLowerCase();
    const targetTime = result.actualTime.getTime();
    const targetTimeStr = formatTimeHHMM(result.actualTime);
    const originalDirection = result.type;

    return (
      punches.find((p) => {
        if (!p.userId || !p.logDate) return false;
        const d = toDate(p.logDate);
        if (!d) return false;
        const dateStr = formatLocalDate(d);
        const sameUser = p.userId.trim().toLowerCase() === targetUserId;
        const sameDate = dateStr === targetDateStr;
        const sameDirection = (p.direction || '').toLowerCase() === originalDirection;
        const sameTime = d.getTime() === targetTime || formatTimeHHMM(d) === targetTimeStr;
        return sameUser && sameDate && sameDirection && sameTime;
      }) ?? null
    );
  };

  const testDirectionSwapInArray = (result: AnalyzeResult): boolean => {
    if (!result.shift) return false;

    const parseTime = (time: string) => {
      const [h, m] = time.split(':').map(Number);
      return h * 60 + m;
    };

    const actualMin = result.actualTime.getUTCHours() * 60 + result.actualTime.getUTCMinutes();
    const shiftTimeStr = result.type === 'in' ? result.shift.endTime : result.shift.startTime;
    if (!shiftTimeStr) return false;
    const shiftMin = parseTime(shiftTimeStr);
    const diffMin = actualMin - shiftMin;
    return Math.abs(diffMin) <= ANALYSIS_THRESHOLD_MINUTES;
  };

  const handleFixAnomalies = async () => {
    if (filteredAnalyzeResults.length === 0 || isFixing) return;
    const resultsToFix = [...filteredAnalyzeResults];
    setIsFixing(true);
    let fixedCount = 0;
    let workingPunches = [...allPunches];

    try {
      const plannedFixes: { id: string; newDirection: string }[] = [];

      for (const result of resultsToFix) {
        const punchToFix = findPunchToFixInArray(result, workingPunches);
        if (!punchToFix) continue;

        const newDirection = punchToFix.direction === 'in' ? 'out' : 'in';
        const isResolved = testDirectionSwapInArray(result);
        if (!isResolved) continue;

        plannedFixes.push({ id: punchToFix.id, newDirection });
        workingPunches = workingPunches.map((p) =>
          p.id === punchToFix.id ? { ...p, direction: newDirection } : p
        );
        fixedCount++;
      }

      for (const fix of plannedFixes) {
        await updateDoc(doc(db, 'rawPunches', fix.id), { direction: fix.newDirection });
      }

      if (plannedFixes.length > 0) {
        setAllPunches(workingPunches);
      }

      setIsAnalyzeModalOpen(false);
      const toastMessage =
        fixedCount === 0
          ? `No anomalies could be auto-fixed: the swapped direction did not fall within the allowed shift window.`
          : `Fixed ${fixedCount} of ${resultsToFix.length} anomalies.`;
      showToast('success', toastMessage);
    } catch (error) {
      console.error('Error fixing anomalies:', error);
      showToast('error', 'Error fixing anomalies. Please try again.');
    } finally {
      setIsFixing(false);
    }

    runAnalysis(analyzeFromDate, analyzeToDate);
  };

  const fetchAllPunchesForExport = async (from: string, to: string, loc: string): Promise<RawPunch[]> => {
    if (!currentUser) return [];
    const all: RawPunch[] = [];
    let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
    const userIds = getUserIdsForBranch(loc, from, to);
    if (userIds !== null && userIds.length === 0) return [];
    while (true) {
      const constraints = buildQueryConstraints(from, to, userIds, cursor || undefined);
      const snapshot = await getDocs(query(collection(db, 'rawPunches'), ...constraints));
      const data: RawPunch[] = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      all.push(...data);
      if (snapshot.docs.length < SEARCH_LIMIT) break;
      cursor = snapshot.docs[snapshot.docs.length - 1];
    }
    return all;
  };

  const exportRecordsToExcel = (records: DailyRecord[], from: string, to: string) => {
    const headers = [
      'ID',
      'Name',
      'Department',
      'Branch',
      'Shift',
      'Date',
      'In',
      'Out',
      'Duration',
      'Late In',
      'Early Out',
      'Overtime',
    ];
    const rows = records.map((record) => [
      record.userId,
      record.employeeName,
      record.department,
      record.location,
      record.shift ? record.shift.name || `${record.shift.startTime} - ${record.shift.endTime}` : '',
      record.inTimes.length > 0 ? record.inTimes.map(formatTimeHHMM).join(', ') : '',
      record.outTimes.length > 0 ? record.outTimes.map(formatTimeHHMM).join(', ') : '',
      record.workingDurationMinutes > 0 ? formatMinutes(record.workingDurationMinutes) : '',
      record.lateMinutes > 0 ? formatMinutes(record.lateMinutes) : '',
      record.earlyMinutes > 0 ? formatMinutes(record.earlyMinutes) : '',
      record.overtimeMinutes > 0 ? formatMinutes(record.overtimeMinutes) : '',
    ]);
    const data = [headers, ...rows];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = headers.map((header, idx) => {
      const maxLen = Math.max(header.length, ...rows.map((row) => String(row[idx] ?? '').length));
      return { wch: Math.min(Math.max(maxLen + 2, 10), 40) };
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Attendance');
    const fromLabel = from || 'all';
    const toLabel = to || 'all';
    XLSX.writeFile(wb, `attendance-${fromLabel}-to-${toLabel}.xlsx`);
  };

  // All shifts covering the date, ordered by start time. An employee may have
  // multiple non-overlapping shifts on the same day.
  const getShiftsForUser = (userId: string, dateStr: string): ShiftTiming[] => {
    if (!userId) return [];
    const key = userId.trim().toLowerCase();
    const shifts = shiftsMap[key];
    if (!shifts || shifts.length === 0) return [];
    return shifts
      .filter((s) => (!s.fromDate || dateStr >= s.fromDate) && (!s.toDate || dateStr <= s.toDate))
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
  };

  const getAttendanceDate = (punch: RawPunch): string | null => {
    const d = toDate(punch.logDate);
    if (!d || !punch.userId) return null;
    const dateStr = formatLocalDate(d);

    // An out-punch belongs to the previous day when that day had a night shift
    // whose end window covers the punch time. This stays correct when the
    // employee also has a day shift on the punch's calendar date.
    if (punch.direction !== 'out') return dateStr;

    const timeMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    const prevDay = shiftDateAdd(dateStr, -1);
    if (outPunchBelongsToPreviousDay(timeMin, getShiftsForUser(punch.userId, prevDay))) return prevDay;
    return dateStr;
  };

  const computeDailyRecords = (punches: RawPunch[]): DailyRecord[] => {
    // Phase 1: Group punches by userId + attendance day (handles night-shift out-punches)
    const groups: Record<string, RawPunch[]> = {};
    punches.forEach((punch) => {
      const attendanceDate = getAttendanceDate(punch);
      if (!attendanceDate || !punch.userId) return;
      const dateKey = `${punch.userId.trim().toLowerCase()}_${attendanceDate}`;
      if (!groups[dateKey]) groups[dateKey] = [];
      groups[dateKey].push(punch);
    });

    return Object.entries(groups).flatMap(([groupKey, punches]) => {
      const [key, attendanceDate] = [groupKey.substring(0, groupKey.lastIndexOf('_')), groupKey.substring(groupKey.lastIndexOf('_') + 1)];
      const sorted = [...punches].sort((a, b) => {
        const dA = toDate(a.logDate);
        const dB = toDate(b.logDate);
        if (!dA || !dB) return 0;
        return dA.getTime() - dB.getTime();
      });

      const firstPunch = sorted[0];
      const userId = firstPunch.userId ?? '';
      const date = new Date(attendanceDate + 'T00:00:00Z');
      const shifts = getShiftsForUser(userId, attendanceDate);
      const leaveCode = employeeLeaveCodeMap[key] ?? key;
      const halfDayPeriod = halfDayLeavesMap[leaveCode]?.[attendanceDate]?.halfDayPeriod;

      const buildRecord = (shift: ShiftTiming | null, segmentPunches: RawPunch[], sessions?: PunchSession[], idSuffix = ''): DailyRecord => {
        const firstIn = segmentPunches.find((p) => p.direction === 'in');
        const lastOut = [...segmentPunches].reverse().find((p) => p.direction === 'out');
        const inDate = toDate(firstIn?.logDate ?? null);
        const outDate = toDate(lastOut?.logDate ?? null);
        const inTimes = segmentPunches
          .filter((p) => p.direction === 'in')
          .map((p) => toDate(p.logDate))
          .filter((d): d is Date => d !== null);
        const outTimes = segmentPunches
          .filter((p) => p.direction === 'out')
          .map((p) => toDate(p.logDate))
          .filter((d): d is Date => d !== null);
        const inPunches: PunchRef[] = segmentPunches
          .filter((p) => p.direction === 'in' && toDate(p.logDate))
          .map((p) => ({ id: p.id, time: toDate(p.logDate)!, direction: 'in' as const, isEdited: editedPunchIds.has(p.id) }));
        const outPunches: PunchRef[] = segmentPunches
          .filter((p) => p.direction === 'out' && toDate(p.logDate))
          .map((p) => ({ id: p.id, time: toDate(p.logDate)!, direction: 'out' as const, isEdited: editedPunchIds.has(p.id) }));
        const metrics = computeShiftMetrics(shift, inDate, outDate, {
          skipLate: halfDayPeriod === 'first_half',
          skipEarlyOvertime: halfDayPeriod === 'second_half',
          sumSessions: sessions,
        });

        return {
          id: `${key}_${attendanceDate}${idSuffix}`,
          userId,
          employeeName: employeeMap[key] ?? '',
          department: departmentMap[key] ?? '',
          location: recordLocation(key, attendanceDate),
          shift,
          date,
          inTime: inDate,
          outTime: outDate,
          inTimes,
          outTimes,
          inPunches,
          outPunches,
          ...metrics,
          halfDayPeriod,
        };
      };

      // Single (or no) shift: one record per day, as before.
      if (shifts.length <= 1) return [buildRecord(shifts[0] ?? null, sorted)];

      // Multiple same-day shifts: pair punches into in→out sessions and
      // attribute each session to the shift it best fits. Every shift gets a
      // record, so a missing session shows up as a missing IN/OUT.
      const timed: TimedPunch[] = [];
      sorted.forEach((p) => {
        const time = toDate(p.logDate);
        if (!time || (p.direction !== 'in' && p.direction !== 'out')) return;
        timed.push({ id: p.id, time, direction: p.direction, isEdited: editedPunchIds.has(p.id) });
      });
      const sessions = pairPunchSessions(timed);
      const sessionsByShift = assignSessionsToShifts(sessions, shifts, attendanceDate);

      return shifts.map((shift, index) => {
        const shiftSessions = sessionsByShift.get(index) ?? [];
        const punchIds = new Set(shiftSessions.flatMap((s) => [...s.inPunches, ...s.outPunches].map((p) => p.id)));
        const segment = sorted.filter((p) => punchIds.has(p.id));
        return buildRecord(shift, segment, shiftSessions, `_${shift.id ?? index}`);
      });
    });
  };

  const handleExportConfirm = async () => {
    setIsExportModalOpen(false);
    setLoading(true);
    try {
      const punches = await fetchAllPunchesForExport(exportFromDate, exportToDate, locationFilter);
      const records = computeDailyRecords(punches).filter((record) => {
        // Keep exports aligned with the user's selected export range even though
        // the fetch was widened for night-shift merging.
        if (exportFromDate || exportToDate) {
          const recordDateStr = record.date ? formatLocalDate(record.date) : '';
          if (recordDateStr) {
            if (exportFromDate && recordDateStr < exportFromDate) return false;
            if (exportToDate && recordDateStr > exportToDate) return false;
          }
        }
        if (locationFilter && record.location !== locationFilter) return false;

        if (debouncedSearch.trim()) {
          const q = debouncedSearch.toLowerCase();
          return (
            record.userId.toLowerCase().includes(q) ||
            record.employeeName.toLowerCase().includes(q) ||
            record.department.toLowerCase().includes(q) ||
            record.location.toLowerCase().includes(q)
          );
        }
        return true;
      });
      exportRecordsToExcel(records, exportFromDate, exportToDate);
    } catch (error) {
      console.error('Error exporting records:', error);
      showToast('error', 'Failed to export records. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const dailyRecords: DailyRecord[] = useMemo(() => computeDailyRecords(allPunches), [allPunches, employeeMap, departmentMap, workLocationMap, employeeDocIdMap, branchHistory, shiftsMap, editedPunchIds, halfDayLeavesMap, employeeLeaveCodeMap]);

  const filteredRecords = dailyRecords.filter((record) => {
    // The underlying fetch is widened by one day so night-shift merges work, but
    // the table should still only display rows whose start date is within the
    // user's selected range.
    if (fromDate || toDateFilter) {
      const recordDateStr = record.date ? formatLocalDate(record.date) : '';
      if (recordDateStr) {
        if (fromDate && recordDateStr < fromDate) return false;
        if (toDateFilter && recordDateStr > toDateFilter) return false;
      }
    }
    // Transferred employees only appear under a branch for their stint there.
    if (locationFilter && record.location !== locationFilter) return false;

    if (debouncedSearch.trim()) {
      const q = debouncedSearch.toLowerCase();
      return (
        record.userId.toLowerCase().includes(q) ||
        record.employeeName.toLowerCase().includes(q) ||
        record.department.toLowerCase().includes(q) ||
        record.location.toLowerCase().includes(q)
      );
    }
    if (columnFilter === 'late') {
      return record.lateMinutes > 0;
    }
    if (columnFilter === 'early') {
      return record.earlyMinutes > 0;
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / PAGE_SIZE));
  const paginatedRecords = filteredRecords.slice(currentPageIndex * PAGE_SIZE, (currentPageIndex + 1) * PAGE_SIZE);

  return (
    <div className="h-[calc(100vh-80px)] flex flex-col">

      {/* Header */}
      <div className="flex items-center justify-between py-4 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <button
            onClick={() => navigate('/attendance')}
            className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"
            aria-label="Go back"
          >
            <ArrowLeft size={20} />
          </button>
          <div>
            <h1 className="text-xl font-semibold text-secondary-900">Attendance Log</h1>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {!isBranchManager && canViewChangeTracker && (
            <button
              onClick={() => navigate('/attendance/change-tracker')}
              className="btn-secondary"
            >
              <History size={16} />
              Alterations
            </button>
          )}
          {!isBranchManager && canEditPunch && (
            <button
              onClick={openAnalyzeModal}
              className="btn-primary"
            >
              <Clock size={16} />
              Analyze
            </button>
          )}
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto py-6">
        {/* Search */}
        <div className="mb-4 card flex gap-3 flex-wrap items-end p-4">
          <div className="relative max-w-md flex-1 min-w-[200px]">
            <label className="block text-xs font-medium text-secondary-600 mb-1">Search</label>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-secondary-400" />
              <input
                type="text"
                placeholder="Search by user ID, device, direction..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-10 pr-4 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
              />
            </div>
          </div>
          <div className="w-40">
            <label className="block text-xs font-medium text-secondary-600 mb-1">From</label>
            <input
              type="date"
              value={fromDate}
              max={toDateFilter || undefined}
              onChange={(e) => { const v = e.target.value; setFromDate(v); if (v) setToDateFilter((t) => (t && t < v ? '' : t)); }}
              className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
            />
          </div>
          <div className="w-40">
            <label className="block text-xs font-medium text-secondary-600 mb-1">To</label>
            <input
              type="date"
              value={toDateFilter}
              min={fromDate || undefined}
              onChange={(e) => setToDateFilter(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
            />
          </div>
          <div className="w-48">
            <label className="block text-xs font-medium text-secondary-600 mb-1">Branch</label>
            <select
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              disabled={isBranchManager}
              className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
            >
              {isBranchManager ? (
                <option value={managerBranch ?? ''}>{managerBranch || 'No branch assigned'}</option>
              ) : (
                <>
                  <option value="">All Branches</option>
                  {branchesList.map((b) => (
                    <option key={b.id} value={b.name}>{b.name}</option>
                  ))}
                </>
              )}
            </select>
          </div>
        </div>

        {/* Table */}
        {loading ? (
          <div className="flex items-center justify-center py-16">
            <RedSpinner />
          </div>
        ) : filteredRecords.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="w-20 h-20 rounded-full bg-secondary-100 flex items-center justify-center mb-4">
              <Calendar className="w-10 h-10 text-secondary-400" />
            </div>
            <h3 className="text-lg font-medium text-secondary-900 mb-2">No records found</h3>
            <p className="text-sm text-secondary-500">Try adjusting your search or refresh the page.</p>
          </div>
        ) : (
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-secondary-50 border-b border-secondary-200">
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">ID</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Name</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Department</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Branch</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Date</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Shift</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">In</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Out</th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Duration</th>
                    <th className="relative">
                      <button
                        type="button"
                        className={`text-left px-4 py-3 font-semibold whitespace-nowrap cursor-pointer hover:bg-secondary-100 transition-colors ${columnFilter === 'late' ? 'text-red-600' : 'text-secondary-700'}`}
                        onClick={() => handleColumnFilter(columnFilter === 'late' ? null : 'late')}
                      >
                        <span className="flex items-center gap-2">
                          Late In
                          <Filter size={14} className={columnFilter === 'late' ? 'text-red-600' : 'text-secondary-400'} />
                        </span>
                      </button>
                      {showTooltip === 'late' && (
                        <div className="absolute top-full left-1/2 -translate-x-1/2 mt-3 z-50">
                          <div className="relative bg-green-100/90 backdrop-blur-sm text-green-800 px-4 py-2 rounded-lg shadow-xl whitespace-nowrap animate-fade-in border border-green-200">
                            <div className="absolute -top-2 left-1/2 -translate-x-1/2 w-0 h-0 border-l-8 border-r-8 border-b-8 border-transparent border-b-green-100/90"></div>
                            <span className="text-sm font-medium">Click to filter late ins</span>
                          </div>
                        </div>
                      )}
                    </th>
                    <th className="relative">
                      <button
                        type="button"
                        className={`text-left px-4 py-3 font-semibold whitespace-nowrap cursor-pointer hover:bg-secondary-100 transition-colors ${columnFilter === 'early' ? 'text-red-600' : 'text-secondary-700'}`}
                        onClick={() => handleColumnFilter(columnFilter === 'early' ? null : 'early')}
                      >
                        <span className="flex items-center gap-2">
                          Early Out
                          <Filter size={14} className={columnFilter === 'early' ? 'text-red-600' : 'text-secondary-400'} />
                        </span>
                      </button>
                      {showTooltip === 'early' && (
                        <div className="absolute top-full left-1/2 -translate-x-1/2 mt-3 z-50">
                          <div className="relative bg-green-100/90 backdrop-blur-sm text-green-800 px-4 py-2 rounded-lg shadow-xl whitespace-nowrap animate-fade-in border border-green-200">
                            <div className="absolute -top-2 left-1/2 -translate-x-1/2 w-0 h-0 border-l-8 border-r-8 border-b-8 border-transparent border-b-green-100/90"></div>
                            <span className="text-sm font-medium">Click to filter early outs</span>
                          </div>
                        </div>
                      )}
                    </th>
                    <th className="text-left px-4 py-3 font-semibold text-secondary-700 whitespace-nowrap">Overtime</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedRecords.map((record: DailyRecord, idx: number) => (
                    <tr
                      key={record.id}
                      className={`border-b border-secondary-100 hover:bg-secondary-50 transition-colors ${idx % 2 === 0 ? '' : 'bg-secondary-50/50'}`}
                    >
                      <td className="px-4 py-2.5 font-medium text-secondary-900 whitespace-nowrap">{record.userId || ''}</td>
                      <td className="px-4 py-2.5 text-secondary-800 whitespace-nowrap">{record.employeeName || <span className="text-secondary-400 text-xs">Unknown</span>}</td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{record.department}</td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{record.location}</td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{formatLocalDate(record.date)}</td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">
                        {record.shift
                          ? record.shift.name || `${record.shift.startTime} - ${record.shift.endTime}`
                          : ''}
                      </td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">
                        {renderTimeCell(record, 'in')}
                      </td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">
                        {renderTimeCell(record, 'out')}
                      </td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{formatMinutes(record.workingDurationMinutes)}</td>
                      <td className="px-4 py-2.5 whitespace-nowrap">{record.lateMinutes > 0 ? <span className="text-red-600 font-medium">{formatMinutes(record.lateMinutes)}</span> : formatMinutes(record.lateMinutes)}</td>
                      <td className="px-4 py-2.5 whitespace-nowrap">{record.earlyMinutes > 0 ? <span className="text-red-600 font-medium">{formatMinutes(record.earlyMinutes)}</span> : formatMinutes(record.earlyMinutes)}</td>
                      <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{formatMinutes(record.overtimeMinutes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Pagination */}
        {!loading && (
          <div className="mt-4 flex items-center justify-between text-sm text-secondary-500">
            <span>
              <>
                Page {currentPageIndex + 1} of {totalPages}{hasMore ? '+' : ''} &nbsp;·&nbsp; {filteredRecords.length} total match{filteredRecords.length !== 1 ? 'es' : ''}{hasMore ? '+' : ''}
              </>
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={handlePrevPage}
                disabled={currentPageIndex === 0}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-secondary-200 bg-white hover:bg-secondary-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeft size={16} /> Prev
              </button>
              <button
                onClick={handleNextPage}
                disabled={currentPageIndex >= totalPages - 1 && !hasMore || loadingMore}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-secondary-200 bg-white hover:bg-secondary-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {loadingMore ? <RedSpinner size="sm" /> : <ChevronRight size={16} />}
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Export Modal */}
      {isExportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setIsExportModalOpen(false)}
        >
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md mx-4 p-6" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-secondary-900 mb-4">Export Attendance</h2>
            <p className="text-sm text-secondary-500 mb-4">Select the period to export.</p>
            <div className="grid grid-cols-2 gap-4 mb-6">
              <div>
                <label className="block text-xs font-medium text-secondary-600 mb-1">From</label>
                <input
                  type="date"
                  value={exportFromDate}
                  max={exportToDate || undefined}
                  onChange={(e) => { const v = e.target.value; setExportFromDate(v); if (v) setExportToDate((t) => (t && t < v ? '' : t)); }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary-600 mb-1">To</label>
                <input
                  type="date"
                  value={exportToDate}
                  min={exportFromDate || undefined}
                  disabled={!exportFromDate}
                  onChange={(e) => setExportToDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setIsExportModalOpen(false)}
                className="px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleExportConfirm}
                disabled={!exportFromDate || !exportToDate}
                className="px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                Export
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Punch Modal */}
      {addingPunch && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setAddingPunch(null)}
        >
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm mx-4 p-6" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-secondary-900 mb-1">Add {addingPunch.direction === 'in' ? 'In' : 'Out'} Time</h2>
            <p className="text-sm text-secondary-500 mb-4">
              {addingPunch.record.employeeName} &middot; {formatLocalDate(addingPunch.record.date)}
            </p>
            <div className="mb-6">
              <label className="block text-xs font-medium text-secondary-600 mb-1">Time</label>
              <input
                type="time"
                value={addTimeValue}
                onChange={(e) => setAddTimeValue(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setAddingPunch(null)}
                className="px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleAddPunch}
                disabled={!addTimeValue || isSavingEdit}
                className="px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {isSavingEdit ? 'Adding...' : 'Add'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Punch Modal */}
      {editingPunch && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setEditingPunch(null)}
        >
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm mx-4 p-6" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-secondary-900 mb-1">Edit Punch</h2>
            <p className="text-sm text-secondary-500 mb-4">
              {editingPunch.record.employeeName} &middot; {formatLocalDate(editingPunch.record.date)}
            </p>
            <div className="mb-4">
              <label className="block text-xs font-medium text-secondary-600 mb-1">New Time</label>
              <input
                type="time"
                value={editTimeValue}
                onChange={(e) => setEditTimeValue(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
              />
            </div>
            <div className="mb-6">
              <label className="block text-xs font-medium text-secondary-600 mb-1">Direction</label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setEditDirectionValue('in')}
                  className={`flex-1 px-3 py-2 text-sm font-medium rounded-lg border transition-colors ${
                    editDirectionValue === 'in'
                      ? 'bg-green-50 border-green-500 text-green-700'
                      : 'bg-white border-secondary-200 text-secondary-600 hover:bg-secondary-50'
                  }`}
                >
                  IN
                </button>
                <button
                  type="button"
                  onClick={() => setEditDirectionValue('out')}
                  className={`flex-1 px-3 py-2 text-sm font-medium rounded-lg border transition-colors ${
                    editDirectionValue === 'out'
                      ? 'bg-red-50 border-red-500 text-red-700'
                      : 'bg-white border-secondary-200 text-secondary-600 hover:bg-secondary-50'
                  }`}
                >
                  OUT
                </button>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setEditingPunch(null)}
                className="px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveEdit}
                disabled={!editTimeValue || isSavingEdit}
                className="px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {isSavingEdit ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Punch Confirmation */}
      {deletingPunch && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setDeletingPunch(null)}
        >
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm mx-4 p-6" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-secondary-900 mb-1">Delete Punch</h2>
            <p className="text-sm text-secondary-500 mb-4">
              Are you sure you want to delete this punch?
            </p>
            <div className="bg-secondary-50 rounded-lg p-3 mb-6 text-sm">
              <p><span className="font-medium">Employee:</span> {deletingPunch.record.employeeName}</p>
              <p><span className="font-medium">Direction:</span> {deletingPunch.punch.direction.toUpperCase()}</p>
              <p><span className="font-medium">Time:</span> {formatTimeHHMM(deletingPunch.punch.time)}</p>
              <p><span className="font-medium">Date:</span> {formatLocalDate(deletingPunch.record.date)}</p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setDeletingPunch(null)}
                className="px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmDelete}
                disabled={isSavingEdit}
                className="px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {isSavingEdit ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Analyze Modal */}
      {isAnalyzeModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setIsAnalyzeModalOpen(false)}
        >
          <div className="bg-white rounded-xl shadow-xl w-full max-w-5xl mx-4 p-6 max-h-[80vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="text-lg font-semibold text-secondary-900">Shift Time Analysis</h2>
                <p className="text-sm text-secondary-500">Ins/Outs more than 2 hours before or after assigned shift time</p>
              </div>
              <button
                onClick={() => setIsAnalyzeModalOpen(false)}
                className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"
                aria-label="Close"
              >
                <X size={20} />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-6 gap-4 mb-4 items-end">
              <div>
                <label className="block text-xs font-medium text-secondary-600 mb-1">From</label>
                <input
                  type="date"
                  value={analyzeFromDate}
                  max={analyzeToDate || undefined}
                  onChange={(e) => {
                    const value = e.target.value;
                    const newTo = analyzeToDate && analyzeToDate < value ? '' : analyzeToDate;
                    setAnalyzeFromDate(value);
                    setAnalyzeToDate(newTo);
                    runAnalysis(value, newTo);
                  }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary-600 mb-1">To</label>
                <input
                  type="date"
                  value={analyzeToDate}
                  min={analyzeFromDate || undefined}
                  onChange={(e) => {
                    const value = e.target.value;
                    setAnalyzeToDate(value);
                    runAnalysis(analyzeFromDate, value);
                  }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary-600 mb-1">Branch</label>
                <select
                  value={analyzeLocationFilter}
                  onChange={(e) => setAnalyzeLocationFilter(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                >
                  <option value="">All Branches</option>
                  {branchesList.map((b) => (
                    <option key={b.id} value={b.name}>{b.name}</option>
                  ))}
                </select>
              </div>
              <div className="xl:col-span-2">
                <label className="block text-xs font-medium text-secondary-600 mb-1">Search</label>
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-secondary-400" />
                  <input
                    type="text"
                    value={analyzeSearchQuery}
                    onChange={(e) => setAnalyzeSearchQuery(e.target.value)}
                    placeholder="Employee ID, name, date or type"
                    className="w-full pl-10 pr-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                  />
                </div>
              </div>
              {canEditPunch && (
                <button
                  onClick={handleFixAnomalies}
                  disabled={isFixing || filteredAnalyzeResults.length === 0}
                  className="px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {isFixing ? 'Fixing...' : 'Fix'}
                </button>
              )}
            </div>
            {filteredAnalyzeResults.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="w-16 h-16 rounded-full bg-green-100 flex items-center justify-center mb-3">
                  <Clock className="w-8 h-8 text-green-600" />
                </div>
                <h3 className="text-lg font-medium text-secondary-900 mb-1">{analyzeResults.length === 0 ? 'No anomalies found' : 'No matching anomalies found'}</h3>
                <p className="text-sm text-secondary-500">{analyzeResults.length === 0 ? 'All ins and outs are within 2 hours of shift times for the selected period.' : 'Try adjusting the location or search filter.'}</p>
              </div>
            ) : (
              <div className="overflow-auto">
                <table className="w-full text-sm">
                  <thead className="bg-secondary-50 sticky top-0">
                    <tr className="border-b border-secondary-200">
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">ID</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Name</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Branch</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Date</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Type</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Shift Time</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Actual Time</th>
                      <th className="text-left px-4 py-3 font-semibold text-secondary-700">Deviation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAnalyzeResults.map((result, idx) => (
                      <tr key={`${result.userId}-${formatLocalDate(result.date)}-${result.type}-${idx}`} className="border-b border-secondary-100 hover:bg-secondary-50 transition-colors">
                        <td className="px-4 py-2.5 font-medium text-secondary-900 whitespace-nowrap">{result.userId}</td>
                        <td className="px-4 py-2.5 text-secondary-800 whitespace-nowrap">{result.employeeName || <span className="text-secondary-400 text-xs">Unknown</span>}</td>
                        <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{result.location}</td>
                        <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{result.date ? formatLocalDate(result.date) : ''}</td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${result.type === 'in' ? 'bg-blue-100 text-blue-700' : 'bg-orange-100 text-orange-700'}`}>
                            {result.type === 'in' ? 'In' : 'Out'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{result.shiftTime}</td>
                        <td className="px-4 py-2.5 text-secondary-700 whitespace-nowrap">{formatTimeHHMM(result.actualTime)}</td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className={`text-xs font-medium ${result.deviationMinutes < 0 ? 'text-red-600' : 'text-amber-600'}`}>
                            {result.deviationLabel}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
