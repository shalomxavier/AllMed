import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  getAttendanceRegisterData,
  groupByLocation,
  AttendanceRegisterData,
  AttendanceRegisterCellKind,
} from '@/utils/attendanceExport';
import { RedSpinner } from '@/components/common';

const CELL_STYLES: Record<AttendanceRegisterCellKind, React.CSSProperties> = {
  present: {},
  absent: { backgroundColor: '#DC3545', color: '#FFFFFF', fontWeight: 'bold' },
  offTaken: { backgroundColor: '#FFFF00', color: '#333333', fontWeight: 'bold' },
  offWorked: { backgroundColor: '#FFFF00', color: '#333333', fontWeight: 'bold' },
  single: { backgroundColor: '#B57EDC', color: '#FFFFFF', fontWeight: 'bold' },
  empty: { backgroundColor: '#F2F2F2' },
};

export const AttendanceRegisterPreviewPage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const fromDate = searchParams.get('from') ?? '';
  const toDate = searchParams.get('to') ?? '';
  const location = searchParams.get('location') ?? '';

  const [data, setData] = useState<AttendanceRegisterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = async () => {
      try {
        const reportData = await getAttendanceRegisterData(fromDate, toDate, location);
        setData(reportData);
      } catch (err) {
        setError('Failed to load preview.');
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [fromDate, toDate, location]);

  if (loading) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <RedSpinner />
      </div>
    );
  }

  if (error || !data || data.employees.length === 0) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <p className="text-gray-600">{error ?? 'No data available for preview.'}</p>
      </div>
    );
  }

  const titleStyle = {
    backgroundColor: '#F0F4F8',
    color: '#333333',
    fontWeight: 'bold' as const,
    fontSize: '20px',
    textAlign: 'center' as const,
    verticalAlign: 'middle' as const,
    padding: '12px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
  };

  const rangeStyle = {
    backgroundColor: '#E8F0F8',
    color: '#333333',
    fontWeight: 'bold' as const,
    fontSize: '16px',
    textAlign: 'center' as const,
    verticalAlign: 'middle' as const,
    padding: '10px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
  };

  const legendCellStyle = {
    backgroundColor: '#FFFFFF',
    color: '#333333',
    fontSize: '13px',
    textAlign: 'center' as const,
    verticalAlign: 'middle' as const,
    padding: '8px 12px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
  };

  const legendItems: { code: string; color: string; fontColor: string; text: string }[] = [
    { code: 'P', color: '#FFFFFF', fontColor: '#333333', text: 'Present' },
    { code: 'A', color: '#DC3545', fontColor: '#FFFFFF', text: 'Absent' },
    { code: '', color: '#FFFF00', fontColor: '#333333', text: 'Off taken' },
    { code: '/P', color: '#FFFF00', fontColor: '#333333', text: 'Worked on off' },
    { code: 'P', color: '#B57EDC', fontColor: '#FFFFFF', text: 'Single punch' },
  ];

  const fixedHeaderStyle = {
    backgroundColor: '#E7F3FF',
    color: '#333333',
    fontWeight: 'bold' as const,
    fontSize: '13px',
    textAlign: 'center' as const,
    verticalAlign: 'middle' as const,
    padding: '8px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
  };

  const dateHeaderStyle = (sunday: boolean) => ({
    backgroundColor: sunday ? '#FFA726' : '#E8F0F8',
    color: '#333333',
    fontWeight: 'bold' as const,
    fontSize: '13px',
    textAlign: 'center' as const,
    verticalAlign: 'middle' as const,
    padding: '6px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
  });

  const fixedCellStyle = {
    color: '#333333',
    fontSize: '13px',
    textAlign: 'left' as const,
    verticalAlign: 'middle' as const,
    padding: '8px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
  };

  const cellStyle = (kind: AttendanceRegisterCellKind): React.CSSProperties => ({
    color: '#333333',
    fontSize: '13px',
    textAlign: 'center',
    verticalAlign: 'middle',
    padding: '8px 4px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap',
    minWidth: '34px',
    ...CELL_STYLES[kind],
  });

  const totalCellStyle = {
    backgroundColor: '#E8F0F8',
    color: '#333333',
    fontWeight: 'bold' as const,
    fontSize: '13px',
    textAlign: 'center' as const,
    verticalAlign: 'middle' as const,
    padding: '8px 4px',
    border: '1px solid #CCCCCC',
    whiteSpace: 'nowrap' as const,
    minWidth: '34px',
  };

  const dayColumnCount = 3 + data.dateLabels.length + 4;

  return (
    <div className="min-h-screen bg-white p-1">
      <style>{`
        @media print {
          .preview-container {
            padding: 0;
          }
        }
        .preview-scroll {
          overflow-x: auto;
          width: 100%;
          scrollbar-width: thin;
          scrollbar-color: #888 #f1f1f1;
        }
        .preview-scroll::-webkit-scrollbar {
          height: 10px;
        }
        .preview-scroll::-webkit-scrollbar-track {
          background: #f1f1f1;
        }
        .preview-scroll::-webkit-scrollbar-thumb {
          background: #888;
          border-radius: 5px;
        }
        .preview-scroll::-webkit-scrollbar-thumb:hover {
          background: #555;
        }
        .preview-table {
          border-collapse: collapse;
          min-width: max-content;
          width: 100%;
          table-layout: auto;
        }
        .preview-table th,
        .preview-table td {
          white-space: nowrap;
        }
      `}</style>
      <div className="preview-container w-full">
        <div className="preview-scroll" style={{ marginBottom: '24px' }}>
          <table className="preview-table">
            <tbody>
              <tr>
                <td style={titleStyle}>
                  ATTENDANCE REGISTER
                </td>
              </tr>
              <tr>
                <td style={rangeStyle}>
                  {data.formattedFromDate.toUpperCase()} TO {data.formattedToDate.toUpperCase()}
                </td>
              </tr>
              <tr>
                <td style={legendCellStyle}>
                  <span style={{ display: 'inline-flex', gap: '18px', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap' }}>
                    {legendItems.map((item, i) => (
                      <span key={i} style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          minWidth: '34px',
                          height: '22px',
                          padding: '0 4px',
                          backgroundColor: item.color,
                          color: item.fontColor,
                          fontWeight: 'bold',
                          fontSize: '12px',
                          border: '1px solid #CCCCCC',
                        }}>
                          {item.code}
                        </span>
                        = {item.text}
                      </span>
                    ))}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        {groupByLocation(data.employees, (emp) => emp.location, (emp) => emp.name).map((group) => (
        <div className="preview-scroll" key={group.location} style={{ marginBottom: '24px' }}>
          <table className="preview-table">
            <thead>
              <tr>
                <td colSpan={dayColumnCount} style={titleStyle}>
                  {group.location.toUpperCase()}
                </td>
              </tr>
              <tr>
                <th style={fixedHeaderStyle}>Emp Code</th>
                <th style={fixedHeaderStyle}>Name</th>
                <th style={fixedHeaderStyle}>Dept</th>
                {data.dateLabels.map((label, i) => (
                  <th key={`date-${i}`} style={dateHeaderStyle(data.sundays[i])}>
                    {label}
                  </th>
                ))}
                <th style={fixedHeaderStyle}>PRESENT</th>
                <th style={fixedHeaderStyle}>OFFS ASSIGNED</th>
                <th style={fixedHeaderStyle}>OFFS TAKEN</th>
                <th style={fixedHeaderStyle}>ABSENT (NO OFF)</th>
              </tr>
            </thead>
            <tbody>
              {group.items.map((emp, rowIndex) => (
                <tr key={rowIndex}>
                  <td style={{ ...fixedCellStyle, fontWeight: 'bold' }}>{emp.code}</td>
                  <td style={fixedCellStyle}>{emp.name}</td>
                  <td style={fixedCellStyle}>{emp.department}</td>
                  {emp.cells.map((cell, i) => (
                    <td key={i} style={cellStyle(cell.kind)}>{cell.label}</td>
                  ))}
                  <td style={totalCellStyle}>{emp.presentDays}</td>
                  <td style={totalCellStyle}>{emp.offsAssigned}</td>
                  <td style={totalCellStyle}>{emp.offsTaken}</td>
                  <td style={totalCellStyle}>{emp.absentDays}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        ))}
      </div>
    </div>
  );
};
