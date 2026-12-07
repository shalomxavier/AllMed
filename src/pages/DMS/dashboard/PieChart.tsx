import { useMemo, useState } from 'react';

interface PieChartData {
  label: string;
  value: number;
  color: string;
  total?: number;
}

interface PieChartProps {
  title: string;
  data: PieChartData[];
  emptyText?: string;
  onLabelClick?: (label: string) => void;
  departmentData?: PieChartData[];
  onDepartmentLabelClick?: (label: string) => void;
  className?: string;
  overallTotal?: number;
  overallTotalEmployees?: number;
  showDetails?: boolean;
  totalLabel?: string;
  percentageLabel?: string;
  totalEmployeesLabel?: string;
  totalsLine?: React.ReactNode;
  summaryLine?: React.ReactNode;
  centerValueClassName?: string;
  titleUppercase?: boolean;
}

export const ChartBreakdown: React.FC<{
  title: string;
  data: PieChartData[];
  onLabelClick?: (label: string) => void;
  emptyText?: string;
  showPercentage?: boolean;
}> = ({ title, data, onLabelClick, emptyText = 'No data available', showPercentage = true }) => {
  const total = data.reduce((sum, item) => sum + item.value, 0);

  return (
    <div className="min-w-0">
      <h4 className="text-sm font-semibold text-secondary-900 mb-2">{title}</h4>
      {data.length === 0 ? (
        <p className="py-4 text-sm text-secondary-500">{emptyText}</p>
      ) : (
        <ul className="space-y-2">
          {data.map((item, index) => (
            <li key={index} className="flex items-center justify-between gap-3 text-sm">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-3 h-3 rounded-full flex-shrink-0" style={{ backgroundColor: item.color }} />
                {onLabelClick ? (
                  <button type="button" onClick={() => onLabelClick(item.label)} className="text-left text-secondary-700 hover:text-primary-600 hover:underline break-words min-w-0">
                    {item.label}
                  </button>
                ) : (
                  <span className="text-secondary-700 break-words min-w-0">{item.label}</span>
                )}
              </div>
              <span className={`shrink-0 font-medium ${item.total && (item.value / item.total) <= 0.5 ? 'text-red-600' : 'text-secondary-900'}`}>
                {item.total ? `${item.value}/${item.total}` : item.value}{showPercentage ? ` (${item.total ? Math.round((item.value / item.total) * 100) : (total > 0 ? Math.round((item.value / total) * 100) : 0)}%)` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export const PieChart: React.FC<PieChartProps> = ({
  title,
  data,
  emptyText = 'No data available',
  onLabelClick,
  departmentData,
  onDepartmentLabelClick,
  className,
  overallTotal,
  overallTotalEmployees,
  showDetails = true,
  totalLabel = 'Total',
  percentageLabel = 'of total employees present',
  totalEmployeesLabel = 'total employees',
  totalsLine,
  summaryLine,
  centerValueClassName,
  titleUppercase = false,
}) => {
  const [sliceTooltip, setSliceTooltip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [hoveredSliceIndex, setHoveredSliceIndex] = useState<number | null>(null);
  const total = useMemo(() => data.reduce((sum, item) => sum + item.value, 0), [data]);
  const totalEmployees = useMemo(() => data.reduce((sum, item) => sum + (item.total || item.value), 0), [data]);
  const displayTotal = overallTotal ?? total;
  const displayTotalEmployees = overallTotalEmployees ?? totalEmployees;
  const overallPercentage = useMemo(() => displayTotalEmployees > 0 ? Math.round((displayTotal / displayTotalEmployees) * 100) : 0, [displayTotal, displayTotalEmployees]);

  const slices = useMemo(() => {
    if (total === 0) return [];

    let cumulativeAngle = 0;
    const radius = 80;
    const center = 100;

    return data.map((item) => {
      const angle = (item.value / total) * 360;
      const startAngle = cumulativeAngle;
      const endAngle = cumulativeAngle + angle;
      cumulativeAngle += angle;

      const startRadians = (startAngle * Math.PI) / 180;
      const endRadians = (endAngle * Math.PI) / 180;

      const x1 = center + radius * Math.cos(startRadians);
      const y1 = center + radius * Math.sin(startRadians);
      const x2 = center + radius * Math.cos(endRadians);
      const y2 = center + radius * Math.sin(endRadians);

      const largeArcFlag = angle > 180 ? 1 : 0;

      const path = [
        `M ${center} ${center}`,
        `L ${x1} ${y1}`,
        `A ${radius} ${radius} 0 ${largeArcFlag} 1 ${x2} ${y2}`,
        'Z',
      ].join(' ');

      const midRadians = (((startAngle + endAngle) / 2) * Math.PI) / 180;

      return {
        ...item,
        path,
        percentage: total > 0 ? Math.round((item.value / total) * 100) : 0,
        hoverX: Math.cos(midRadians) * 6,
        hoverY: Math.sin(midRadians) * 6,
      };
    });
  }, [data, total]);

  return (
    <div className={`card p-5 bg-white border border-secondary-200 ${className || ''}`}>
      <h3 className={`text-lg font-semibold text-secondary-900 mb-4 ${titleUppercase ? 'uppercase' : ''}`}>{title}</h3>

      {total === 0 ? (
        <div className="text-center py-8 text-secondary-500">{emptyText}</div>
      ) : (
        <div className={`flex flex-col sm:flex-row items-center gap-6 ${showDetails ? '' : 'justify-center'}`}>
          <div className="flex flex-col items-center gap-2">
            <svg viewBox="0 0 200 200" className="w-48 h-48 flex-shrink-0">
              {slices.map((slice, index) => (
                slice.percentage === 100 ? (
                  <circle
                    key={index}
                    cx="100"
                    cy="100"
                    r="80"
                    fill={slice.color}
                    stroke="white"
                    strokeWidth="2"
                    className="transition-all duration-200"
                    style={{
                      transform: hoveredSliceIndex === index ? 'scale(1.04)' : undefined,
                      transformBox: 'fill-box',
                      transformOrigin: 'center',
                      filter: hoveredSliceIndex === index ? 'brightness(1.08)' : undefined,
                    }}
                    onMouseEnter={() => setHoveredSliceIndex(index)}
                    onMouseMove={(event) => setSliceTooltip({ text: `${slice.label}: ${slice.value}`, x: event.clientX, y: event.clientY })}
                    onMouseLeave={() => { setSliceTooltip(null); setHoveredSliceIndex(null); }}
                  />
                ) : (
                  <path
                    key={index}
                    d={slice.path}
                    fill={slice.color}
                    stroke="white"
                    strokeWidth="2"
                    className="transition-all duration-200"
                    style={{
                      transform: hoveredSliceIndex === index ? `translate(${slice.hoverX}px, ${slice.hoverY}px)` : undefined,
                      filter: hoveredSliceIndex === index ? 'brightness(1.08)' : undefined,
                    }}
                    onMouseEnter={() => setHoveredSliceIndex(index)}
                    onMouseMove={(event) => setSliceTooltip({ text: `${slice.label}: ${slice.value}`, x: event.clientX, y: event.clientY })}
                    onMouseLeave={() => { setSliceTooltip(null); setHoveredSliceIndex(null); }}
                  />
                )
              ))}
              <circle cx="100" cy="100" r="45" fill="white" />
              <text
                x="100"
                y="95"
                textAnchor="middle"
                className="text-sm fill-secondary-600 font-medium"
              >
                {totalLabel}
              </text>
              <text
                x="100"
                y="115"
                textAnchor="middle"
                className={`text-lg font-bold ${centerValueClassName ?? (overallPercentage <= 50 ? 'fill-red-600' : 'fill-secondary-900')}`}
              >
                {displayTotal}
              </text>
            </svg>
            {totalsLine !== undefined ? totalsLine : (
              <div className="text-center">
                <span className={`text-sm font-semibold ${overallPercentage <= 50 ? 'text-red-600' : 'text-secondary-900'}`}>
                  {displayTotal}
                </span>
                <span className="text-sm text-secondary-600"> out of </span>
                <span className={`text-sm font-semibold ${overallPercentage <= 50 ? 'text-red-600' : 'text-secondary-900'}`}>
                  {displayTotalEmployees}
                </span>
                <span className="text-sm text-secondary-600"> {totalEmployeesLabel}</span>
              </div>
            )}
            {summaryLine !== undefined ? summaryLine : (
              <div className="text-center">
                <span className={`text-sm font-semibold ${overallPercentage <= 50 ? 'text-red-600' : 'text-secondary-900'}`}>
                  {overallPercentage}%
                </span>
                <span className="text-sm text-secondary-600"> {percentageLabel}</span>
              </div>
            )}
          </div>

          {showDetails && (
            <div className="flex-1 w-full">
              <div className="grid grid-cols-2 gap-20">
                <ChartBreakdown title="By Designation" data={data} onLabelClick={onLabelClick} />
                {departmentData && departmentData.length > 0 && (
                  <ChartBreakdown title="By Department" data={departmentData} onLabelClick={onDepartmentLabelClick} />
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {sliceTooltip && (
        <div
          className="fixed z-50 pointer-events-none rounded-md bg-secondary-900 px-2 py-1 text-xs font-medium text-white shadow-lg"
          style={{ left: sliceTooltip.x + 12, top: sliceTooltip.y + 12 }}
        >
          {sliceTooltip.text}
        </div>
      )}
    </div>
  );
};
