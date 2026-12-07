import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Download, Eye } from 'lucide-react';
import { collection, getDocs, getFirestore, query, where } from 'firebase/firestore';
import {
  exportAttendanceRegister,
  exportAttendanceReport,
  exportDailyAttendanceRecords,
  exportEmployeeMaster,
  exportShiftReport,
} from '@/utils/attendanceExport';
import { useAuthContext } from '@/contexts/AuthContext';
import { useRole, usePermissions } from '@/permissions';

export const ReportsPage: React.FC = () => {
  const navigate = useNavigate();
  const { currentUser, userData } = useAuthContext();
  const { isBranchManager } = useRole();
  const { hasPermission: checkPermission } = usePermissions();
  const canViewMonthlyReport = checkPermission('reports', 'monthlyReport', 'view');
  const canExportMonthlyReport = checkPermission('reports', 'monthlyReport', 'export');
  const canViewDailyReport = checkPermission('reports', 'dailyReport', 'view');
  const canExportDailyReport = checkPermission('reports', 'dailyReport', 'export');
  const canViewAttendanceRegister = checkPermission('reports', 'attendanceRegister', 'view');
  const canExportAttendanceRegister = checkPermission('reports', 'attendanceRegister', 'export');
  const canViewShiftReport = checkPermission('reports', 'shiftReport', 'view');
  const canExportShiftReport = checkPermission('reports', 'shiftReport', 'export');
  const canViewEmployeeMaster = checkPermission('reports', 'employeeMasterReport', 'view');
  const canExportEmployeeMaster = checkPermission('reports', 'employeeMasterReport', 'export');
  const [monthlyFromDate, setMonthlyFromDate] = useState('');
  const [monthlyToDate, setMonthlyToDate] = useState('');
  const [monthlyLocation, setMonthlyLocation] = useState('');
  const [dailyFromDate, setDailyFromDate] = useState('');
  const [dailyToDate, setDailyToDate] = useState('');
  const [dailyLocation, setDailyLocation] = useState('');
  const [registerFromDate, setRegisterFromDate] = useState('');
  const [registerToDate, setRegisterToDate] = useState('');
  const [registerLocation, setRegisterLocation] = useState('');
  const [shiftFromDate, setShiftFromDate] = useState('');
  const [shiftToDate, setShiftToDate] = useState('');
  const [shiftLocation, setShiftLocation] = useState('');
  const [employeeMasterLocation, setEmployeeMasterLocation] = useState('');
  const [employeeMasterStatus, setEmployeeMasterStatus] = useState('Active');
  const [exporting, setExporting] = useState(false);
  const [exportingDaily, setExportingDaily] = useState(false);
  const [exportingRegister, setExportingRegister] = useState(false);
  const [exportingShift, setExportingShift] = useState(false);
  const [exportingEmployeeMaster, setExportingEmployeeMaster] = useState(false);
  const [branchOptions, setBranchOptions] = useState<string[]>([]);
  const [managerBranchName, setManagerBranchName] = useState<string | null>(null);

  useEffect(() => {
    const resolveBranches = async () => {
      const db = getFirestore();
      if (isBranchManager && currentUser) {
        try {
          const branchQuery = query(collection(db, 'branches'), where('managerId', '==', currentUser.uid));
          const branchSnapshot = await getDocs(branchQuery);
          const branchName = branchSnapshot.empty ? '' : (branchSnapshot.docs[0].data().name || '');
          setManagerBranchName(branchName);
          setMonthlyLocation(branchName);
          setDailyLocation(branchName);
          setRegisterLocation(branchName);
          setShiftLocation(branchName);
          setEmployeeMasterLocation(branchName);
        } catch (err) {
          console.error('Error resolving manager branch:', err);
          setManagerBranchName('');
        }
      } else {
        try {
          const branchesSnapshot = await getDocs(collection(db, 'branches'));
          setBranchOptions(branchesSnapshot.docs.map((b) => b.data().name).filter(Boolean).sort());
        } catch (err) {
          console.error('Error fetching branches list:', err);
        }
      }
    };
    resolveBranches();
  }, [currentUser, userData]);

  useEffect(() => {
    const today = new Date();
    const firstDayOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const formatDate = (date: Date) => {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    };
    const from = formatDate(firstDayOfMonth);
    const to = formatDate(today);
    setMonthlyFromDate(from);
    setMonthlyToDate(to);
    setDailyFromDate(from);
    setDailyToDate(to);
    setRegisterFromDate(from);
    setRegisterToDate(to);
    setShiftFromDate(from);
    setShiftToDate(to);
  }, []);

  const handleExport = async () => {
    if (!monthlyFromDate || !monthlyToDate) return;
    setExporting(true);
    try {
      await exportAttendanceReport(monthlyFromDate, monthlyToDate, monthlyLocation);
    } finally {
      setExporting(false);
    }
  };

  const handleView = () => {
    if (!monthlyFromDate || !monthlyToDate) return;
    const params = new URLSearchParams({
      from: monthlyFromDate,
      to: monthlyToDate,
      location: monthlyLocation,
    });
    window.open(`/attendance/reports/preview/monthly?${params.toString()}`, '_blank');
  };

  const handleDailyExport = async () => {
    if (!dailyFromDate || !dailyToDate) return;
    setExportingDaily(true);
    try {
      await exportDailyAttendanceRecords(dailyFromDate, dailyToDate, dailyLocation);
    } finally {
      setExportingDaily(false);
    }
  };

  const handleDailyView = () => {
    if (!dailyFromDate || !dailyToDate) return;
    const params = new URLSearchParams({
      from: dailyFromDate,
      to: dailyToDate,
      location: dailyLocation,
    });
    window.open(`/attendance/reports/preview/daily?${params.toString()}`, '_blank');
  };

  const handleRegisterExport = async () => {
    if (!registerFromDate || !registerToDate) return;
    setExportingRegister(true);
    try {
      await exportAttendanceRegister(registerFromDate, registerToDate, registerLocation);
    } finally {
      setExportingRegister(false);
    }
  };

  const handleRegisterView = () => {
    if (!registerFromDate || !registerToDate) return;
    const params = new URLSearchParams({
      from: registerFromDate,
      to: registerToDate,
      location: registerLocation,
    });
    window.open(`/attendance/reports/preview/register?${params.toString()}`, '_blank');
  };

  const handleShiftExport = async () => {
    if (!shiftFromDate || !shiftToDate) return;
    setExportingShift(true);
    try {
      await exportShiftReport(shiftFromDate, shiftToDate, shiftLocation);
    } finally {
      setExportingShift(false);
    }
  };

  const handleShiftView = () => {
    if (!shiftFromDate || !shiftToDate) return;
    const params = new URLSearchParams({
      from: shiftFromDate,
      to: shiftToDate,
      location: shiftLocation,
    });
    window.open(`/attendance/reports/preview/shifts?${params.toString()}`, '_blank');
  };

  const handleEmployeeMasterExport = async () => {
    setExportingEmployeeMaster(true);
    try {
      await exportEmployeeMaster(employeeMasterLocation, employeeMasterStatus);
    } finally {
      setExportingEmployeeMaster(false);
    }
  };

  const handleEmployeeMasterView = () => {
    const params = new URLSearchParams({
      location: employeeMasterLocation,
      status: employeeMasterStatus,
    });
    window.open(`/attendance/reports/preview/employee-master?${params.toString()}`, '_blank');
  };

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-3 py-4">
        <button
          onClick={() => navigate('/attendance')}
          className="p-1.5 rounded-lg text-secondary-500 hover:text-secondary-900 hover:bg-secondary-100 transition-colors"
          aria-label="Go back"
        >
          <ArrowLeft size={20} />
        </button>
        <div>
          <h1 className="text-xl font-semibold text-secondary-900">Reports</h1>
          <p className="text-sm text-secondary-500">Attendance reports</p>
        </div>
      </div>
      <div className="py-6 flex-1">
        <div className="max-w-2xl space-y-6">
          {/* Monthly Work Duration */}
          {(canViewMonthlyReport || canExportMonthlyReport) && (
          <div className="card p-6">
            <h2 className="text-lg font-medium text-secondary-900 mb-2">Monthly Work Duration</h2>
            <p className="text-sm text-secondary-500 mb-4">Generate monthly work duration report.</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
              <div>
                <label htmlFor="monthlyFromDate" className="block text-sm font-medium text-secondary-700 mb-1">From Date</label>
                <input
                  id="monthlyFromDate"
                  type="date"
                  value={monthlyFromDate}
                  max={monthlyToDate || undefined}
                  onChange={(e) => { const v = e.target.value; setMonthlyFromDate(v); if (v) setMonthlyToDate((t) => (t && t < v ? '' : t)); }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label htmlFor="monthlyToDate" className="block text-sm font-medium text-secondary-700 mb-1">To Date</label>
                <input
                  id="monthlyToDate"
                  type="date"
                  value={monthlyToDate}
                  min={monthlyFromDate || undefined}
                  disabled={!monthlyFromDate}
                  onChange={(e) => setMonthlyToDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                />
              </div>
              <div>
                <label htmlFor="monthlyLocation" className="block text-sm font-medium text-secondary-700 mb-1">Branch</label>
                <select
                  id="monthlyLocation"
                  value={monthlyLocation}
                  onChange={(e) => setMonthlyLocation(e.target.value)}
                  disabled={isBranchManager}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                >
                  {isBranchManager ? (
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
            <div className="flex flex-wrap gap-3">
              {canViewMonthlyReport && (
                <button
                  onClick={handleView}
                  disabled={!monthlyFromDate || !monthlyToDate}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-pink-700 bg-pink-50 border border-pink-200 rounded-lg hover:bg-pink-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Eye size={16} />
                  View Monthly Report
                </button>
              )}
              {canExportMonthlyReport && (
                <button
                  onClick={handleExport}
                  disabled={!monthlyFromDate || !monthlyToDate || exporting}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download size={16} />
                  {exporting ? 'Exporting...' : 'Export Monthly Report'}
                </button>
              )}
            </div>
          </div>
          )}

          {/* Daily Attendance */}
          {(canViewDailyReport || canExportDailyReport) && (
          <div className="card p-6">
            <h2 className="text-lg font-medium text-secondary-900 mb-2">Daily Attendance</h2>
            <p className="text-sm text-secondary-500 mb-4">Export daily attendance records.</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
              <div>
                <label htmlFor="dailyFromDate" className="block text-sm font-medium text-secondary-700 mb-1">From Date</label>
                <input
                  id="dailyFromDate"
                  type="date"
                  value={dailyFromDate}
                  max={dailyToDate || undefined}
                  onChange={(e) => { const v = e.target.value; setDailyFromDate(v); if (v) setDailyToDate((t) => (t && t < v ? '' : t)); }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label htmlFor="dailyToDate" className="block text-sm font-medium text-secondary-700 mb-1">To Date</label>
                <input
                  id="dailyToDate"
                  type="date"
                  value={dailyToDate}
                  min={dailyFromDate || undefined}
                  disabled={!dailyFromDate}
                  onChange={(e) => setDailyToDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                />
              </div>
              <div>
                <label htmlFor="dailyLocation" className="block text-sm font-medium text-secondary-700 mb-1">Branch</label>
                <select
                  id="dailyLocation"
                  value={dailyLocation}
                  onChange={(e) => setDailyLocation(e.target.value)}
                  disabled={isBranchManager}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                >
                  {isBranchManager ? (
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
            <div className="flex flex-wrap gap-3">
              {canViewDailyReport && (
                <button
                  onClick={handleDailyView}
                  disabled={!dailyFromDate || !dailyToDate}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-pink-700 bg-pink-50 border border-pink-200 rounded-lg hover:bg-pink-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Eye size={16} />
                  View Attendance Log
                </button>
              )}
              {canExportDailyReport && (
                <button
                  onClick={handleDailyExport}
                  disabled={!dailyFromDate || !dailyToDate || exportingDaily}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download size={16} />
                  {exportingDaily ? 'Exporting...' : 'Export Attendance Log'}
                </button>
              )}
            </div>
          </div>
          )}

          {/* Attendance Register */}
          {(canViewAttendanceRegister || canExportAttendanceRegister) && (
          <div className="card p-6">
            <h2 className="text-lg font-medium text-secondary-900 mb-2">Attendance Register</h2>
            <p className="text-sm text-secondary-500 mb-4">Day-wise present / absent register with week-off and leave codes.</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
              <div>
                <label htmlFor="registerFromDate" className="block text-sm font-medium text-secondary-700 mb-1">From Date</label>
                <input
                  id="registerFromDate"
                  type="date"
                  value={registerFromDate}
                  max={registerToDate || undefined}
                  onChange={(e) => { const v = e.target.value; setRegisterFromDate(v); if (v) setRegisterToDate((t) => (t && t < v ? '' : t)); }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label htmlFor="registerToDate" className="block text-sm font-medium text-secondary-700 mb-1">To Date</label>
                <input
                  id="registerToDate"
                  type="date"
                  value={registerToDate}
                  min={registerFromDate || undefined}
                  disabled={!registerFromDate}
                  onChange={(e) => setRegisterToDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                />
              </div>
              <div>
                <label htmlFor="registerLocation" className="block text-sm font-medium text-secondary-700 mb-1">Branch</label>
                <select
                  id="registerLocation"
                  value={registerLocation}
                  onChange={(e) => setRegisterLocation(e.target.value)}
                  disabled={isBranchManager}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                >
                  {isBranchManager ? (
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
            <div className="flex flex-wrap gap-3">
              {canViewAttendanceRegister && (
                <button
                  onClick={handleRegisterView}
                  disabled={!registerFromDate || !registerToDate}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-pink-700 bg-pink-50 border border-pink-200 rounded-lg hover:bg-pink-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Eye size={16} />
                  View Register
                </button>
              )}
              {canExportAttendanceRegister && (
                <button
                  onClick={handleRegisterExport}
                  disabled={!registerFromDate || !registerToDate || exportingRegister}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download size={16} />
                  {exportingRegister ? 'Exporting...' : 'Export Register'}
                </button>
              )}
            </div>
          </div>
          )}

          {/* Shifts */}
          {(canViewShiftReport || canExportShiftReport) && (
          <div className="card p-6">
            <h2 className="text-lg font-medium text-secondary-900 mb-2">Shifts</h2>
            <p className="text-sm text-secondary-500 mb-4">Export shift assignment report.</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
              <div>
                <label htmlFor="shiftFromDate" className="block text-sm font-medium text-secondary-700 mb-1">From Date</label>
                <input
                  id="shiftFromDate"
                  type="date"
                  value={shiftFromDate}
                  max={shiftToDate || undefined}
                  onChange={(e) => { const v = e.target.value; setShiftFromDate(v); if (v) setShiftToDate((t) => (t && t < v ? '' : t)); }}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                />
              </div>
              <div>
                <label htmlFor="shiftToDate" className="block text-sm font-medium text-secondary-700 mb-1">To Date</label>
                <input
                  id="shiftToDate"
                  type="date"
                  value={shiftToDate}
                  min={shiftFromDate || undefined}
                  disabled={!shiftFromDate}
                  onChange={(e) => setShiftToDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                />
              </div>
              <div>
                <label htmlFor="shiftLocation" className="block text-sm font-medium text-secondary-700 mb-1">Branch</label>
                <select
                  id="shiftLocation"
                  value={shiftLocation}
                  onChange={(e) => setShiftLocation(e.target.value)}
                  disabled={isBranchManager}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                >
                  {isBranchManager ? (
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
            <div className="flex flex-wrap gap-3">
              {canViewShiftReport && (
                <button
                  onClick={handleShiftView}
                  disabled={!shiftFromDate || !shiftToDate}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-pink-700 bg-pink-50 border border-pink-200 rounded-lg hover:bg-pink-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Eye size={16} />
                  View Shift Report
                </button>
              )}
              {canExportShiftReport && (
                <button
                  onClick={handleShiftExport}
                  disabled={!shiftFromDate || !shiftToDate || exportingShift}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download size={16} />
                  {exportingShift ? 'Exporting...' : 'Export Shift Report'}
                </button>
              )}
            </div>
          </div>
          )}

          {/* Employee Master */}
          {(canViewEmployeeMaster || canExportEmployeeMaster) && (
          <div className="card p-6">
            <h2 className="text-lg font-medium text-secondary-900 mb-2">Employee Master</h2>
            <p className="text-sm text-secondary-500 mb-4">Export all employee details.</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
              <div>
                <label htmlFor="employeeMasterLocation" className="block text-sm font-medium text-secondary-700 mb-1">Branch</label>
                <select
                  id="employeeMasterLocation"
                  value={employeeMasterLocation}
                  onChange={(e) => setEmployeeMasterLocation(e.target.value)}
                  disabled={isBranchManager}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent disabled:bg-secondary-100 disabled:cursor-not-allowed"
                >
                  {isBranchManager ? (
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
              <div>
                <label htmlFor="employeeMasterStatus" className="block text-sm font-medium text-secondary-700 mb-1">Status</label>
                <select
                  id="employeeMasterStatus"
                  value={employeeMasterStatus}
                  onChange={(e) => setEmployeeMasterStatus(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-secondary-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                >
                  <option value="All">All</option>
                  <option value="Active">Active</option>
                  <option value="Inactive">Inactive</option>
                </select>
              </div>
            </div>
            <div className="flex flex-wrap gap-3">
              {canViewEmployeeMaster && (
                <button
                  onClick={handleEmployeeMasterView}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-pink-700 bg-pink-50 border border-pink-200 rounded-lg hover:bg-pink-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Eye size={16} />
                  View Employee Master
                </button>
              )}
              {canExportEmployeeMaster && (
                <button
                  onClick={handleEmployeeMasterExport}
                  disabled={exportingEmployeeMaster}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-primary-600 rounded-lg hover:bg-primary-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Download size={16} />
                  {exportingEmployeeMaster ? 'Exporting...' : 'Export Employee Master'}
                </button>
              )}
            </div>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
