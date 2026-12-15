import React, { useState, useEffect } from 'react';
import { Building, X, Plus, Pencil, Trash2, Eye, User } from 'lucide-react';
import { useAuthContext } from '@/contexts/AuthContext';
import { usePermissions, useRole } from '@/permissions';
import { MultiSelectDropdown, RedSpinner, useToast } from '@/components/common';
import {
  getFirestore,
  collection,
  addDoc,
  getDocs,
  query,
  where,
  orderBy,
  serverTimestamp,
  updateDoc,
  deleteDoc,
  doc,
  writeBatch,
} from 'firebase/firestore';
import { assignEmployeeBranch } from '@/services/firestore/branchTransferService';
import { initialBranchStartDate } from '@/utils/branchHistory';

interface Branch {
  id: string;
  name: string;
  managerId?: string;
  managerName?: string;
  employeeIds?: string[];
  shiftIds?: string[];
  deviceIds?: string[];
}

interface Manager {
  id: string;
  name: string;
}

interface Employee {
  id: string;
  employeeCode?: string;
  employeeName?: string;
  employmentStatus?: string;
  workLocation?: string;
  dateOfJoining?: string;
}

interface Shift {
  id: string;
  key: string;
  startTime: string;
  endTime: string;
}

export const BranchesPage: React.FC = () => {
  const { showToast } = useToast();
  const { currentUser, userData } = useAuthContext();
  const { isBranchManager } = useRole();
  const { hasPermission } = usePermissions();
  const canAdd = hasPermission('masters', 'branches', 'add');
  const canEdit = hasPermission('masters', 'branches', 'edit');
  const canDelete = hasPermission('masters', 'branches', 'delete');
  const [branches, setBranches] = useState<Branch[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState('');
  const [managerId, setManagerId] = useState('');
  const [managers, setManagers] = useState<Manager[]>([]);
  const [saving, setSaving] = useState(false);
  const [editingBranch, setEditingBranch] = useState<Branch | null>(null);
  const [viewingBranch, setViewingBranch] = useState<Branch | null>(null);
  const [branchToDelete, setBranchToDelete] = useState<Branch | null>(null);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeesLoading, setEmployeesLoading] = useState(true);
  const [selectedEmployeeIds, setSelectedEmployeeIds] = useState<string[]>([]);
  const [showEmployeeList, setShowEmployeeList] = useState(false);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [shiftsLoading, setShiftsLoading] = useState(true);
  const [selectedShiftIds, setSelectedShiftIds] = useState<string[]>([]);
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>([]);
  const [deviceIdInput, setDeviceIdInput] = useState('');

  const fetchBranches = async () => {
    if (!currentUser) return;
    setLoading(true);
    try {
      const db = getFirestore();
      const snapshot = await getDocs(collection(db, 'branches'));
      const data: Branch[] = [];
      snapshot.forEach((d) => data.push({ id: d.id, ...(d.data() as Omit<Branch, 'id'>) }));
      setBranches(data);
    } catch (e) {
      console.error('Error fetching branches:', e);
    } finally {
      setLoading(false);
    }
  };

  const fetchManagers = async () => {
    if (!currentUser) return;
    try {
      const db = getFirestore();
      const q = query(collection(db, 'users'), where('roleId', '==', 'branch-manager'), orderBy('name'));
      const snapshot = await getDocs(q);
      const data: Manager[] = [];
      snapshot.forEach((d) => {
        const managerData = d.data();
        data.push({ id: d.id, name: managerData.name || 'Unnamed' });
      });
      setManagers(data);
    } catch (e) {
      console.error('Error fetching managers:', e);
    }
  };

  const fetchEmployees = async () => {
    if (!currentUser) return;
    setEmployeesLoading(true);
    try {
      const db = getFirestore();
      const snapshot = await getDocs(collection(db, 'employees'));
      const data: Employee[] = [];
      snapshot.forEach((d) => {
        const employeeData = d.data();
        const employeeCode = employeeData.employeeCode?.toLowerCase() || '';
        const employmentStatus = employeeData.employmentStatus?.toLowerCase() || '';
        
        // Skip inactive employees and those with employee code starting with "del"
        if (employmentStatus === 'inactive' || employeeCode.startsWith('del')) {
          return;
        }
        
        data.push({ 
          id: d.id, 
          employeeCode: employeeData.employeeCode, 
          employeeName: employeeData.employeeName,
          employmentStatus: employeeData.employmentStatus,
          workLocation: employeeData.workLocation || '',
          dateOfJoining: employeeData.dateOfJoining || '',
        });
      });
      setEmployees(data);
    } catch (e) {
      console.error('Error fetching employees:', e);
    } finally {
      setEmployeesLoading(false);
    }
  };

  const fetchShifts = async () => {
    if (!currentUser) return;
    setShiftsLoading(true);
    try {
      const db = getFirestore();
      let allowedShiftIds: string[] | null = null;
      
      // If user is Branch Manager, fetch the branch(es) they manage
      if (isBranchManager && currentUser) {
        try {
          const branchQuery = query(collection(db, 'branches'), where('managerId', '==', currentUser.uid));
          const branchSnapshot = await getDocs(branchQuery);
          if (!branchSnapshot.empty) {
            const branchData = branchSnapshot.docs[0].data();
            allowedShiftIds = branchData.shiftIds || [];
          } else {
            allowedShiftIds = [];
          }
        } catch (err) {
          console.error('Error fetching branch shifts:', err);
        }
      }

      const snapshot = await getDocs(collection(db, 'shifts'));
      const data: Shift[] = [];
      snapshot.forEach((d) => {
        // Filter by branch if allowedShiftIds is set
        if (allowedShiftIds && !allowedShiftIds.includes(d.id)) {
          return;
        }
        
        const shiftData = d.data();
        data.push({ 
          id: d.id, 
          key: shiftData.key || '',
          startTime: shiftData.startTime || '',
          endTime: shiftData.endTime || ''
        });
      });
      setShifts(data);
    } catch (e) {
      console.error('Error fetching shifts:', e);
    } finally {
      setShiftsLoading(false);
    }
  };

  // One-time migration: copy device IDs from the legacy `devices` collection
  // into `branch.deviceIds` by matching device.location to branch.name.
  // Idempotent — existing IDs are never duplicated.
  const migrateDevices = async () => {
    if (!currentUser) return;
    try {
      const db = getFirestore();
      const [devicesSnapshot, branchesSnapshot] = await Promise.all([
        getDocs(collection(db, 'devices')),
        getDocs(collection(db, 'branches')),
      ]);
      if (devicesSnapshot.empty) return;

      const branchByName = new Map<string, { id: string; deviceIds: string[] }>();
      branchesSnapshot.forEach((d) => {
        const data = d.data();
        const key = (data.name || '').trim().toLowerCase();
        if (key) branchByName.set(key, { id: d.id, deviceIds: [...(data.deviceIds || [])] });
      });

      const changedBranches = new Map<string, string[]>();
      for (const deviceDoc of devicesSnapshot.docs) {
        const device = deviceDoc.data();
        const deviceId = String(device.deviceId ?? '').trim();
        if (!deviceId) continue;
        const branch = branchByName.get((device.location || '').trim().toLowerCase());
        if (!branch) {
          console.warn(`Device "${deviceId}" at "${device.location}" matches no branch — skipped`);
          continue;
        }
        if (!branch.deviceIds.includes(deviceId)) {
          branch.deviceIds.push(deviceId);
          changedBranches.set(branch.id, branch.deviceIds);
        }
      }
      if (changedBranches.size > 0) {
        const batch = writeBatch(db);
        changedBranches.forEach((deviceIds, branchId) => {
          batch.update(doc(db, 'branches', branchId), { deviceIds });
        });
        await batch.commit();
      }
    } catch (e) {
      console.error('Error migrating devices:', e);
    }
  };

  useEffect(() => {
    migrateDevices().then(fetchBranches);
    fetchManagers();
    fetchEmployees();
    fetchShifts();
  }, [currentUser, userData]);

  const closeModal = () => {
    setModalOpen(false);
    setName('');
    setManagerId('');
    setSelectedEmployeeIds([]);
    setSelectedShiftIds([]);
    setSelectedDeviceIds([]);
    setDeviceIdInput('');
    setEditingBranch(null);
  };

  const openAddModal = () => {
    setEditingBranch(null);
    setName('');
    setManagerId('');
    setSelectedEmployeeIds([]);
    setSelectedShiftIds([]);
    setSelectedDeviceIds([]);
    setDeviceIdInput('');
    setModalOpen(true);
  };

  const openEditModal = (branch: Branch) => {
    setEditingBranch(branch);
    setName(branch.name || '');
    setManagerId(branch.managerId || '');
    setSelectedEmployeeIds(branch.employeeIds || []);
    setSelectedShiftIds(branch.shiftIds || []);
    setSelectedDeviceIds(branch.deviceIds || []);
    setDeviceIdInput('');
    setModalOpen(true);
  };

  const addDeviceId = () => {
    const id = deviceIdInput.trim();
    if (!id || selectedDeviceIds.includes(id)) return;
    setSelectedDeviceIds([...selectedDeviceIds, id]);
    setDeviceIdInput('');
  };

  const openViewModal = (branch: Branch) => {
    setViewingBranch(branch);
  };

  const selectedManager = managers.find((m) => m.id === managerId);

  const handleSave = async () => {
    if (!currentUser || !name.trim()) return;
    setSaving(true);
    try {
      const db = getFirestore();
      const branchName = name.trim();
      const existingMemberIds = editingBranch?.employeeIds || [];
      const payload = {
        name: branchName,
        managerId: managerId || '',
        managerName: selectedManager?.name || '',
        shiftIds: selectedShiftIds,
        deviceIds: selectedDeviceIds,
      };
      
      let branchId: string;
      if (editingBranch) {
        branchId = editingBranch.id;
        await updateDoc(doc(db, 'branches', branchId), payload);
      } else {
        const docRef = await addDoc(collection(db, 'branches'), {
          ...payload,
          employeeIds: [],
          createdAt: serverTimestamp(),
        });
        branchId = docRef.id;
      }

      // Keep existing members' workLocation in step with a renamed branch.
      if (existingMemberIds.length > 0 && editingBranch?.name !== branchName) {
        const batch = writeBatch(db);
        existingMemberIds.forEach((employeeId) => {
          batch.update(doc(db, 'employees', employeeId), { workLocation: branchName });
        });
        await batch.commit();
      }

      // Newly added employees have no branch yet (others must be transferred
      // from the employee page), so record their first stint.
      const addedEmployees = employees.filter((e) => selectedEmployeeIds.includes(e.id) && !existingMemberIds.includes(e.id));
      for (const employee of addedEmployees) {
        await assignEmployeeBranch({
          employeeId: employee.id,
          toBranchId: branchId,
          effectiveDate: initialBranchStartDate(employee.dateOfJoining),
        });
      }

      closeModal();
      fetchBranches();
      showToast('success', 'Branch saved successfully');
    } catch (e) {
      console.error('Error saving branch:', e);
      showToast('error', 'Failed to save branch. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteClick = (branch: Branch) => {
    setBranchToDelete(branch);
    setDeleteModalOpen(true);
  };

  const handleConfirmDelete = async () => {
    if (!currentUser || !branchToDelete) return;
    try {
      const db = getFirestore();
      await deleteDoc(doc(db, 'branches', branchToDelete.id));
      setDeleteModalOpen(false);
      setBranchToDelete(null);
      fetchBranches();
      showToast('success', 'Branch deleted');
    } catch (e) {
      console.error('Error deleting branch:', e);
      showToast('error', 'Failed to delete branch. Please try again.');
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between py-4 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold text-secondary-900">Branches</h1>
        </div>
        {canAdd && (
          <button
            onClick={openAddModal}
            className="flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors"
          >
            <Plus size={18} />
            Add Branch
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto py-6">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <RedSpinner />
          </div>
        ) : branches.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <div className="w-20 h-20 rounded-full bg-cyan-100 flex items-center justify-center mb-4">
              <Building className="w-10 h-10 text-cyan-600" />
            </div>
            <h3 className="text-lg font-medium text-secondary-900 mb-2">No branches yet</h3>
            <p className="text-sm text-secondary-500 max-w-sm">Add branches to organize employees by office location.</p>
          </div>
        ) : (
          <div className="grid gap-4 grid-cols-[repeat(auto-fit,minmax(260px,1fr))]">
            {branches.map((branch) => (
              <div
                key={branch.id}
                className="card p-5 hover:shadow-md transition-shadow flex flex-col justify-between min-w-[260px]"
              >
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-full bg-cyan-100 flex items-center justify-center">
                    <Building className="w-6 h-6 text-cyan-600" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-semibold text-secondary-900 truncate">{branch.name}</h3>
                    {branch.managerName && (
                      <p className="text-xs text-secondary-500 truncate flex items-center gap-1 mt-0.5">
                        <User size={12} />
                        {branch.managerName}
                      </p>
                    )}
                    {branch.employeeIds && branch.employeeIds.length > 0 && (
                      <p className="text-xs text-secondary-500 truncate mt-0.5">
                        {branch.employeeIds.length} employee{branch.employeeIds.length !== 1 ? 's' : ''}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex justify-end gap-1 mt-4">
                  <button
                    onClick={() => openViewModal(branch)}
                    className="p-1.5 rounded-lg text-secondary-500 hover:text-cyan-600 hover:bg-cyan-50 transition-colors"
                    aria-label="View"
                  >
                    <Eye size={16} />
                  </button>
                  {canEdit && (
                    <button
                      onClick={() => openEditModal(branch)}
                      className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-700 hover:bg-secondary-100 transition-colors"
                      aria-label="Edit"
                    >
                      <Pencil size={16} />
                    </button>
                  )}
                  {canDelete && (
                    <button
                      onClick={() => handleDeleteClick(branch)}
                      className="p-1.5 rounded-lg text-secondary-500 hover:text-red-600 hover:bg-red-50 transition-colors"
                      aria-label="Delete"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {modalOpen && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={closeModal}
        >
          <div
            className="bg-white rounded-xl max-w-md w-full overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-secondary-200">
              <h2 className="text-base font-semibold text-secondary-900">
                {editingBranch ? 'Edit Branch' : 'Add Branch'}
              </h2>
              <button
                onClick={closeModal}
                className="p-1.5 rounded-lg hover:bg-secondary-100 transition-colors"
              >
                <X size={18} className="text-secondary-500" />
              </button>
            </div>
            <div className="p-4 space-y-4">
              <div>
                <label className="block text-sm font-medium text-secondary-700 mb-1">
                  Branch Name <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Enter branch name"
                  className="w-full px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-secondary-700 mb-1">Branch Manager</label>
                <select
                  value={managerId}
                  onChange={(e) => setManagerId(e.target.value)}
                  className="w-full px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white"
                >
                  <option value="">Select a manager</option>
                  {managers.map((manager) => (
                    <option key={manager.id} value={manager.id}>
                      {manager.name}
                    </option>
                  ))}
                </select>
              </div>
              <MultiSelectDropdown
                items={employees.map((e) => {
                  const isMember = (editingBranch?.employeeIds || []).includes(e.id);
                  const otherBranch = isMember ? undefined : branches.find((b) => b.id !== editingBranch?.id && (b.employeeIds || []).includes(e.id))?.name
                    || (e.workLocation && e.workLocation !== editingBranch?.name ? e.workLocation : undefined);
                  const hint = isMember ? 'Transfer from the employee page to move' : otherBranch ? `In ${otherBranch} · transfer from the employee page` : '';
                  return {
                    id: e.id,
                    name: e.employeeName || 'Unnamed',
                    subtitle: [e.employeeCode, hint].filter(Boolean).join(' · '),
                    disabled: Boolean(hint),
                  };
                })}
                selectedIds={selectedEmployeeIds}
                onChange={setSelectedEmployeeIds}
                label="Employees"
                placeholder="Select employees"
                disabled={employeesLoading}
                searchPlaceholder="Search by name or ID..."
                emptyText="No employees found"
                itemLabel="employee"
              />
              <MultiSelectDropdown
                items={shifts.map(s => ({ id: s.id, name: `${s.startTime} - ${s.endTime}`, subtitle: '' }))}
                selectedIds={selectedShiftIds}
                onChange={setSelectedShiftIds}
                label="Shifts"
                placeholder="Select shifts"
                disabled={shiftsLoading}
                searchPlaceholder="Search shifts..."
                emptyText="No shifts found"
                itemLabel="shift"
                showSearch={false}
              />
              <div>
                <label className="block text-sm font-medium text-secondary-700 mb-1">Device IDs</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={deviceIdInput}
                    onChange={(e) => setDeviceIdInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addDeviceId();
                      }
                    }}
                    placeholder="Enter device ID"
                    className="flex-1 px-3 py-2 border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                  />
                  <button
                    type="button"
                    onClick={addDeviceId}
                    disabled={!deviceIdInput.trim()}
                    className="px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors disabled:opacity-50"
                  >
                    Add
                  </button>
                </div>
                {selectedDeviceIds.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {selectedDeviceIds.map((id) => (
                      <span
                        key={id}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-secondary-700 bg-secondary-100 rounded-md"
                      >
                        {id}
                        <button
                          type="button"
                          onClick={() => setSelectedDeviceIds(selectedDeviceIds.filter((d) => d !== id))}
                          className="text-secondary-500 hover:text-red-600"
                          aria-label={`Remove device ${id}`}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  onClick={closeModal}
                  className="flex-1 px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
                >
                  Cancel
                </button>
                {(editingBranch ? canEdit : canAdd) && (
                  <button
                    onClick={handleSave}
                    disabled={saving || !name.trim()}
                    className="flex-1 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-70"
                  >
                    {saving ? 'Saving...' : editingBranch ? 'Update' : 'Save'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {viewingBranch && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => setViewingBranch(null)}
        >
          <div
            className="bg-white rounded-xl max-w-md w-full overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-secondary-200">
              <h2 className="text-base font-semibold text-secondary-900">Branch Details</h2>
              <button
                onClick={() => setViewingBranch(null)}
                className="p-1.5 rounded-lg hover:bg-secondary-100 transition-colors"
              >
                <X size={18} className="text-secondary-500" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-secondary-500 mb-0.5">Branch Name</label>
                <p className="text-sm font-medium text-secondary-900">{viewingBranch.name || 'Unknown'}</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary-500 mb-0.5">Branch Manager</label>
                <p className="text-sm text-secondary-800">
                  {viewingBranch.managerName?.trim() ? viewingBranch.managerName.trim() : '—'}
                </p>
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary-500 mb-0.5">Device IDs</label>
                <p className="text-sm text-secondary-800">
                  {viewingBranch.deviceIds?.length ? viewingBranch.deviceIds.join(', ') : '—'}
                </p>
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary-500 mb-0.5">Employees</label>
                {viewingBranch.employeeIds?.length ? (
                  <button
                    onClick={() => setShowEmployeeList(!showEmployeeList)}
                    className="text-sm text-cyan-600 hover:text-cyan-700 font-medium cursor-pointer"
                  >
                    {viewingBranch.employeeIds.length} assigned
                  </button>
                ) : (
                  <p className="text-sm text-secondary-800">—</p>
                )}
              </div>
              {showEmployeeList && viewingBranch.employeeIds && (
                <div className="mt-2 pt-2 border-t border-secondary-200">
                  <div className="max-h-48 overflow-y-auto space-y-1">
                    {employees
                      .filter((e) => viewingBranch.employeeIds?.includes(e.id))
                      .map((employee) => (
                        <div key={employee.id} className="text-sm text-secondary-700 py-1">
                          <span className="font-medium">{employee.employeeName || 'Unnamed'}</span>
                          {employee.employeeCode && (
                            <span className="text-secondary-500 ml-2">({employee.employeeCode})</span>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {deleteModalOpen && branchToDelete && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => setDeleteModalOpen(false)}
        >
          <div
            className="bg-white rounded-xl max-w-md w-full overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-secondary-200">
              <h2 className="text-base font-semibold text-secondary-900">Delete Branch</h2>
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="p-1.5 rounded-lg hover:bg-secondary-100 transition-colors"
              >
                <X size={18} className="text-secondary-500" />
              </button>
            </div>
            <div className="p-4">
              <p className="text-sm text-secondary-700 mb-4">
                Are you sure you want to delete{' '}
                <span className="font-medium">{branchToDelete.name}</span>?
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => setDeleteModalOpen(false)}
                  className="flex-1 px-4 py-2 text-sm font-medium text-secondary-700 bg-white border border-secondary-300 rounded-lg hover:bg-secondary-50 transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmDelete}
                  className="flex-1 px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors"
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
