import { useState, useEffect, useRef } from 'react';
import { ArrowLeft, RefreshCw, Clock, X, Users, Plus, Pencil, Search, Trash2, ChevronLeft, ChevronRight, Eye, Check } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { format, parseISO } from 'date-fns';
import { collection, getDocs, query, orderBy, where, addDoc, updateDoc, doc, serverTimestamp, deleteDoc } from 'firebase/firestore';
import { db } from '@/firebase/firebase';
import { useAuthContext } from '@/contexts/AuthContext';
import { usePermissions, useRole } from '@/permissions';
import { RedSpinner, useToast } from '@/components/common';
import { usePopupDismiss } from '@/hooks/usePopupDismiss';
import { LeaveLimitFailureMessage } from '@/components/attendance/LeaveLimitFailureMessage';
import { LeaveTypeLegend, leaveDotClass } from '@/components/attendance/LeaveOptionMenu';
import { shiftAssignmentsService } from '@/services/firestore/shiftAssignmentsService';
import { managerEmployeeIdsInRange, toManagerBranchScope } from '@/utils/branchHistory';
import {
  formatLeaveCount,
  formatLeaveLimitFailures,
  getLeaveAvailabilitySummaries,
  validateLeaveAssignments,
  type LeaveAvailabilitySummary as Availability,
  type LeaveLimitRecord,
  type ProposedLeaveAssignment,
  type StoredLeaveRecord,
} from '@/utils/leaveLimits';

interface Employee {
  id: string;
  employeeCode?: string;
  employeeCodeInDevice?: string;
  employeeName?: string;
}

interface ShiftEmployee {
  assignmentId?: string;
  employeeId?: string;
  employeeName: string;
  employeeCode: string;
  fromDate?: string;
  toDate?: string;
}

interface ShiftSlot {
  key: string;
  fromDate: string;
  toDate: string;
  startTime: string;
  endTime: string;
  count: number;
  employees: ShiftEmployee[];
}

const formatTime12 = (time24: any): string => {
  console.log('formatTime12 called with:', time24, 'type:', typeof time24);
  
  if (!time24) return '—';
  
  // Handle Firebase Timestamp objects
  if (time24 && typeof time24 === 'object' && 'toDate' in time24) {
    console.log('Detected Firebase Timestamp object');
    const date = time24.toDate();
    const h = date.getHours();
    const m = date.getMinutes();
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
  }
  
  // Handle if time is a number (convert to string first)
  const timeStr = String(time24);
  
  // Check if it's a timestamp (number)
  if (!isNaN(Number(time24)) && timeStr.length > 5) {
    console.log('Detected timestamp number');
    const date = new Date(Number(time24));
    if (!isNaN(date.getTime())) {
      const h = date.getHours();
      const m = date.getMinutes();
      const ampm = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
    }
  }
  
  const [hStr, mStr] = timeStr.split(':');
  const h = parseInt(hStr, 10);
  const m = mStr ?? '00';
  
  console.log('Parsed time values:', { hStr, mStr, h, m });
  
  // Check if hour is valid (not NaN and within 0-23 range)
  if (isNaN(h) || h < 0 || h > 23) {
    console.warn('Invalid time format:', time24, 'parsed as:', { hStr, mStr, h });
    return '—';
  }
  
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${ampm}`;
};


const timeToMinutes = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const formatDate = (dateStr: string) => {
  if (!dateStr) return '';
  try { return format(parseISO(dateStr), 'dd-MMMM-yyyy'); } catch { return dateStr; }
};
const to24Hour = (hour: string, minute: string, ampm: string) => {
  let h = parseInt(hour, 10);
  
  // Validate hour is a valid number
  if (isNaN(h) || hour === '') {
    console.error('Invalid hour value:', hour);
    throw new Error('Invalid hour value');
  }
  
  if (ampm === 'PM' && h !== 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return `${h.toString().padStart(2, '0')}:${minute}`;
};
const rangesOverlap = (s1: number, e1: number, s2: number, e2: number) => s1 < e2 && s2 < e1;
const findOverlappingShifts = (newShift: any, existingShifts: any[], employeeCode?: string) => {
  const newFrom = new Date(newShift.fromDate);
  const newTo = new Date(newShift.toDate);
  const newStart = timeToMinutes(newShift.startTime);
  const newEnd = timeToMinutes(newShift.endTime);
  const targetCode = employeeCode?.trim().toLowerCase();

  return existingShifts.filter((shift) => {
    const existingStart = timeToMinutes(shift.startTime);
    const existingEnd = timeToMinutes(shift.endTime);
    if (!rangesOverlap(newStart, newEnd, existingStart, existingEnd)) return false;
    const employees: any[] = shift.employees ?? [];
    return employees.some((em) => {
      if (targetCode && (em.employeeCode ?? '').trim().toLowerCase() !== targetCode) return false;
      if (!em.fromDate || !em.toDate) return true;
      const existingFrom = new Date(em.fromDate);
      const existingTo = new Date(em.toDate);
      return newFrom <= existingTo && existingFrom <= newTo;
    });
  });
};

type WizardHalfDayPeriod = 'first_half' | 'second_half';
interface WizardLeaveSelection { reason: string; duration: 'full_day' | 'half_day'; halfDayPeriod?: WizardHalfDayPeriod; }
const WIZARD_LEAVE_REASONS = ['Week Off', 'Casual Leave', 'Earned Leave', 'Holiday Off', 'Overtime Off'];

const WizardLeaveOptionMenu: React.FC<{ onSelect: (selection: WizardLeaveSelection) => void; availabilityByType?: Record<string, Availability | undefined>; current?: WizardLeaveSelection | null }> = ({ onSelect, availabilityByType, current }) => {
  const [halfDayPeriod, setHalfDayPeriod] = useState<WizardHalfDayPeriod | null>(
    current?.duration === 'half_day' ? current?.halfDayPeriod ?? null : null
  );
  const optionClass = (isCurrent: boolean) => `w-full flex items-center justify-between px-2 py-1.5 text-sm rounded hover:bg-secondary-50 ${isCurrent ? 'bg-purple-50 text-purple-700 font-semibold' : 'text-secondary-700'}`;
  const availabilityText = (availability: Availability | undefined) => availability && (
    <span className="block text-[10px] text-secondary-500">{availability.status === 'configured' ? `Assigned ${formatLeaveCount(availability.assigned)} · Used ${formatLeaveCount(availability.used)} · Remaining ${formatLeaveCount(availability.remainingBeforeSelection)}` : 'No limit assigned'}</span>
  );
  return (
    <>
      {!halfDayPeriod ? (
        <>
          {WIZARD_LEAVE_REASONS.map((reason) => {
            const isCurrent = current?.duration !== 'half_day' && current?.reason === reason;
            return <button key={reason} type="button" onClick={() => onSelect({ reason, duration: 'full_day' })} className={optionClass(isCurrent)}><span className="text-left">{reason}{availabilityText(availabilityByType?.[reason])}</span>{isCurrent && <Check size={14} className="text-purple-600 shrink-0" />}</button>;
          })}
          <button type="button" onClick={() => setHalfDayPeriod('first_half')} className={optionClass(current?.duration === 'half_day' && current?.halfDayPeriod === 'first_half')}><span>Half Day (First)</span><ChevronRight size={14} /></button>
          <button type="button" onClick={() => setHalfDayPeriod('second_half')} className={optionClass(current?.duration === 'half_day' && current?.halfDayPeriod === 'second_half')}><span>Half Day (Second)</span><ChevronRight size={14} /></button>
        </>
      ) : (
        <button type="button" className="w-full flex items-center justify-between px-2 py-1.5 text-sm rounded bg-secondary-50 text-secondary-700">
          <span>{halfDayPeriod === 'first_half' ? 'Half Day (First)' : 'Half Day (Second)'}</span><ChevronRight size={14} />
        </button>
      )}
      {halfDayPeriod && (
        <div className="absolute left-full bottom-0 ml-1 z-20 w-48 bg-white border border-secondary-200 rounded-lg shadow-lg p-2">
          <p className="px-2 py-1 text-xs font-semibold text-secondary-500">Select leave type</p>
          {WIZARD_LEAVE_REASONS.map((reason) => {
            const isCurrent = current?.duration === 'half_day' && current?.halfDayPeriod === halfDayPeriod && current?.reason === reason;
            return <button key={reason} type="button" onClick={() => onSelect({ reason, duration: 'half_day', halfDayPeriod })} className={optionClass(isCurrent)}><span className="text-left">{reason}{availabilityText(availabilityByType?.[reason])}</span>{isCurrent && <Check size={14} className="text-purple-600 shrink-0" />}</button>;
          })}
        </div>
      )}
    </>
  );
};

export const ShiftsPage: React.FC = () => {
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { currentUser, userData } = useAuthContext();
  const { isBranchManager } = useRole();
  const { hasPermission } = usePermissions();
  const canEditShifts = hasPermission('shifts', 'shifts', 'edit');
  const canDeleteShifts = hasPermission('shifts', 'shifts', 'delete');
  const canAddShifts = hasPermission('shifts', 'shifts', 'add');
  const canAddShiftAssignment = hasPermission('employees', 'shiftAssignment', 'add');
  const canEditShiftAssignment = hasPermission('employees', 'shiftAssignment', 'edit');
  const canDeleteShiftAssignment = hasPermission('employees', 'shiftAssignment', 'delete');
  const canAddLeave = hasPermission('leaves', 'leaves', 'add');
  const [slots, setSlots] = useState<ShiftSlot[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedSlot, setSelectedSlot] = useState<ShiftSlot | null>(null);
  const [branchOptions, setBranchOptions] = useState<{ id: string; name: string; shiftIds: string[] }[]>([]);
  const [selectedBranchFilter, setSelectedBranchFilter] = useState('');
  const [managerBranchName, setManagerBranchName] = useState<string | null>(null);
  const [managerBranchId, setManagerBranchId] = useState<string | null>(null);

  // Assign shift modal state
  const [assignOpen, setAssignOpen] = useState(false);
  const [allEmployees, setAllEmployees] = useState<Employee[]>([]);
  const [assignSelectedIds, setAssignSelectedIds] = useState<Set<string>>(new Set());
  const [assignForm, setAssignForm] = useState({ fromDate: '', toDate: '', startHour: '', startMinute: '', startAmPm: 'AM', endHour: '', endMinute: '', endAmPm: 'AM' });
  const [isAssigning, setIsAssigning] = useState(false);
  const [assignOverlaps, setAssignOverlaps] = useState<{ name: string; employeeCode: string; overlaps: any[] }[]>([]);
  const [showOverlapDialog, setShowOverlapDialog] = useState(false);
  const [duplicateAssignments, setDuplicateAssignments] = useState<{ name: string; existing: ShiftEmployee[] }[]>([]);
  const [showDuplicateDialog, setShowDuplicateDialog] = useState(false);
  const [showSlotExistsDialog, setShowSlotExistsDialog] = useState(false);
  const [editingSlot, setEditingSlot] = useState<ShiftSlot | null>(null);
  const [addingToSlot, setAddingToSlot] = useState<ShiftSlot | null>(null);
  const [addEmpSearch, setAddEmpSearch] = useState('');
  const [deleteSlot, setDeleteSlot] = useState<ShiftSlot | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [editEmployeesOpen, setEditEmployeesOpen] = useState(false);
  const [removeEditEmpConfirm, setRemoveEditEmpConfirm] = useState<{ emp: ShiftEmployee; index: number } | null>(null);
  const [removeEmpConfirm, setRemoveEmpConfirm] = useState<{ emp: ShiftEmployee; index: number } | null>(null);
  const [isRemovingEmp, setIsRemovingEmp] = useState(false);

  // Leave wizard state
  interface EmpLeaveEntry { employeeCode: string; employeeName: string; employeeId: string; fromDate: string; toDate: string; }
  interface DateLeave { date: string; type: string; duration: 'full_day' | 'half_day'; halfDayPeriod?: WizardHalfDayPeriod; }
  const [askLeavesDialog, setAskLeavesDialog] = useState(false);
  const [leaveWizardOpen, setLeaveWizardOpen] = useState(false);
  const [wizardEmployees, setWizardEmployees] = useState<EmpLeaveEntry[]>([]);
  const [wizardEmpIndex, setWizardEmpIndex] = useState(0);
  const [wizardEmpLeaves, setWizardEmpLeaves] = useState<Record<string, DateLeave[]>>({});
  const [wizardCalYear, setWizardCalYear] = useState(new Date().getFullYear());
  const [wizardCalMonth, setWizardCalMonth] = useState(new Date().getMonth());
  const [wizardShowConfirm, setWizardShowConfirm] = useState(false);
  const [wizardTooltipDate, setWizardTooltipDate] = useState<string | null>(null);
  const [wizardTooltipPos, setWizardTooltipPos] = useState<{ x: number; y: number } | null>(null);
  const [wizardMultiSelectedDates, setWizardMultiSelectedDates] = useState<string[]>([]);
  const [isCtrlPressed, setIsCtrlPressed] = useState(false);
  const [isSavingLeaves, setIsSavingLeaves] = useState(false);
  const [justAssignedEmps, setJustAssignedEmps] = useState<{ employeeCode: string; employeeName: string; employeeId: string; fromDate: string; toDate: string; }[]>([]);
  const [changeShiftDate, setChangeShiftDate] = useState<string | null>(null);
  const [changeShiftModalOpen, setChangeShiftModalOpen] = useState(false);
  const [isSavingShiftOverride, setIsSavingShiftOverride] = useState(false);
  const [shiftChangedDates, setShiftChangedDates] = useState<Record<string, { date: string; startTime: string; endTime: string }[]>>({});
  const [allLeaveRecords, setAllLeaveRecords] = useState<StoredLeaveRecord[]>([]);
  const [leaveLimits, setLeaveLimits] = useState<LeaveLimitRecord[]>([]);
  const [wizardLeaveLimitErrors, setWizardLeaveLimitErrors] = useState<string[]>([]);

  const wizardScrollTopRef = useRef(0);
  usePopupDismiss(wizardTooltipDate !== null, () => { setWizardTooltipDate(null); setWizardTooltipPos(null); });

  const fetchLeaveValidationData = async () => {
    const [leavesSnap, limitsSnap] = await Promise.all([
      getDocs(collection(db, 'leaves')),
      getDocs(collection(db, 'leaveLimits')),
    ]);
    const latestLeaves: StoredLeaveRecord[] = [];
    const latestLimits: LeaveLimitRecord[] = [];
    leavesSnap.forEach((d) => latestLeaves.push({ id: d.id, ...d.data() }));
    limitsSnap.forEach((d) => latestLimits.push({ id: d.id, ...d.data() }));
    setAllLeaveRecords(latestLeaves);
    setLeaveLimits(latestLimits);
    return { latestLeaves, latestLimits };
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Control' || event.key === 'Meta') setIsCtrlPressed(true);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Control' || event.key === 'Meta') setIsCtrlPressed(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, []);

  const fetchEmployees = async () => {
    try {
      let allowedEmployeeIds: string[] | null = null;
      
      console.log('Fetching employees for user:', userData?.designation, currentUser?.uid);
      
      // If user is Branch Manager, fetch the branch(es) they manage
      if (isBranchManager && currentUser) {
        try {
          const branchQuery = query(collection(db, 'branches'), where('managerId', '==', currentUser.uid));
          const branchSnapshot = await getDocs(branchQuery);
          console.log('Branch query results:', branchSnapshot.size, 'branches found');
          
          if (!branchSnapshot.empty) {
            const branchDoc = branchSnapshot.docs[0];
            const branchData = branchDoc.data();
            setManagerBranchId(branchDoc.id);
            console.log('Branch data:', branchData);
            // Former members stay listed for their pre-transfer dates; the
            // shift-assignment callables enforce the date scope.
            allowedEmployeeIds = managerEmployeeIdsInRange(toManagerBranchScope(branchDoc.id, branchData), '0000-01-01', '9999-12-31');
            console.log('Allowed employee IDs:', allowedEmployeeIds);
          } else {
            console.log('No branches found for this manager - showing no employees');
            setManagerBranchId('');
            allowedEmployeeIds = []; // Explicitly empty to show no employees
          }
        } catch (err) {
          console.error('Error fetching branch employees:', err);
          allowedEmployeeIds = []; // Safety: show no employees on error
        }
      }

      const snap = await getDocs(query(collection(db, 'employees'), orderBy('employeeName')));
      const data: Employee[] = [];
      snap.forEach((d) => data.push({ id: d.id, ...d.data() as Omit<Employee, 'id'> }));
      let filtered = data.filter((e) => !e.employeeCodeInDevice?.startsWith('Del'));
      
      console.log('Total employees before filtering:', filtered.length);
      
      // Filter by branch if allowedEmployeeIds is set
      if (allowedEmployeeIds !== null) {
        filtered = filtered.filter((e) => allowedEmployeeIds.includes(e.id));
        console.log('Employees after branch filtering:', filtered.length);
      }
      
      setAllEmployees(filtered);
    } catch (e) { 
      console.error('Error in fetchEmployees:', e);
      // On error, set empty array to prevent showing all employees
      setAllEmployees([]);
    }
  };

  const closeAssignModal = () => {
    setAssignOpen(false);
    setAssignSelectedIds(new Set());
    setAssignForm({ fromDate: '', toDate: '', startHour: '', startMinute: '', startAmPm: 'AM', endHour: '', endMinute: '', endAmPm: 'AM' });
    setAssignOverlaps([]);
    setShowOverlapDialog(false);
    setDuplicateAssignments([]);
    setShowDuplicateDialog(false);
    setEditingSlot(null);
    setAddingToSlot(null);
    setAddEmpSearch('');
  };

  const handleAssignSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsAssigning(true);
    try {
      // Validate time fields before conversion (only for EDIT MODE and ADD SHIFT MODE)
      // For ADD EMPLOYEES MODE, time comes from the existing slot
      if (!addingToSlot) {
        if (!assignForm.startHour || !assignForm.startMinute || !assignForm.endHour || !assignForm.endMinute) {
          const missingFields = [];
          if (!assignForm.startHour) missingFields.push('Start Hour');
          if (!assignForm.startMinute) missingFields.push('Start Minute');
          if (!assignForm.endHour) missingFields.push('End Hour');
          if (!assignForm.endMinute) missingFields.push('End Minute');
          showToast('warning', `Please fill in all time fields. Missing: ${missingFields.join(', ')}`);
          setIsAssigning(false);
          return;
        }
      }

      let startTime, endTime;
      try {
        if (addingToSlot) {
          // Use existing slot's time for ADD EMPLOYEES MODE
          startTime = addingToSlot.startTime;
          endTime = addingToSlot.endTime;
        } else {
          // Convert form time for EDIT MODE and ADD SHIFT MODE
          startTime = to24Hour(assignForm.startHour, assignForm.startMinute, assignForm.startAmPm);
          endTime = to24Hour(assignForm.endHour, assignForm.endMinute, assignForm.endAmPm);
        }
      } catch (error) {
        console.error('Invalid time format:', error);
        showToast('warning', 'Invalid time format detected. Please ensure hours are between 1-12 and minutes are between 0-59.');
        setIsAssigning(false);
        return;
      }
      
      const selectedEmps = Array.from(assignSelectedIds).map((id) => allEmployees.find((e) => e.id === id)).filter(Boolean) as Employee[];

      // EDIT MODE: update existing slot's startTime/endTime
      if (editingSlot) {
        const allShiftSnap = await getDocs(query(collection(db, 'shifts')));
        const allShiftDocs: any[] = [];
        allShiftSnap.forEach((d) => { if (d.id !== editingSlot.key) allShiftDocs.push({ id: d.id, ...d.data() }); });

        const overlapResults: { name: string; employeeCode: string; overlaps: any[] }[] = [];
        for (const emp of editingSlot.employees) {
          if (!emp.employeeCode) continue;
          const docsWithEmp = allShiftDocs.filter((s) => (s.employees ?? []).some((em: any) => em.employeeCode === emp.employeeCode));
          const overlaps = findOverlappingShifts({ fromDate: emp.fromDate, toDate: emp.toDate, startTime, endTime }, docsWithEmp, emp.employeeCode);
          if (overlaps.length > 0) overlapResults.push({ name: emp.employeeName ?? emp.employeeCode ?? '', employeeCode: emp.employeeCode ?? '', overlaps });
        }
        if (overlapResults.length > 0) { setAssignOverlaps(overlapResults); setShowOverlapDialog(true); setIsAssigning(false); return; }

        // Final validation before saving to database
        if (!startTime || !endTime || startTime.includes('NaN') || endTime.includes('NaN')) {
          throw new Error('Invalid time data detected. Please refresh the page and try again.');
        }
        
        await updateDoc(doc(db, 'shifts', editingSlot.key), {
          startTime,
          endTime,
        });
        showToast('success', 'Shifts assigned successfully!');
        fetchShifts();
        closeAssignModal();
        return;
      }

      // ADD EMPLOYEES MODE: add selected employees to existing slot
      if (addingToSlot) {
        const empEntries = selectedEmps.map((e) => ({ employeeId: e.id, employeeCode: e.employeeCode ?? '', employeeName: e.employeeName ?? '', fromDate: assignForm.fromDate, toDate: assignForm.toDate }));

        // Duplicate check within the same slot: prevent overlapping date ranges for the same employee
        const newFrom = new Date(assignForm.fromDate);
        const newTo = new Date(assignForm.toDate);
        const duplicateResults: { name: string; existing: ShiftEmployee[] }[] = [];
        for (const emp of selectedEmps) {
          if (!emp.employeeCode) continue;
          const existingEntries = addingToSlot.employees.filter((e) => e.employeeCode === emp.employeeCode);
          const overlapping = existingEntries.filter((e) => {
            if (!e.fromDate || !e.toDate) return true;
            const existingFrom = new Date(e.fromDate);
            const existingTo = new Date(e.toDate);
            return newFrom <= existingTo && existingFrom <= newTo;
          });
          if (overlapping.length > 0) duplicateResults.push({ name: emp.employeeName ?? emp.employeeCode ?? '', existing: overlapping });
        }
        if (duplicateResults.length > 0) {
          setDuplicateAssignments(duplicateResults);
          setShowDuplicateDialog(true);
          setIsAssigning(false);
          return;
        }

        // Overlap check: exclude the current slot being added to
        const allShiftSnap = await getDocs(query(collection(db, 'shifts')));
        const allShiftDocs: any[] = [];
        allShiftSnap.forEach((d) => { if (d.id !== addingToSlot.key) allShiftDocs.push({ id: d.id, ...d.data() }); });

        const overlapResults: { name: string; employeeCode: string; overlaps: any[] }[] = [];
        for (const emp of selectedEmps) {
          if (!emp.employeeCode) continue;
          const docsWithEmp = allShiftDocs.filter((s) => (s.employees ?? []).some((em: any) => em.employeeCode === emp.employeeCode));
          const overlaps = findOverlappingShifts({ fromDate: assignForm.fromDate, toDate: assignForm.toDate, startTime: addingToSlot.startTime, endTime: addingToSlot.endTime }, docsWithEmp, emp.employeeCode);
          if (overlaps.length > 0) overlapResults.push({ name: emp.employeeName ?? emp.employeeCode ?? '', employeeCode: emp.employeeCode ?? '', overlaps });
        }
        if (overlapResults.length > 0) { setAssignOverlaps(overlapResults); setShowOverlapDialog(true); setIsAssigning(false); return; }

        for (const entry of empEntries) {
          await shiftAssignmentsService.addExistingAssignment({
            employeeId: entry.employeeId,
            shiftId: addingToSlot.key,
            fromDate: entry.fromDate,
            toDate: entry.toDate,
          });
        }
        const empsForWizard = selectedEmps.map(e => ({ employeeCode: e.employeeCode ?? '', employeeName: e.employeeName ?? '', employeeId: e.employeeCodeInDevice ?? e.employeeCode ?? '', fromDate: assignForm.fromDate, toDate: assignForm.toDate }));
        setJustAssignedEmps(empsForWizard);
        fetchShifts();
        closeAssignModal();
        if (empsForWizard.length > 0) setAskLeavesDialog(true);
        return;
      }

      // Overlap check: for each selected employee, check if they exist in any overlapping shift doc
      if (selectedEmps.length > 0 && assignForm.fromDate && assignForm.toDate) {
        const allShiftSnap = await getDocs(query(collection(db, 'shifts')));
        const allShiftDocs: any[] = [];
        allShiftSnap.forEach((d) => allShiftDocs.push({ id: d.id, ...d.data() }));
        const overlapResults: { name: string; employeeCode: string; overlaps: any[] }[] = [];
        for (const emp of selectedEmps) {
          if (!emp.employeeCode) continue;
          const docsWithEmp = allShiftDocs.filter((s) => (s.employees ?? []).some((em: any) => em.employeeCode === emp.employeeCode));
          const overlaps = findOverlappingShifts({ fromDate: assignForm.fromDate, toDate: assignForm.toDate, startTime, endTime }, docsWithEmp, emp.employeeCode);
          if (overlaps.length > 0) overlapResults.push({ name: emp.employeeName ?? emp.employeeCode ?? '', employeeCode: emp.employeeCode ?? '', overlaps });
        }
        if (overlapResults.length > 0) { setAssignOverlaps(overlapResults); setShowOverlapDialog(true); setIsAssigning(false); return; }
      }

      if (!startTime || !endTime || startTime.includes('NaN') || endTime.includes('NaN')) {
        throw new Error('Invalid time data detected. Please refresh the page and try again.');
      }
      if (selectedEmps.length === 0) {
        setShowSlotExistsDialog(true);
        setIsAssigning(false);
        return;
      }
      for (const employee of selectedEmps) {
        await shiftAssignmentsService.addAssignment({
          employeeCode: employee.employeeCode ?? '',
          employeeName: employee.employeeName ?? '',
          fromDate: assignForm.fromDate,
          toDate: assignForm.toDate,
          startTime,
          endTime,
        });
      }
      const empsForWizard = selectedEmps.map(e => ({ employeeCode: e.employeeCode ?? '', employeeName: e.employeeName ?? '', employeeId: e.employeeCodeInDevice ?? e.employeeCode ?? '', fromDate: assignForm.fromDate, toDate: assignForm.toDate }));
      setJustAssignedEmps(empsForWizard);
      fetchShifts();
      closeAssignModal();
      if (empsForWizard.length > 0) setAskLeavesDialog(true);
    } catch (err) { 
      console.error(err);
      showToast('error', err instanceof Error ? err.message : 'An error occurred while saving the shift.');
    }
    finally { setIsAssigning(false); }
  };

  const handleDeleteShift = async () => {
    if (!deleteSlot) return;
    
    setIsDeleting(true);
    try {
      await deleteDoc(doc(db, 'shifts', deleteSlot.key));
      await fetchShifts();
      setDeleteSlot(null);
      showToast('success', 'Shift deleted');
    } catch (err) {
      console.error('Error deleting shift:', err);
      showToast('error', 'Failed to delete shift. Please try again.');
    } finally {
      setIsDeleting(false);
    }
  };

  const fetchShifts = async () => {
    if (!currentUser) return;
    setLoading(true);
    try {
      let allowedShiftIds: string[] | null = null;
      
      // If user is Branch Manager, fetch the branch(es) they manage
      if (isBranchManager && currentUser) {
        try {
          const branchQuery = query(collection(db, 'branches'), where('managerId', '==', currentUser.uid));
          const branchSnapshot = await getDocs(branchQuery);
          if (!branchSnapshot.empty) {
            const branchData = branchSnapshot.docs[0].data();
            allowedShiftIds = branchData.shiftIds || [];
            setManagerBranchName(branchData.name || '');
          } else {
            allowedShiftIds = [];
            setManagerBranchName('');
          }
        } catch (err) {
          console.error('Error fetching branch shifts:', err);
        }
      } else {
        // Admin/HR: load all branches for the branch filter dropdown
        try {
          const branchesSnapshot = await getDocs(collection(db, 'branches'));
          setBranchOptions(
            branchesSnapshot.docs.map((b) => ({ id: b.id, name: b.data().name || '', shiftIds: b.data().shiftIds || [] }))
          );
        } catch (err) {
          console.error('Error fetching branches list:', err);
        }
      }

      const q = query(collection(db, 'shifts'));
      const snapshot = await getDocs(q);
      const results: ShiftSlot[] = [];
      snapshot.forEach((d) => {
        // Filter by branch if allowedShiftIds is set
        if (allowedShiftIds && !allowedShiftIds.includes(d.id)) {
          return;
        }
        
        const data = d.data();
        const emps: ShiftEmployee[] = (data.employees ?? []).map((e: any, legacyIndex: number) => ({
          assignmentId: e.assignmentId || `${d.id}:legacy:${legacyIndex}`,
          employeeId: e.employeeId,
          employeeName: e.employeeName ?? '', 
          employeeCode: e.employeeCode ?? '',
          fromDate: e.fromDate,
          toDate: e.toDate
        }));
        results.push({
          key: d.id,
          fromDate: data.fromDate ?? '',
          toDate: data.toDate ?? '',
          startTime: data.startTime ?? '',
          endTime: data.endTime ?? '',
          count: new Set(emps.map((e) => e.employeeCode).filter(Boolean)).size,
          employees: emps,
        });
      });
      results.sort((a, b) => a.startTime.localeCompare(b.startTime));
      setSlots(results);
    } catch (err) {
      console.error('Error fetching shifts:', err);
    } finally {
      setLoading(false);
    }
  };

  const getWizardLeaveProposals = (leavesByEmployee = wizardEmpLeaves): ProposedLeaveAssignment[] =>
    wizardEmployees.flatMap((employee) => (leavesByEmployee[employee.employeeCode] ?? []).map((leave) => ({
      employeeCode: employee.employeeCode,
      employeeName: employee.employeeName,
      date: leave.date,
      leaveType: leave.type,
      duration: leave.duration,
    })));

  const getWizardPickerAvailability = (employee: EmpLeaveEntry, date: string) => {
    const summaries = getLeaveAvailabilitySummaries(
      WIZARD_LEAVE_REASONS.map((leaveType) => ({ employeeCode: employee.employeeCode, employeeName: employee.employeeName, date, leaveType, duration: 'full_day' })),
      allLeaveRecords,
      leaveLimits,
    );
    return Object.fromEntries(summaries.map((summary) => [summary.leaveType, summary]));
  };


  const validateWizardEmployeeSelection = (
    employee: EmpLeaveEntry,
    entries: DateLeave[],
  ): boolean => {
    const failures = validateLeaveAssignments(
      entries.map((leave) => ({
        employeeCode: employee.employeeCode,
        employeeName: employee.employeeName,
        date: leave.date,
        leaveType: leave.type,
        duration: leave.duration,
      })),
      allLeaveRecords,
      leaveLimits,
    );
    setWizardLeaveLimitErrors(formatLeaveLimitFailures(failures));
    return failures.length === 0;
  };

  const selectWizardLeaveDate = (employee: EmpLeaveEntry, date: string, selection: WizardLeaveSelection) => {
    const current = wizardEmpLeaves[employee.employeeCode] ?? [];
    const nextEntries = [
      ...current.filter((leave) => leave.date !== date),
      { date, type: selection.reason, duration: selection.duration, halfDayPeriod: selection.halfDayPeriod },
    ];
    if (!validateWizardEmployeeSelection(employee, nextEntries)) return;
    setWizardEmpLeaves((prev) => ({ ...prev, [employee.employeeCode]: nextEntries }));
  };

  const selectWizardLeaveDates = (employee: EmpLeaveEntry, dates: string[], selection: WizardLeaveSelection) => {
    const current = wizardEmpLeaves[employee.employeeCode] ?? [];
    const nextEntries = [
      ...current.filter((leave) => !dates.includes(leave.date)),
      ...dates.map((date) => ({ date, type: selection.reason, duration: selection.duration, halfDayPeriod: selection.halfDayPeriod })),
    ];
    if (!validateWizardEmployeeSelection(employee, nextEntries)) return;
    setWizardEmpLeaves((prev) => ({ ...prev, [employee.employeeCode]: nextEntries }));
    setWizardMultiSelectedDates([]);
  };

  const removeWizardLeaveDate = (employee: EmpLeaveEntry, date: string) => {
    const nextEntries = (wizardEmpLeaves[employee.employeeCode] ?? []).filter((leave) => leave.date !== date);
    setWizardEmpLeaves((prev) => ({ ...prev, [employee.employeeCode]: nextEntries }));
    validateWizardEmployeeSelection(employee, nextEntries);
  };

  const filteredSlots = selectedBranchFilter
    ? slots.filter((s) => branchOptions.find((b) => b.name === selectedBranchFilter)?.shiftIds.includes(s.key))
    : slots;

  useEffect(() => {
    if (!currentUser) return;
    // Only fetch if we have user data to determine filtering
    if (userData) {
      fetchShifts();
      fetchEmployees();
      fetchLeaveValidationData().catch((error) => console.error('Error fetching leave limits:', error));
    }
  }, [currentUser, userData]);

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
            <h1 className="text-xl font-semibold text-secondary-900">Shifts</h1>
            <p className="text-sm text-secondary-500">Unique shift time slots</p>
          </div>
        </div>
        <button
          onClick={fetchShifts}
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
        >
          <RefreshCw size={16} />
          Refresh
        </button>
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto bg-transparent py-6">
        <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
          <div className="w-56">
            <label className="block text-xs font-medium text-secondary-600 mb-1">Branch</label>
            <select
              value={isBranchManager ? (managerBranchName ?? '') : selectedBranchFilter}
              onChange={(e) => setSelectedBranchFilter(e.target.value)}
              disabled={isBranchManager}
              className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
            >
              {isBranchManager ? (
                <option value={managerBranchName ?? ''}>{managerBranchName || 'No branch assigned'}</option>
              ) : (
                <>
                  <option value="">All Branches</option>
                  {branchOptions.map((b) => (
                    <option key={b.id} value={b.name}>{b.name}</option>
                  ))}
                </>
              )}
            </select>
          </div>
          {!isBranchManager && canAddShifts && (
            <button
              onClick={() => setAssignOpen(true)}
              className="btn-primary"
            >
              <Plus size={16} />
              Add Shifts
            </button>
          )}
        </div>
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <RedSpinner />
          </div>
        ) : filteredSlots.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <div className="w-20 h-20 rounded-full bg-orange-100 flex items-center justify-center mb-4">
              <Clock className="w-10 h-10 text-orange-500" />
            </div>
            <h3 className="text-lg font-medium text-secondary-900 mb-2">No shifts assigned yet</h3>
            <p className="text-sm text-secondary-500 max-w-sm">Shifts will appear here once assigned to employees.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {filteredSlots.map((slot) => (
              <div key={slot.key} className="card relative p-5 hover:shadow-md transition-shadow flex flex-col">
                <button
                  type="button"
                  onClick={() => setSelectedSlot(slot)}
                  className="absolute top-3 right-3 p-1.5 rounded-lg text-secondary-500 hover:text-secondary-800 hover:bg-secondary-100 transition-colors"
                  aria-label="View shift employees"
                  title="View employees"
                >
                  <Eye size={17} />
                </button>
                <div
                  role="button"
                  tabIndex={0}
                  className="flex items-center gap-3 mb-3 cursor-pointer"
                  onClick={() => setSelectedSlot(slot)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedSlot(slot);
                    }
                  }}
                >
                  <div className="w-12 h-12 rounded-full bg-secondary-100 flex items-center justify-center shrink-0">
                    <Clock className="w-6 h-6 text-secondary-500" />
                  </div>
                  <div>
                    <h3 className="font-semibold text-secondary-900 mb-1">
                      {formatTime12(slot.startTime)} — {formatTime12(slot.endTime)}
                    </h3>
                    <div className="text-sm text-secondary-600">
                      <span className="font-medium">Employees:</span> {slot.count}
                    </div>
                  </div>
                </div>
                {canAddShiftAssignment && (
                  <button
                    type="button"
                    onClick={() => {
                      const parse12 = (t: string) => {
                        const [hStr, mStr] = t.split(':');
                        const h = parseInt(hStr, 10);
                        const ampm = h >= 12 ? 'PM' : 'AM';
                        const h12 = h % 12 === 0 ? 12 : h % 12;
                        return { hour: h12.toString(), minute: mStr ?? '00', ampm };
                      };
                      const s = parse12(slot.startTime);
                      const e = parse12(slot.endTime);
                      setAddingToSlot(slot);
                      setAssignForm({ fromDate: '', toDate: '', startHour: s.hour, startMinute: s.minute, startAmPm: s.ampm, endHour: e.hour, endMinute: e.minute, endAmPm: e.ampm });
                      setAssignSelectedIds(new Set());
                      setSelectedSlot(null);
                      setAssignOpen(true);
                    }}
                    className="mt-3 w-full flex items-center justify-center gap-2 px-3 py-2 text-sm font-medium text-secondary-700 bg-secondary-50 border border-secondary-200 rounded-lg hover:bg-secondary-100 transition-colors"
                  >
                    <Plus size={16} />
                    Add Employees
                  </button>
                )}
                {!isBranchManager && canEditShifts && (
                  <button
                    type="button"
                    onClick={() => {
                      const parse12 = (t: string) => {
                        const [hStr, mStr] = t.split(':');
                        const h = parseInt(hStr, 10);
                        const ampm = h >= 12 ? 'PM' : 'AM';
                        const h12 = h % 12 === 0 ? 12 : h % 12;
                        return { hour: h12.toString(), minute: mStr ?? '00', ampm };
                      };
                      const s = parse12(slot.startTime);
                      const e = parse12(slot.endTime);
                      setAssignForm({ fromDate: '', toDate: '', startHour: s.hour, startMinute: s.minute, startAmPm: s.ampm, endHour: e.hour, endMinute: e.minute, endAmPm: e.ampm });
                      setEditingSlot(slot);
                      setAssignOpen(true);
                    }}
                    className="mt-2 w-full flex items-center justify-center gap-2 px-3 py-2 text-sm font-medium text-secondary-700 bg-secondary-50 border border-secondary-200 rounded-lg hover:bg-secondary-100 transition-colors"
                  >
                    <Pencil size={16} />
                    Edit
                  </button>
                )}
                {canDeleteShifts && (
                  <button
                    type="button"
                    onClick={() => setDeleteSlot(slot)}
                    className="mt-2 w-full flex items-center justify-center gap-2 px-3 py-2 text-sm font-medium text-red-700 bg-red-50 rounded-lg hover:bg-red-100 transition-colors"
                  >
                    <Trash2 size={16} />
                    Delete
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Assign Shifts Modal */}
      {assignOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between p-4 border-b border-secondary-200">
              <h2 className="text-lg font-semibold text-secondary-900">{editingSlot ? 'Edit Shift' : 'Assign Shifts'}</h2>
              <button onClick={closeAssignModal} className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"><X size={20} /></button>
            </div>
            <form onSubmit={handleAssignSubmit} className="flex-1 overflow-y-auto p-4 space-y-4">
              {editingSlot && !isBranchManager && canDeleteShiftAssignment && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setEditEmployeesOpen(true);
                      setAssignOpen(false);
                    }}
                    className="flex items-center gap-1.5 text-sm font-medium text-primary-700 hover:text-primary-800 transition-colors"
                  >
                    <Pencil size={14} />
                    Edit Employees
                  </button>
                </div>
              )}

              {addingToSlot ? (
                /* ADD EMPLOYEES MODE: show read-only time + employee picker + dates */
                <>
                  <div className="flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                    <Clock className="w-4 h-4 text-orange-600 shrink-0" />
                    <span className="text-sm font-medium text-orange-700">{formatTime12(addingToSlot.startTime)} — {formatTime12(addingToSlot.endTime)}</span>
                  </div>

                  <div className="border border-secondary-300 rounded-lg p-3">
                    <label className="block text-sm font-medium text-secondary-700 mb-2">
                      Select Employees {assignSelectedIds.size > 0 && <span className="text-primary-600">({assignSelectedIds.size} selected)</span>}
                      {isBranchManager && (
                        <span className="ml-2 text-xs text-orange-600 bg-orange-50 px-2 py-1 rounded">
                          Branch Filter Active
                        </span>
                      )}
                    </label>
                    <div className="relative mb-3">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-secondary-400" />
                      <input type="text" placeholder="Search by name or code..." value={addEmpSearch} onChange={(e) => setAddEmpSearch(e.target.value)}
                        className="w-full pl-10 pr-4 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent" />
                    </div>
                    <div className="max-h-52 overflow-y-auto space-y-1 border border-secondary-200 rounded-lg p-2">
                      {allEmployees.filter((e) => {
                        const search = addEmpSearch.toLowerCase();
                        return e.employeeName?.toLowerCase().includes(search) || e.employeeCode?.toLowerCase().includes(search);
                      }).length === 0 ? (
                        <div className="text-center py-4 text-sm text-secondary-500">
                          {isBranchManager 
                            ? 'No employees found in your branch. Please contact admin if this seems incorrect.'
                            : 'No employees found matching your search.'}
                        </div>
                      ) : (
                        allEmployees.filter((e) => {
                          const search = addEmpSearch.toLowerCase();
                          return e.employeeName?.toLowerCase().includes(search) || e.employeeCode?.toLowerCase().includes(search);
                        }).map((emp) => (
                          <label key={emp.id} className="flex items-center gap-3 p-2 rounded-lg hover:bg-secondary-50 cursor-pointer">
                            <input type="checkbox" checked={assignSelectedIds.has(emp.id)}
                              onChange={() => setAssignSelectedIds((prev) => { const n = new Set(prev); n.has(emp.id) ? n.delete(emp.id) : n.add(emp.id); return n; })}
                              className="w-4 h-4 text-primary-600 rounded border-secondary-300 focus:ring-primary-500" />
                            <div>
                              <p className="text-sm font-medium text-primary-600">{emp.employeeName || 'Unnamed'}</p>
                              <p className="text-xs text-secondary-500">{emp.employeeCode || '—'}</p>
                            </div>
                          </label>
                        ))
                      )}
                    </div>
                  </div>

                  {assignSelectedIds.size > 0 && (
                    <div className="grid grid-cols-2 gap-4">
                      <div className="border border-secondary-300 rounded-lg p-3">
                        <label className="block text-sm font-medium text-secondary-700 mb-2">From Date</label>
                        <input type="date" value={assignForm.fromDate} max={assignForm.toDate || undefined} onChange={(e) => { const v = e.target.value; setAssignForm({ ...assignForm, fromDate: v, toDate: assignForm.toDate && assignForm.toDate < v ? '' : assignForm.toDate }); }}
                          className="w-full px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required />
                      </div>
                      <div className="border border-secondary-300 rounded-lg p-3">
                        <label className="block text-sm font-medium text-secondary-700 mb-2">To Date</label>
                        <input type="date" value={assignForm.toDate} min={assignForm.fromDate || undefined} disabled={!assignForm.fromDate} onChange={(e) => setAssignForm({ ...assignForm, toDate: e.target.value })}
                          className="w-full px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:bg-secondary-100 disabled:cursor-not-allowed" required />
                      </div>
                    </div>
                  )}

                  <div className="flex gap-3 pt-2">
                    <button type="button" onClick={closeAssignModal} className="flex-1 px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors">Cancel</button>
                    {canAddShiftAssignment && (
                      <button type="submit"
                        disabled={isAssigning || assignSelectedIds.size === 0 || !assignForm.fromDate || !assignForm.toDate}
                        className="flex-1 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2">
                        {isAssigning ? 'Saving...' : `Assign ${assignSelectedIds.size > 0 ? assignSelectedIds.size : ''} Employee${assignSelectedIds.size === 1 ? '' : 's'}`}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                /* ADD / EDIT SHIFT MODE: show time selectors */
                <>
                  <div className="grid grid-cols-2 gap-4">
                    <div className="border border-secondary-300 rounded-lg p-3">
                      <label className="block text-sm font-medium text-secondary-700 mb-2">Start Time</label>
                      <div className="flex gap-2">
                        <select value={assignForm.startHour} onChange={(e) => setAssignForm({ ...assignForm, startHour: e.target.value })} className="flex-1 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required>
                          <option value="">Hr</option>
                          {Array.from({ length: 12 }, (_, i) => i + 1).map(h => <option key={h} value={h.toString()}>{h}</option>)}
                        </select>
                        <select value={assignForm.startMinute} onChange={(e) => setAssignForm({ ...assignForm, startMinute: e.target.value })} className="w-20 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required>
                          <option value="">Min</option>
                          {['00','15','30','45'].map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                        <select value={assignForm.startAmPm} onChange={(e) => setAssignForm({ ...assignForm, startAmPm: e.target.value })} className="w-20 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required>
                          <option value="AM">AM</option><option value="PM">PM</option>
                        </select>
                      </div>
                    </div>
                    <div className="border border-secondary-300 rounded-lg p-3">
                      <label className="block text-sm font-medium text-secondary-700 mb-2">End Time</label>
                      <div className="flex gap-2">
                        <select value={assignForm.endHour} onChange={(e) => setAssignForm({ ...assignForm, endHour: e.target.value })} className="flex-1 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required>
                          <option value="">Hr</option>
                          {Array.from({ length: 12 }, (_, i) => i + 1).map(h => <option key={h} value={h.toString()}>{h}</option>)}
                        </select>
                        <select value={assignForm.endMinute} onChange={(e) => setAssignForm({ ...assignForm, endMinute: e.target.value })} className="w-20 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required>
                          <option value="">Min</option>
                          {['00','15','30','45'].map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                        <select value={assignForm.endAmPm} onChange={(e) => setAssignForm({ ...assignForm, endAmPm: e.target.value })} className="w-20 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" required>
                          <option value="AM">AM</option><option value="PM">PM</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  <div className="flex gap-3 pt-2">
                    <button type="button" onClick={closeAssignModal} className="flex-1 px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors">Cancel</button>
                    {(editingSlot ? canEditShifts : canAddShifts) && (
                      <button type="submit"
                        disabled={isAssigning || !assignForm.startHour || !assignForm.startMinute || !assignForm.endHour || !assignForm.endMinute}
                        className="flex-1 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2">
                        {isAssigning ? 'Saving...' : editingSlot ? 'Update Shift' : 'Save Shift'}
                      </button>
                    )}
                  </div>
                </>
              )}
            </form>
          </div>
        </div>
      )}

      {/* Edit Employees Modal */}
      {editEmployeesOpen && editingSlot && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between p-4 border-b border-secondary-200">
              <div>
                <h2 className="text-lg font-semibold text-secondary-900">Edit Employees</h2>
                <p className="text-xs text-secondary-500 mt-0.5">
                  {(() => {
                    const visibleEmployees = editingSlot.employees.filter((emp) => {
                      return allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                    });
                    const totalEmployees = editingSlot.employees.length;
                    return (
                      <>
                        {visibleEmployees.length} {visibleEmployees.length === 1 ? 'employee' : 'employees'}
                        {isBranchManager && totalEmployees !== visibleEmployees.length && (
                          <span className="ml-2 text-orange-600">
                            (shift shared with other branches - {totalEmployees - visibleEmployees.length} hidden)
                          </span>
                        )}
                      </>
                    );
                  })()}
                </p>
              </div>
              <button onClick={() => setEditEmployeesOpen(false)} className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"><X size={20} /></button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mb-4">
                <div className="flex items-center gap-2 px-3 py-2 bg-orange-50 border border-orange-200 rounded-lg">
                  <Clock className="w-4 h-4 text-orange-600 shrink-0" />
                  <span className="text-sm font-medium text-orange-700">{formatTime12(editingSlot.startTime)} — {formatTime12(editingSlot.endTime)}</span>
                </div>
              </div>
              {editingSlot.employees.length === 0 ? (
                <div className="text-center py-8 text-secondary-500">
                  <Users className="w-12 h-12 mx-auto mb-2 text-secondary-300" />
                  <p>No employees assigned to this shift</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {editingSlot.employees
                    .filter((emp) => {
                      // Safety filter: only show employees that are in the current allEmployees list
                      // This ensures branch managers only see employees from their branch, even if multiple branches share the same shift
                      const isAllowed = allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                      if (!isAllowed && isBranchManager) {
                        console.log('Filtering out employee from different branch:', emp.employeeName, emp.employeeCode);
                      }
                      return isAllowed;
                    })
                    .map((emp, idx) => (
                    <div key={`${emp.employeeCode}-${idx}`} className="flex items-center justify-between p-3 bg-secondary-50 rounded-lg">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-secondary-900 truncate">{emp.employeeName || '—'}</p>
                        <p className="text-xs text-secondary-500">{emp.employeeCode || '—'}</p>
                        {(emp.fromDate || emp.toDate) && (
                          <p className="text-xs text-orange-600 mt-0.5">
                            {emp.fromDate && emp.toDate ? `${emp.fromDate} → ${emp.toDate}` : emp.fromDate || emp.toDate}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1 ml-2">
                        {canDeleteShiftAssignment && (
                          <button
                            type="button"
                            onClick={() => setRemoveEditEmpConfirm({ emp, index: idx })}
                            className="p-1.5 rounded-lg text-red-600 hover:bg-red-100 transition-colors"
                            title="Remove from shift"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {removeEditEmpConfirm && editingSlot && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6">
            <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center mx-auto mb-4">
              <Trash2 className="w-6 h-6 text-red-600" />
            </div>
            <h3 className="text-base font-semibold text-secondary-900 text-center mb-1">Remove from Shift</h3>
            <p className="text-sm text-secondary-600 text-center mb-1">Are you sure you want to remove</p>
            <p className="text-sm font-semibold text-secondary-900 text-center mb-1">{removeEditEmpConfirm.emp.employeeName}</p>
            <p className="text-xs text-secondary-500 text-center mb-5">{removeEditEmpConfirm.emp.employeeCode}</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setRemoveEditEmpConfirm(null)}
                disabled={isRemovingEmp}
                className="flex-1 py-2 text-sm font-medium text-secondary-700 border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRemovingEmp}
                onClick={async () => {
                  setIsRemovingEmp(true);
                  try {
                    const employee = removeEditEmpConfirm.emp;
                    const employeeId = employee.employeeId || allEmployees.find((candidate) => candidate.employeeCode === employee.employeeCode)?.id;
                    if (!employeeId) throw new Error('Employee record not found.');
                    await shiftAssignmentsService.removeExistingAssignment({
                      employeeId,
                      shiftId: editingSlot.key,
                      assignmentId: employee.assignmentId || `${editingSlot.key}:legacy:${removeEditEmpConfirm.index}`,
                      fromDate: employee.fromDate,
                      toDate: employee.toDate,
                    });
                    await fetchShifts();
                    setEditingSlot(null);
                    setEditEmployeesOpen(false);
                    setRemoveEditEmpConfirm(null);
                    showToast('success', 'Employee removed from shift');
                  } catch (e) {
                    console.error('Error removing employee:', e);
                    showToast('error', 'Failed to remove employee. Please try again.');
                  } finally {
                    setIsRemovingEmp(false);
                  }
                }}
                className="flex-1 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors disabled:opacity-60"
              >
                {isRemovingEmp ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Slot Already Exists Dialog */}
      {showSlotExistsDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 text-center">
            <div className="w-14 h-14 rounded-full bg-orange-100 flex items-center justify-center mx-auto mb-4">
              <Clock className="w-7 h-7 text-orange-600" />
            </div>
            <h3 className="text-lg font-semibold text-secondary-900 mb-2">Shift Already Exists</h3>
            <p className="text-sm text-secondary-900 mb-6">A shift with this start and end time already exists. Use <span className="font-medium text-orange-600">Add Employees</span> on the existing shift to assign employees to it.</p>
            <button onClick={() => setShowSlotExistsDialog(false)} className="w-full px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors">OK</button>
          </div>
        </div>
      )}

      {/* Duplicate Assignment Dialog */}
      {showDuplicateDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center">
                <Users className="w-6 h-6 text-red-600" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-secondary-900">Duplicate Assignment</h3>
                <p className="text-sm text-secondary-500">Employee already assigned in this shift</p>
              </div>
            </div>
            <div className="space-y-2 max-h-60 overflow-y-auto mb-4">
              {duplicateAssignments.map((r, i) => (
                <div key={i} className="border border-red-200 rounded-lg p-3 bg-red-50">
                  <p className="text-sm font-medium text-secondary-900 mb-1">{r.name}</p>
                  {r.existing.map((e, idx) => (
                    <p key={idx} className="text-xs text-secondary-600">{e.fromDate} → {e.toDate} · {formatTime12(addingToSlot?.startTime ?? '')} – {formatTime12(addingToSlot?.endTime ?? '')}</p>
                  ))}
                </div>
              ))}
            </div>
            <p className="text-sm text-secondary-700 mb-4">
              Please remove or edit the existing assignment before assigning these dates.
            </p>
            <button onClick={() => setShowDuplicateDialog(false)} className="w-full px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors">OK</button>
          </div>
        </div>
      )}

      {/* Overlap Dialog */}
      {showOverlapDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center">
                <Clock className="w-6 h-6 text-red-600" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-secondary-900">Shift Overlap Detected</h3>
                <p className="text-sm text-secondary-500">Cannot assign this shift</p>
              </div>
            </div>
            <div className="space-y-2 max-h-60 overflow-y-auto mb-4">
              {assignOverlaps.map((r, i) => (
                <div key={i} className="border border-red-200 rounded-lg p-3 bg-red-50">
                  <p className="text-sm font-medium text-secondary-900 mb-1">{r.name}</p>
                  {r.overlaps.map((s: any) => {
                    const matchingEntry = (s.employees ?? []).find((em: any) => (em.employeeCode ?? '').trim().toLowerCase() === r.employeeCode.trim().toLowerCase());
                    const fromDate = matchingEntry?.fromDate ?? s.fromDate ?? '—';
                    const toDate = matchingEntry?.toDate ?? s.toDate ?? '—';
                    return (
                      <p key={s.id} className="text-xs text-secondary-600">{fromDate} → {toDate} · {formatTime12(s.startTime)} – {formatTime12(s.endTime)}</p>
                    );
                  })}
                </div>
              ))}
            </div>
            <button onClick={() => setShowOverlapDialog(false)} className="w-full px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors">OK</button>
          </div>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {deleteSlot && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center">
                <Trash2 className="w-6 h-6 text-red-600" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-secondary-900">Delete Shift</h3>
                <p className="text-sm text-secondary-500">This action cannot be undone</p>
              </div>
            </div>
            <div className="mb-6">
              <p className="text-sm text-secondary-900 mb-2">
                Are you sure you want to delete this shift?
              </p>
              <div className="bg-red-50 border border-red-200 rounded-lg p-3">
                <p className="text-sm font-semibold text-red-900">
                  {formatTime12(deleteSlot.startTime)} — {formatTime12(deleteSlot.endTime)}
                </p>
                <p className="text-xs text-red-700 mt-1">
                  {deleteSlot.count} {deleteSlot.count === 1 ? 'employee' : 'employees'} assigned
                </p>
                {deleteSlot.employees.length > 0 && (
                  <div className="mt-2">
                    <p className="text-xs text-red-600 font-medium mb-1">Employees to be removed:</p>
                    <div className="space-y-1">
                      {deleteSlot.employees
                        .filter((emp) => {
                          // Safety filter: only show employees that are in the current allEmployees list
                          // This ensures branch managers only see employees from their branch, even if multiple branches share the same shift
                          const isAllowed = allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                          if (!isAllowed && isBranchManager) {
                            console.log('Filtering out employee from different branch:', emp.employeeName, emp.employeeCode);
                          }
                          return isAllowed;
                        })
                        .slice(0, 3)
                        .map((emp, i) => (
                        <p key={i} className="text-xs text-red-600">• {emp.employeeName} ({emp.employeeCode})</p>
                      ))}
                      {deleteSlot.employees.filter((emp) => {
                        const isAllowed = allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                        return isAllowed;
                      }).length > 3 && (
                        <p className="text-xs text-red-600">• and {deleteSlot.employees.filter((emp) => {
                          const isAllowed = allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                          return isAllowed;
                        }).length - 3} more...</p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setDeleteSlot(null)}
                className="flex-1 px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleDeleteShift()}
                disabled={isDeleting}
                className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {isDeleting ? 'Deleting...' : 'Delete Shift'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Employees Modal */}
      {selectedSlot && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm flex flex-col max-h-[80vh]">
            <div className="flex items-center justify-between p-4 border-b border-secondary-200">
              <div>
                <h2 className="text-base font-semibold text-secondary-900">{formatTime12(selectedSlot.startTime)} — {formatTime12(selectedSlot.endTime)}</h2>
                <p className="text-xs text-secondary-500 mt-0.5">
                  {(() => {
                    const visibleEmployees = selectedSlot.employees.filter((emp) => {
                      return allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                    });
                    const totalEmployees = selectedSlot.employees.length;
                    return (
                      <>
                        {visibleEmployees.length} {visibleEmployees.length === 1 ? 'employee' : 'employees'}
                        {isBranchManager && totalEmployees !== visibleEmployees.length && (
                          <span className="ml-2 text-orange-600">
                            (shift shared with other branches - {totalEmployees - visibleEmployees.length} hidden)
                          </span>
                        )}
                      </>
                    );
                  })()}
                </p>
              </div>
              <button onClick={() => setSelectedSlot(null)} className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors">
                <X size={18} />
              </button>
            </div>
            <div className="overflow-y-auto p-3 space-y-1">
              {selectedSlot.employees
                .filter((emp) => {
                  // Safety filter: only show employees that are in the current allEmployees list
                  // This ensures branch managers only see employees from their branch, even if multiple branches share the same shift
                  const isAllowed = allEmployees.some((e) => e.employeeCode === emp.employeeCode);
                  if (!isAllowed && isBranchManager) {
                    console.log('Filtering out employee from different branch:', emp.employeeName, emp.employeeCode);
                  }
                  return isAllowed;
                })
                .map((emp, i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-2 rounded-lg hover:bg-secondary-50">
                  <div className="w-8 h-8 rounded-full bg-orange-100 flex items-center justify-center shrink-0">
                    <Users size={14} className="text-orange-600" />
                  </div>
                  <div className="flex-1">
                    <p className="text-base font-medium text-secondary-900">{emp.employeeName || '—'}</p>
                    <p className="text-xs text-secondary-500">{emp.employeeCode || '—'}</p>
                    {(emp.fromDate || emp.toDate) && (
                      <p className="text-sm font-medium text-orange-600 mt-0.5">
                        {emp.fromDate && emp.toDate ? `${formatDate(emp.fromDate)} → ${formatDate(emp.toDate)}` : formatDate(emp.fromDate || emp.toDate || '')}
                      </p>
                    )}
                  </div>
                  {canDeleteShiftAssignment && (
                    <button
                      type="button"
                      onClick={() => setRemoveEmpConfirm({ emp, index: i })}
                      className="p-1.5 rounded-lg text-red-600 hover:bg-red-100 transition-colors"
                      title="Remove from shift"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="p-3 border-t border-secondary-200">
              <button
                type="button"
                onClick={() => {
                  const parse12 = (t: string) => {
                    const [hStr, mStr] = t.split(':');
                    const h = parseInt(hStr, 10);
                    const ampm = h >= 12 ? 'PM' : 'AM';
                    const h12 = h % 12 === 0 ? 12 : h % 12;
                    return { hour: h12.toString(), minute: mStr ?? '00', ampm };
                  };
                  const s = parse12(selectedSlot.startTime);
                  const e = parse12(selectedSlot.endTime);
                  setAddingToSlot(selectedSlot);
                  setAssignForm({ fromDate: '', toDate: '', startHour: s.hour, startMinute: s.minute, startAmPm: s.ampm, endHour: e.hour, endMinute: e.minute, endAmPm: e.ampm });
                  setAssignSelectedIds(new Set());
                  setSelectedSlot(null);
                  setAssignOpen(true);
                }}
                className="w-full flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors"
              >
                <Plus size={15} />
                Add Employees
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remove Employee Confirmation Dialog */}
      {removeEmpConfirm && selectedSlot && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6">
            <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center mx-auto mb-4">
              <Trash2 className="w-6 h-6 text-red-600" />
            </div>
            <h3 className="text-base font-semibold text-secondary-900 text-center mb-1">Remove from Shift</h3>
            <p className="text-sm text-secondary-600 text-center mb-1">Are you sure you want to remove</p>
            <p className="text-sm font-semibold text-secondary-900 text-center mb-1">{removeEmpConfirm.emp.employeeName}</p>
            <p className="text-xs text-secondary-500 text-center mb-5">{removeEmpConfirm.emp.employeeCode}</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setRemoveEmpConfirm(null)}
                disabled={isRemovingEmp}
                className="flex-1 py-2 text-sm font-medium text-secondary-700 border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRemovingEmp}
                onClick={async () => {
                  setIsRemovingEmp(true);
                  try {
                    const employee = removeEmpConfirm.emp;
                    const employeeId = employee.employeeId || allEmployees.find((candidate) => candidate.employeeCode === employee.employeeCode)?.id;
                    if (!employeeId) throw new Error('Employee record not found.');
                    await shiftAssignmentsService.removeExistingAssignment({
                      employeeId,
                      shiftId: selectedSlot.key,
                      assignmentId: employee.assignmentId || `${selectedSlot.key}:legacy:${removeEmpConfirm.index}`,
                      fromDate: employee.fromDate,
                      toDate: employee.toDate,
                    });
                    const updatedEmployees = selectedSlot.employees.filter((_, idx) => idx !== removeEmpConfirm.index);
                    await fetchShifts();
                    setRemoveEmpConfirm(null);
                    setSelectedSlot(prev => prev ? { ...prev, employees: updatedEmployees } : null);
                    showToast('success', 'Employee removed from shift');
                  } catch (e) {
                    console.error('Error removing employee:', e);
                    showToast('error', e instanceof Error ? e.message : 'Failed to remove employee. Please try again.');
                  } finally {
                    setIsRemovingEmp(false);
                  }
                }}
                className="flex-1 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors disabled:opacity-60"
              >
                {isRemovingEmp ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Ask Leaves Dialog */}
      {askLeavesDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 text-center">
            <div className="w-14 h-14 rounded-full bg-blue-100 flex items-center justify-center mx-auto mb-4">
              <Clock className="w-7 h-7 text-primary-600" />
            </div>
            <h3 className="text-lg font-semibold text-secondary-900 mb-2">Assign Week-offs & Leaves?</h3>
            <p className="text-sm text-secondary-600 mb-6">Would you like to assign week-off and leave dates for the assigned employees?</p>
            <div className="flex gap-3">
              <button
                onClick={() => setAskLeavesDialog(false)}
                className="flex-1 py-2 text-sm font-medium text-secondary-700 border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
              >
                No, Skip
              </button>
              {(canAddLeave || canEditShiftAssignment) && (
              <button
                onClick={() => {
                  setAskLeavesDialog(false);
                  if (justAssignedEmps.length === 0) return;
                  setWizardEmployees(justAssignedEmps);
                  setWizardEmpIndex(0);
                  setWizardEmpLeaves({});
                  setWizardMultiSelectedDates([]);
                  setWizardLeaveLimitErrors([]);
                  setWizardShowConfirm(false);
                  const from = justAssignedEmps[0].fromDate;
                  if (from) {
                    const d = new Date(from);
                    setWizardCalYear(d.getFullYear());
                    setWizardCalMonth(d.getMonth());
                  }
                  setLeaveWizardOpen(true);
                }}
                className="flex-1 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors"
              >
                Yes, Assign
              </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Leave Wizard Modal */}
      {leaveWizardOpen && (() => {
        const emp = wizardEmployees[wizardEmpIndex];
        if (!emp) return null;

        const getLeaveColor = (type: string) => {
          const t = type.toLowerCase();
          if (t.includes('week off')) return { badge: 'bg-blue-100 text-blue-700', dot: 'bg-blue-500' };
          if (t.includes('casual')) return { badge: 'bg-green-100 text-green-700', dot: 'bg-green-500' };
          if (t.includes('earned') || t.includes('privilege')) return { badge: 'bg-indigo-100 text-indigo-700', dot: 'bg-indigo-500' };
          if (t.includes('holiday') || t.includes('festival')) return { badge: 'bg-yellow-100 text-yellow-700', dot: 'bg-yellow-500' };
          if (t.includes('overtime')) return { badge: 'bg-orange-100 text-orange-700', dot: 'bg-orange-500' };
          return { badge: 'bg-purple-100 text-purple-700', dot: 'bg-purple-500' };
        };

        const DAY_HEADERS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
        const empLeaves = wizardEmpLeaves[emp.employeeCode] ?? [];
        const selectedDates = empLeaves.map(l => l.date);

        const fromDate = emp.fromDate ? new Date(emp.fromDate) : null;
        const toDate = emp.toDate ? new Date(emp.toDate) : null;
        const minYear = fromDate?.getFullYear() ?? wizardCalYear;
        const minMonth = fromDate?.getMonth() ?? wizardCalMonth;
        const maxYear = toDate?.getFullYear() ?? wizardCalYear;
        const maxMonth = toDate?.getMonth() ?? wizardCalMonth;

        const canPrevMonth = wizardCalYear > minYear || (wizardCalYear === minYear && wizardCalMonth > minMonth);
        const canNextMonth = wizardCalYear < maxYear || (wizardCalYear === maxYear && wizardCalMonth < maxMonth);

        const firstDay = new Date(wizardCalYear, wizardCalMonth, 1).getDay();
        const daysInMonth = new Date(wizardCalYear, wizardCalMonth + 1, 0).getDate();
        const cells: (number | null)[] = [...Array(firstDay).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];

        const isInRange = (day: number) => {
          // Use string comparison to avoid timezone issues
          const currentDateStr = `${wizardCalYear}-${String(wizardCalMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          
          const fromDateStr = fromDate ? (typeof fromDate === 'string' ? fromDate : fromDate.toISOString().split('T')[0]) : null;
          const toDateStr = toDate ? (typeof toDate === 'string' ? toDate : toDate.toISOString().split('T')[0]) : null;
          
          if (fromDateStr && currentDateStr < fromDateStr) return false;
          if (toDateStr && currentDateStr > toDateStr) return false;
          return true;
        };

        const dateStr = (day: number) => `${wizardCalYear}-${String(wizardCalMonth + 1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;

        const getLeaveType = (ds: string) => empLeaves.find(l => l.date === ds)?.type ?? null;

        const monthName = new Date(wizardCalYear, wizardCalMonth, 1).toLocaleString('default', { month: 'long' });

        if (wizardShowConfirm) {
          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
              <div className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] flex flex-col">
                <div className="flex items-center justify-between p-4 border-b border-secondary-200">
                  <h2 className="text-lg font-semibold text-secondary-900">Confirm Leave Assignments</h2>
                  <button onClick={() => setLeaveWizardOpen(false)} className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"><X size={20} /></button>
                </div>
                <div className="flex-1 overflow-y-auto p-4 space-y-4">
                  {wizardLeaveLimitErrors.length > 0 && (
                    <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                      <p className="text-sm font-medium text-red-700 mb-1">Leave limit check failed</p>
                      <ul className="list-disc pl-5 space-y-1 text-xs text-red-700">
                        {wizardLeaveLimitErrors.map((message) => <li key={message} className="whitespace-pre-line"><LeaveLimitFailureMessage message={message} /></li>)}
                      </ul>
                    </div>
                  )}
                  {wizardEmployees.map(e => {
                    const leaves = wizardEmpLeaves[e.employeeCode] ?? [];
                    return (
                      <div key={e.employeeCode} className="border border-secondary-200 rounded-lg p-3">
                        <div className="flex items-center gap-2 mb-2">
                          <div className="w-8 h-8 rounded-full bg-blue-100 flex items-center justify-center">
                            <Users className="w-4 h-4 text-primary-600" />
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-secondary-900">{e.employeeName}</p>
                            <p className="text-xs text-secondary-500">{e.employeeCode}</p>
                          </div>
                        </div>
                        {leaves.length === 0 && (shiftChangedDates[e.employeeCode] ?? []).length === 0 ? (
                          <p className="text-xs text-secondary-400 italic">No leaves assigned</p>
                        ) : (
                          <div className="space-y-1">
                            {(shiftChangedDates[e.employeeCode] ?? []).map(sc => (
                              <div key={sc.date} className="flex items-center justify-between text-xs">
                                <span className="text-secondary-700 text-sm">{sc.date} <span className="text-blue-300">{new Date(sc.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long' })}</span></span>
                                <span className="px-2 py-0.5 rounded-full font-medium bg-orange-100 text-orange-700">Shift: {formatTime12(sc.startTime)} – {formatTime12(sc.endTime)}</span>
                              </div>
                            ))}
                            {leaves.map(l => (
                              <div key={l.date} className="flex items-center justify-between text-xs">
                                <span className="text-secondary-700 text-sm">{l.date} <span className="text-blue-300">{new Date(l.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long' })}</span></span>
                                <span className={`px-2 py-0.5 rounded-full font-medium ${getLeaveColor(l.type).badge}`}>{l.type}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="p-4 border-t border-secondary-200 flex gap-3">
                  <button
                    type="button"
                    onClick={() => { setWizardShowConfirm(false); setWizardEmpIndex(wizardEmployees.length - 1); }}
                    className="flex-1 py-2 text-sm font-medium text-secondary-700 border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    disabled={isSavingLeaves}
                    onClick={async () => {
                      setIsSavingLeaves(true);
                      try {
                        const { latestLeaves, latestLimits } = await fetchLeaveValidationData();
                        const failures = validateLeaveAssignments(getWizardLeaveProposals(), latestLeaves, latestLimits);
                        if (failures.length > 0) {
                          setWizardLeaveLimitErrors(formatLeaveLimitFailures(failures));
                          return;
                        }

                        for (const e of wizardEmployees) {
                          const leaves = wizardEmpLeaves[e.employeeCode] ?? [];
                          if (leaves.length === 0) continue;
                          const empSnap = await getDocs(query(collection(db, 'employees'), where('employeeCode', '==', e.employeeCode)));
                          if (empSnap.empty) continue;
                          const empDocId = empSnap.docs[0].id;
                          const grouped = new Map<string, DateLeave[]>();
                          for (const leave of leaves) {
                            const key = `${leave.type}|${leave.duration}|${leave.halfDayPeriod ?? ''}`;
                            grouped.set(key, [...(grouped.get(key) ?? []), leave]);
                          }
                          for (const groupedLeaves of grouped.values()) {
                            const first = groupedLeaves[0];
                            const sorted = groupedLeaves.map((leave) => leave.date).sort();
                            await addDoc(collection(db, 'leaves'), {
                              type: 'leave',
                              employeeCode: e.employeeCode,
                              employeeName: e.employeeName,
                              employeeId: empDocId,
                              dates: sorted,
                              fromDate: sorted[0],
                              toDate: sorted[sorted.length - 1],
                              reason: first.type,
                              duration: first.duration,
                              ...(first.halfDayPeriod ? { halfDayPeriod: first.halfDayPeriod } : {}),
                              dayValue: first.duration === 'half_day' ? 0.5 : 1,
                              createdAt: serverTimestamp(),
                              createdBy: currentUser?.uid,
                              ...(managerBranchId ? { branchId: managerBranchId } : {}),
                            });
                          }
                        }
                        setLeaveWizardOpen(false);
                        setWizardEmployees([]);
                        setWizardEmpLeaves({});
                        showToast('success', 'Leaves saved successfully');
                      } catch (err) {
                        console.error(err);
                        showToast('error', 'Failed to save leaves. Please try again.');
                      }
                      finally { setIsSavingLeaves(false); }
                    }}
                    className="flex-1 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-60"
                  >
                    {isSavingLeaves ? 'Saving...' : 'Confirm & Save'}
                  </button>
                </div>
              </div>
            </div>
          );
        }

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div className="bg-white rounded-xl shadow-xl w-full max-w-md max-h-[90vh] flex flex-col">
              <div className="flex items-center justify-between p-4 border-b border-secondary-200">
                <div>
                  <h2 className="text-base font-semibold text-secondary-900">Assign Leaves / Week-offs</h2>
                </div>
                <button onClick={() => setLeaveWizardOpen(false)} className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"><X size={20} /></button>
              </div>

              <div className="p-4 border-b border-secondary-100">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-blue-100 flex items-center justify-center">
                    <Users className="w-5 h-5 text-primary-600" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-secondary-900">{emp.employeeName}</p>
                    <p className="text-xs text-secondary-500">{emp.employeeCode} • {emp.fromDate} → {emp.toDate}</p>
                  </div>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-4" onScroll={(e) => {
                const top = e.currentTarget.scrollTop;
                const prev = wizardScrollTopRef.current;
                wizardScrollTopRef.current = top;
                const delta = top - prev;
                if (delta !== 0) setWizardTooltipPos((p) => (p ? { ...p, y: p.y - delta } : p));
              }}>
                {/* Calendar header */}
                <div className="flex items-center justify-between mb-3">
                  <button
                    type="button"
                    disabled={!canPrevMonth}
                    onClick={() => {
                      if (wizardCalMonth === 0) { setWizardCalMonth(11); setWizardCalYear(y => y - 1); }
                      else setWizardCalMonth(m => m - 1);
                    }}
                    className="p-1 rounded hover:bg-secondary-100 text-secondary-600 disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <span className="text-sm font-semibold text-secondary-900">{monthName} {wizardCalYear}</span>
                  <button
                    type="button"
                    disabled={!canNextMonth}
                    onClick={() => {
                      if (wizardCalMonth === 11) { setWizardCalMonth(0); setWizardCalYear(y => y + 1); }
                      else setWizardCalMonth(m => m + 1);
                    }}
                    className="p-1 rounded hover:bg-secondary-100 text-secondary-600 disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>

                {/* Day headers */}
                <div className="grid grid-cols-7 mb-1">
                  {DAY_HEADERS.map(d => <div key={d} className="text-center text-xs font-medium text-secondary-400 py-1">{d}</div>)}
                </div>

                {/* Calendar grid */}
                <div className="grid grid-cols-7 gap-0.5 relative">
                  {cells.map((day, i) => {
                    if (!day) return <div key={i} />;
                    const ds = dateStr(day);
                    const inRange = isInRange(day);
                    const leaveType = getLeaveType(ds);
                    const isSelected = selectedDates.includes(ds);
                    const isTooltipOpen = wizardTooltipDate === ds;

                    return (
                      <div key={i} className="relative">
                        <button
                          type="button"
                          disabled={!inRange}
                          onClick={(e) => {
                            if (e.ctrlKey || e.metaKey) {
                              setWizardMultiSelectedDates((dates) => dates.includes(ds) ? dates.filter((date) => date !== ds) : [...dates, ds]);
                              setWizardTooltipDate(null);
                              setWizardTooltipPos(null);
                              return;
                            }
                            if (isTooltipOpen) { setWizardTooltipDate(null); setWizardTooltipPos(null); }
                            else {
                              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                              setWizardTooltipPos({ x: rect.left, y: rect.bottom + 6 });
                              setWizardTooltipDate(ds);
                            }
                          }}
                          className={`w-full aspect-square flex items-center justify-center text-xs rounded-full transition-colors
                            ${!inRange ? 'text-secondary-200 cursor-not-allowed' :
                              wizardMultiSelectedDates.includes(ds) ? 'bg-primary-600 text-white font-semibold ring-2 ring-primary-300' :
                              (shiftChangedDates[emp.employeeCode] ?? []).some(sc => sc.date === ds) ? 'bg-orange-500 text-white font-semibold' :
                              isSelected ? `${leaveDotClass(leaveType ?? '', empLeaves.find(l => l.date === ds)?.duration === 'half_day')} text-white font-semibold` :
                              'hover:bg-secondary-100 text-secondary-800'}`}
                          title={(shiftChangedDates[emp.employeeCode] ?? []).some(sc => sc.date === ds) ? 'Shift Changed' : leaveType ?? undefined}
                        >
                          {day}
                        </button>
                        {/* Tooltip popover */}
                        {isTooltipOpen && wizardTooltipPos && (
                          <>
                          <div data-popup-root className="fixed z-[100] bg-white border border-secondary-200 rounded-lg shadow-lg p-2 w-48"
                              style={{ top: wizardTooltipPos.y, left: Math.min(wizardTooltipPos.x, window.innerWidth - 200) }}>
                            {isSelected && (
                              <button
                                type="button"
                                onClick={() => {
                                  removeWizardLeaveDate(emp, ds);
                                  setWizardTooltipDate(null); setWizardTooltipPos(null);
                                }}
                                className="w-full text-left px-2 py-1.5 text-sm rounded text-red-600 hover:bg-red-50 transition-colors mb-1 border-b border-secondary-100 pb-1"
                              >
                                Remove
                              </button>
                            )}
                            {canAddLeave && (
                              <WizardLeaveOptionMenu availabilityByType={getWizardPickerAvailability(emp, ds)}
                                current={(() => { const l = empLeaves.find(l => l.date === ds); return l ? { reason: l.type, duration: l.duration, halfDayPeriod: l.halfDayPeriod } : null; })()}
                                onSelect={(selection) => {
                                selectWizardLeaveDate(emp, ds, selection);
                                setWizardTooltipDate(null); setWizardTooltipPos(null);
                              }} />
                            )}
                            {canEditShiftAssignment && (
                              <button
                                type="button"
                                onClick={() => {
                                  setChangeShiftDate(ds);
                                  setWizardTooltipDate(null); setWizardTooltipPos(null);
                                  setChangeShiftModalOpen(true);
                                }}
                                className="w-full text-left px-2 py-1.5 text-sm rounded text-orange-600 hover:bg-orange-50 transition-colors mt-1 border-t border-secondary-100 pt-1"
                              >
                                Change Shift
                              </button>
                            )}
                          </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>

                {wizardMultiSelectedDates.length > 0 && !isCtrlPressed && (
                  <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-3">
                    <p className="text-sm font-medium text-blue-900 mb-2">Apply one leave type to {wizardMultiSelectedDates.length} selected date{wizardMultiSelectedDates.length === 1 ? '' : 's'}</p>
                    <div className="flex flex-wrap gap-2">
                      {canAddLeave && (
                        <WizardLeaveOptionMenu availabilityByType={wizardMultiSelectedDates[0] ? getWizardPickerAvailability(emp, wizardMultiSelectedDates[0]) : {}} onSelect={(selection) => selectWizardLeaveDates(emp, wizardMultiSelectedDates, selection)} />
                      )}
                      <button
                        type="button"
                        onClick={() => setWizardMultiSelectedDates([])}
                        className="px-2.5 py-1.5 text-xs font-medium text-secondary-600 hover:bg-white rounded-full transition-colors"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                )}
                <div className="mt-3">
                  <LeaveTypeLegend reasons={empLeaves.map((l) => l.type)}>
                    {(shiftChangedDates[emp.employeeCode] ?? []).length > 0 && (
                      <span className="flex items-center gap-1 text-xs text-secondary-600"><span className="w-2.5 h-2.5 rounded-full bg-orange-500" />Shift Changed</span>
                    )}
                  </LeaveTypeLegend>
                </div>
                {wizardLeaveLimitErrors.length > 0 && (
                  <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                    <p className="text-sm font-medium text-red-700 mb-1">Leave limit check failed</p>
                    <ul className="list-disc pl-5 space-y-1 text-xs text-red-700">
                      {wizardLeaveLimitErrors.map((message) => <li key={message} className="whitespace-pre-line"><LeaveLimitFailureMessage message={message} /></li>)}
                    </ul>
                  </div>
                )}
              </div>

              <div className="p-4 border-t border-secondary-200 flex gap-3">
                {wizardEmpIndex > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const prev = wizardEmployees[wizardEmpIndex - 1];
                      if (prev?.fromDate) {
                        const d = new Date(prev.fromDate);
                        setWizardCalYear(d.getFullYear());
                        setWizardCalMonth(d.getMonth());
                      }
                      setWizardEmpIndex(i => i - 1);
                      setWizardLeaveLimitErrors([]);
                      setWizardMultiSelectedDates([]);
                      setWizardTooltipDate(null); setWizardTooltipPos(null);
                    }}
                    className="flex-1 h-10 text-sm font-medium text-secondary-700 border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
                  >
                    Back
                  </button>
                )}
                {wizardEmpIndex > 0 && (
                  <select
                    defaultValue=""
                    onChange={(e) => {
                      const source = wizardEmployees.find((employee) => employee.employeeCode === e.target.value);
                      if (!source) return;
                      const copiedLeaves = (wizardEmpLeaves[source.employeeCode] ?? []).map((leave) => ({ ...leave }));
                      if (!validateWizardEmployeeSelection(emp, copiedLeaves)) return;
                      setWizardEmpLeaves((prev) => ({ ...prev, [emp.employeeCode]: copiedLeaves }));
                      setWizardMultiSelectedDates([]);
                      e.currentTarget.value = '';
                    }}
                    className="flex-1 min-w-0 h-10 px-3 text-center text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500"
                    aria-label="Copy leaves from a previous employee"
                  >
                    <option value="">Copy</option>
                    {wizardEmployees.slice(0, wizardEmpIndex).map((employee) => (
                      <option key={employee.employeeCode} value={employee.employeeCode}>{employee.employeeName}</option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setWizardTooltipDate(null); setWizardTooltipPos(null);
                    if (wizardEmpIndex < wizardEmployees.length - 1) {
                      const next = wizardEmployees[wizardEmpIndex + 1];
                      if (next?.fromDate) {
                        const d = new Date(next.fromDate);
                        setWizardCalYear(d.getFullYear());
                        setWizardCalMonth(d.getMonth());
                      }
                      setWizardEmpIndex(i => i + 1);
                      setWizardLeaveLimitErrors([]);
                      setWizardMultiSelectedDates([]);
                    } else {
                      setWizardShowConfirm(true);
                    }
                  }}
                  className="flex-1 h-10 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors"
                >
                  {wizardEmpIndex < wizardEmployees.length - 1 ? 'Next Employee' : 'Review'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Change Shift Modal */}
      {changeShiftModalOpen && changeShiftDate && (() => {
        const emp = wizardEmployees[wizardEmpIndex];
        if (!emp) return null;
        const uniqueSlots: { id: string; startTime: string; endTime: string }[] = [];
        const seen = new Set<string>();
        slots.forEach(s => {
          const key = `${s.startTime}|${s.endTime}`;
          if (!seen.has(key)) { seen.add(key); uniqueSlots.push({ id: s.key, startTime: s.startTime, endTime: s.endTime }); }
        });
        return (
          <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-4">
            <div className="bg-white rounded-xl shadow-xl w-full max-w-sm max-h-[80vh] flex flex-col">
              <div className="flex items-center justify-between p-4 border-b border-secondary-200">
                <div>
                  <h2 className="text-base font-semibold text-secondary-900">Change Shift</h2>
                  <p className="text-xs text-secondary-500 mt-0.5">
                    {new Date(changeShiftDate + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })} &bull; {emp.employeeName}
                  </p>
                </div>
                <button onClick={() => { setChangeShiftModalOpen(false); setChangeShiftDate(null); }} className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"><X size={20} /></button>
              </div>
              <div className="flex-1 overflow-y-auto p-4">
                <p className="text-sm text-secondary-600 mb-3">Select a shift to apply for this day only:</p>
                {uniqueSlots.length === 0 ? (
                  <p className="text-sm text-secondary-400 text-center py-4">No shifts available.</p>
                ) : (
                  <div className="space-y-2">
                    {uniqueSlots.map((t, i) => {
                      const label = `${formatTime12(t.startTime)} — ${formatTime12(t.endTime)}`;
                      return (
                        <button
                          key={i}
                          type="button"
                          disabled={isSavingShiftOverride}
                          onClick={async () => {
                            if (!changeShiftDate) return;
                            setIsSavingShiftOverride(true);
                            try {
                              const employeeRecord = allEmployees.find((candidate) => candidate.employeeCode === emp.employeeCode);
                              const sourceSlot = slots.find((slot) => slot.employees.some((assignment) =>
                                assignment.employeeCode === emp.employeeCode
                                && (!assignment.fromDate || assignment.fromDate <= changeShiftDate)
                                && (!assignment.toDate || assignment.toDate >= changeShiftDate)));
                              const sourceAssignment = sourceSlot?.employees.find((assignment) =>
                                assignment.employeeCode === emp.employeeCode
                                && (!assignment.fromDate || assignment.fromDate <= changeShiftDate)
                                && (!assignment.toDate || assignment.toDate >= changeShiftDate));
                              if (!employeeRecord || !sourceSlot || !sourceAssignment?.assignmentId) throw new Error('Current shift assignment not found.');
                              await shiftAssignmentsService.changeExistingAssignmentForDate({
                                employeeId: employeeRecord.id,
                                shiftId: sourceSlot.key,
                                assignmentId: sourceAssignment.assignmentId,
                                fromDate: sourceAssignment.fromDate,
                                toDate: sourceAssignment.toDate,
                              }, t.id, changeShiftDate);

                              setShiftChangedDates(prev => ({
                                ...prev,
                                [emp.employeeCode]: [...(prev[emp.employeeCode] ?? []), { date: changeShiftDate, startTime: t.startTime, endTime: t.endTime }]
                              }));
                              setChangeShiftModalOpen(false);
                              setChangeShiftDate(null);
                              showToast('success', 'Shift updated');
                            } catch (err) {
                              console.error('Error changing shift:', err);
                              showToast('error', 'Failed to change shift. Please try again.');
                            } finally {
                              setIsSavingShiftOverride(false);
                            }
                          }}
                          className="w-full flex items-center justify-between px-4 py-3 text-left rounded-lg border border-secondary-200 hover:border-primary-400 hover:bg-primary-50 transition-colors disabled:opacity-50"
                        >
                          <div className="flex items-center gap-3">
                            <Clock size={16} className="text-primary-600" />
                            <span className="text-sm font-medium text-secondary-900">{label}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
