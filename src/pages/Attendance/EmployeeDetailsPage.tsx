import React, { useState, useEffect } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Save, X, Edit } from 'lucide-react';
import { getFirestore, doc, getDoc, updateDoc, collection, getDocs, query, where } from 'firebase/firestore';
import { useAuthContext } from '@/contexts/AuthContext';
import { useRole, usePermissions } from '@/permissions';
import { RedSpinner, useToast } from '@/components/common';
import { BranchTransferDialog, type TransferBranch } from '@/components/attendance/BranchTransferDialog';
import { assignEmployeeBranch, getEmployeeBranchHistory } from '@/services/firestore/branchTransferService';
import { initialBranchStartDate, type BranchHistoryEntry } from '@/utils/branchHistory';

interface Employee {
  id: string;
  employeeCode?: string;
  employeeCodeInDevice?: string;
  employeeId?: string;
  employeeName?: string;
  designation?: string;
  subDesignation?: string;
  officialEmail?: string;
  username?: string;
  loginId?: string;
  dateOfJoining?: string;
  employmentType?: string;
  department?: string;
  grade?: string;
  group?: string;
  reportingManager?: string;
  workLocation?: string;
  probationPeriod?: string;
  confirmationDate?: string;
  employmentStatus?: string;
  resignDate?: string;
  syncedAt?: any;
}

const employmentFields: Array<{ key: keyof Employee; label: string; type?: string }> = [
  { key: 'officialEmail', label: 'Official Email', type: 'email' },
  { key: 'username', label: 'Username' },
  { key: 'loginId', label: 'Login ID' },
  { key: 'dateOfJoining', label: 'Date of Joining', type: 'date' },
  { key: 'designation', label: 'Designation' },
  { key: 'department', label: 'Department' },
  { key: 'employmentType', label: 'Employment Type' },
  { key: 'subDesignation', label: 'Sub Designation' },
  { key: 'grade', label: 'Grade' },
  { key: 'group', label: 'Group' },
  { key: 'reportingManager', label: 'Reporting Manager' },
  { key: 'workLocation', label: 'Work Location / Branch' },
  { key: 'probationPeriod', label: 'Probation Period' },
  { key: 'confirmationDate', label: 'Confirmation Date', type: 'date' },
  { key: 'employmentStatus', label: 'Employment Status' },
  { key: 'resignDate', label: 'Resign Date', type: 'date' },
];

export const EmployeeDetailsPage: React.FC = () => {
  const { showToast } = useToast();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const isEditing = searchParams.get('edit') === 'true';
  const { currentUser, userData } = useAuthContext();
  const { isBranchManager } = useRole();
  const { hasPermission: checkPermission } = usePermissions();
  const canEditEmployee = checkPermission('employees', 'employeeManagement', 'edit');

  const [employee, setEmployee] = useState<Employee | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [unauthorized, setUnauthorized] = useState(false);
  const [employmentDetails, setEmploymentDetails] = useState<Partial<Employee>>({});
  const [saving, setSaving] = useState(false);
  const [designations, setDesignations] = useState<{ name: string; subDesignations: string[] }[]>([]);
  const [departments, setDepartments] = useState<string[]>([]);
  const [branches, setBranches] = useState<TransferBranch[]>([]);
  const [employees, setEmployees] = useState<{ id: string; employeeName: string; employeeCode: string; employmentStatus?: string }[]>([]);
  const [branchHistory, setBranchHistory] = useState<BranchHistoryEntry[]>([]);
  const [transferTarget, setTransferTarget] = useState<TransferBranch | null>(null);

  const loadBranchHistory = async () => {
    if (!id) return;
    try {
      setBranchHistory(await getEmployeeBranchHistory(id));
    } catch (error) {
      console.error('Error fetching branch history:', error);
    }
  };

  const fetchEmployee = async () => {
    if (!id) return;
    setLoading(true);
    try {
      const db = getFirestore();

      // If user is Branch Manager, verify this employee belongs to their branch
      if (isBranchManager && currentUser) {
        const branchQuery = query(collection(db, 'branches'), where('managerId', '==', currentUser.uid));
        const branchSnapshot = await getDocs(branchQuery);
        const allowedEmployeeIds: string[] = branchSnapshot.empty
          ? []
          : (branchSnapshot.docs[0].data().employeeIds || []);
        if (!allowedEmployeeIds.includes(id)) {
          setUnauthorized(true);
          setLoading(false);
          return;
        }
      }

      const snapshot = await getDoc(doc(db, 'employees', id));
      if (snapshot.exists()) {
        const data = { id: snapshot.id, ...snapshot.data() } as Employee;
        setEmployee(data);
        setEmploymentDetails(data);
      } else {
        setNotFound(true);
      }
    } catch (error) {
      console.error('Error fetching employee:', error);
      setNotFound(true);
    } finally {
      setLoading(false);
    }
  };

  const fetchOptions = async () => {
    try {
      const db = getFirestore();
      const [designationsSnapshot, departmentsSnapshot, branchesSnapshot, employeesSnapshot] = await Promise.all([
        getDocs(collection(db, 'designations')),
        getDocs(collection(db, 'departments')),
        getDocs(collection(db, 'branches')),
        getDocs(collection(db, 'employees')),
      ]);
      setDesignations(
        designationsSnapshot.docs
          .map((d) => {
            const data = d.data();
            return {
              name: data.name,
              subDesignations: Array.isArray(data.subDesignations) ? data.subDesignations : [],
            };
          })
          .filter((d) => d.name)
          .sort((a, b) => a.name.localeCompare(b.name))
      );
      setDepartments(
        departmentsSnapshot.docs.map((d) => d.data().name).filter(Boolean).sort()
      );
      setBranches(
        branchesSnapshot.docs
          .map((d) => ({ id: d.id, name: d.data().name, shiftIds: d.data().shiftIds || [], deviceIds: d.data().deviceIds || [] }))
          .filter((b) => b.name)
          .sort((a, b) => a.name.localeCompare(b.name))
      );
      setEmployees(
        employeesSnapshot.docs
          .map((d) => ({
            id: d.id,
            employeeName: d.data().employeeName || '',
            employeeCode: d.data().employeeCode || '',
            employmentStatus: d.data().employmentStatus || ''
          }))
          .filter((e) => {
            const employeeCode = e.employeeCode?.toLowerCase() || '';
            const employmentStatus = e.employmentStatus?.toLowerCase() || '';
            // Filter out employees with code starting with "del" and inactive employees
            return e.employeeName && 
                   !employeeCode.startsWith('del') && 
                   employmentStatus !== 'inactive';
          })
          .sort((a, b) => a.employeeName.localeCompare(b.employeeName))
      );
    } catch (error) {
      console.error('Error fetching options:', error);
    }
  };

  useEffect(() => {
    fetchEmployee();
    fetchOptions();
    loadBranchHistory();
  }, [id, userData]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!employee || !id || unauthorized) return;
    setSaving(true);
    try {
      const db = getFirestore();
      // Branch changes go through assignEmployeeBranch so history, rosters,
      // shifts and leave stamps stay consistent; transfers between branches
      // are applied from the transfer dialog before saving.
      const updates = Object.fromEntries(
        employmentFields.filter(({ key }) => key !== 'workLocation').map(({ key }) => [key, employmentDetails[key] || ''])
      );
      await updateDoc(doc(db, 'employees', id), updates);
      setEmployee({ ...employee, ...updates });

      const firstBranch = !employee.workLocation && employmentDetails.workLocation
        ? branches.find((b) => b.name === employmentDetails.workLocation)
        : undefined;
      if (firstBranch) {
        await assignEmployeeBranch({
          employeeId: id,
          toBranchId: firstBranch.id,
          effectiveDate: initialBranchStartDate(employmentDetails.dateOfJoining),
        });
      }

      showToast('success', 'Employee updated successfully');
      navigate('/attendance/employees');
    } catch (error) {
      console.error('Error updating employee:', error);
      showToast('error', error instanceof Error && error.message ? error.message : 'Failed to update employee. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setSearchParams({});
    if (employee) setEmploymentDetails(employee);
  };

  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between py-4 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <button
            onClick={() => navigate('/attendance/employees')}
            className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"
            aria-label="Go back"
          >
            <ArrowLeft size={20} />
          </button>
          <div>
            <h1 className="text-xl font-semibold text-secondary-900">
              {isEditing ? 'Edit Employee' : 'Employee Details'}
            </h1>
            <p className="text-sm text-secondary-500">
              {employee?.employeeName || 'View employee information'}
            </p>
          </div>
        </div>
        {!isEditing && employee && canEditEmployee && (
          <button
            onClick={() => setSearchParams({ edit: 'true' })}
            className="btn-primary"
          >
            <Edit size={16} />
            Edit
          </button>
        )}
      </div>

      <div className="py-6">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <RedSpinner />
          </div>
        ) : unauthorized ? (
          <div className="text-center py-12 text-secondary-600">
            You do not have permission to view this employee.
          </div>
        ) : notFound || !employee ? (
          <div className="text-center py-12 text-secondary-600">
            Employee not found.
          </div>
        ) : isEditing ? (
          <form onSubmit={handleSave} className="max-w-2xl card p-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <label className="block text-sm font-medium text-secondary-700 mb-1">Employee Name</label>
                <p className="text-sm text-secondary-900 bg-secondary-50 px-3 py-2 rounded-lg">
                  {employee.employeeName || '—'}
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-secondary-700 mb-1">Employee Code</label>
                <p className="text-sm text-secondary-900 bg-secondary-50 px-3 py-2 rounded-lg">
                  {employee.employeeCode || '—'}
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-secondary-700 mb-1">Device Code</label>
                <p className="text-sm text-secondary-900 bg-secondary-50 px-3 py-2 rounded-lg">
                  {employee.employeeCodeInDevice || '—'}
                </p>
              </div>
              {employmentFields.map(({ key, label, type = 'text' }) => {
                const currentDesignation = designations.find(
                  (d) => d.name === employmentDetails.designation
                );
                const subDesignationOptions = currentDesignation?.subDesignations || [];

                return (
                  <div key={key}>
                    <label htmlFor={key} className="block text-sm font-medium text-secondary-700 mb-1">
                      {label}
                    </label>
                    {key === 'employmentType' || key === 'employmentStatus' || key === 'department' || key === 'designation' || key === 'workLocation' || key === 'reportingManager' ? (
                      <select
                        id={key}
                        value={employmentDetails[key] || ''}
                        onChange={(e) => {
                          const value = e.target.value;
                          if (key === 'workLocation' && employee.workLocation) {
                            // Moving from an existing branch is a dated transfer.
                            const target = branches.find((b) => b.name === value);
                            if (target && value !== employee.workLocation) setTransferTarget(target);
                          } else if (key === 'designation') {
                            setEmploymentDetails({
                              ...employmentDetails,
                              designation: value,
                              employmentType: '',
                              subDesignation: '',
                            });
                          } else {
                            setEmploymentDetails({ ...employmentDetails, [key]: value });
                          }
                        }}
                        disabled={(key === 'employmentType' && subDesignationOptions.length === 0) || (key === 'workLocation' && !checkPermission('employees', 'branchTransfer', 'edit'))}
                        className="w-full px-3 py-2 text-sm text-secondary-900 border border-secondary-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:text-secondary-400"
                      >
                        <option value="">{key === 'employmentType' && subDesignationOptions.length === 0 ? 'No options' : `Select ${label}`}</option>
                        {(
                          key === 'employmentType'
                            ? subDesignationOptions
                            : key === 'employmentStatus'
                            ? ['Active', 'Inactive']
                            : key === 'department'
                            ? departments
                            : key === 'designation'
                            ? designations.map((d) => d.name)
                            : key === 'workLocation'
                            ? branches.map((b) => b.name)
                            : key === 'reportingManager'
                            ? employees.map((e) => `${e.employeeName} (${e.employeeCode})`)
                            : []
                        ).map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={key}
                        type={type}
                        value={employmentDetails[key] || ''}
                        onChange={(e) => setEmploymentDetails({ ...employmentDetails, [key]: e.target.value })}
                        className="w-full px-3 py-2 text-sm text-secondary-900 border border-secondary-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                        placeholder={`Enter ${label.toLowerCase()}`}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            <div className="flex justify-end gap-2 mt-6">
              <button
                type="button"
                onClick={handleCancel}
                className="px-4 py-2 text-sm font-medium text-secondary-700 bg-secondary-100 rounded-lg hover:bg-secondary-200 transition-colors"
              >
                <X size={16} className="inline mr-1" />
                Cancel
              </button>
              {canEditEmployee && (
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Save size={16} className="inline mr-1" />
                  {saving ? 'Saving...' : 'Save'}
                </button>
              )}
            </div>
          </form>
        ) : (
          <div className="max-w-2xl card p-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <p className="text-sm font-medium text-secondary-500 mb-1">Employee Name</p>
                <p className="text-base text-secondary-900">{employee.employeeName || '—'}</p>
              </div>
              <div>
                <p className="text-sm font-medium text-secondary-500 mb-1">Employee Code</p>
                <p className="text-base text-secondary-900">{employee.employeeCode || '—'}</p>
              </div>
              <div>
                <p className="text-sm font-medium text-secondary-500 mb-1">Device Code</p>
                <p className="text-base text-secondary-900">{employee.employeeCodeInDevice || '—'}</p>
              </div>
              {employmentFields.map(({ key, label }) => (
                <div key={key}>
                  <p className="text-sm font-medium text-secondary-500 mb-1">{label}</p>
                  <p className="text-base text-secondary-900">{employee[key] || '—'}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {employee && !loading && !unauthorized && (
          <div className="max-w-2xl card p-6 mt-6">
            <h2 className="text-base font-semibold text-secondary-900 mb-3">Branch history</h2>
            {branchHistory.length === 0 ? (
              <p className="text-sm text-secondary-500">No branch history recorded yet.</p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-secondary-500">
                    <th className="py-1 font-medium">Branch</th>
                    <th className="py-1 font-medium">From</th>
                    <th className="py-1 font-medium">To</th>
                    <th className="py-1 font-medium">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {branchHistory.map((entry) => (
                    <tr key={entry.id} className="border-t border-secondary-100 text-secondary-900">
                      <td className="py-1.5">{branches.find((b) => b.id === entry.branchId)?.name || entry.branchName}</td>
                      <td className="py-1.5">{entry.fromDate}</td>
                      <td className="py-1.5">{entry.toDate ?? 'Present'}</td>
                      <td className="py-1.5 text-secondary-600">{entry.reason || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      {employee && transferTarget && (
        <BranchTransferDialog
          open
          employee={{ ...employee, reportingManager: employmentDetails.reportingManager }}
          fromBranch={branches.find((b) => b.name === employee.workLocation) ?? { id: '', name: employee.workLocation || '' }}
          toBranch={transferTarget}
          reportingManagerOptions={employees.map((e) => `${e.employeeName} (${e.employeeCode})`)}
          onClose={() => setTransferTarget(null)}
          onTransferred={(_result, reportingManager) => {
            const changes = { workLocation: transferTarget.name, reportingManager };
            setEmployee({ ...employee, ...changes });
            setEmploymentDetails({ ...employmentDetails, ...changes });
            setTransferTarget(null);
            loadBranchHistory();
            showToast('success', `Transferred to ${transferTarget.name}`);
          }}
        />
      )}
    </div>
  );
};
