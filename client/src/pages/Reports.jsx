import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Loader2, Table, CalendarCheck, FileText, CalendarDays, ChevronLeft, ChevronRight, Search } from 'lucide-react';

import { API_BASE, MONTHS, useWorkforce } from '../context/workforceShared';
import AttendanceReport from './AttendanceReport';
import { useToast } from '../context/ToastContext';

const DEFAULT_TIME_ZONES = [
    { start: '02:15', end: '02:45' },
    { start: '05:00', end: '05:15' },
    { start: '05:15', end: '06:30' }
];
const DEFAULT_SELECTED_EMPLOYEE_IDS = new Set(['1013', '1017', '1018']);

const toMinutes = (time) => {
    const [hours, minutes] = String(time || '').split(':').map(Number);
    return Number.isFinite(hours) && Number.isFinite(minutes)
        ? hours * 60 + minutes
        : -1;
};

const formatSummaryTime = (time) => {
    const [hours, minutes] = String(time || '').split(':').map(Number);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return time;
    const suffix = hours >= 12 ? 'PM' : 'AM';
    const displayHour = hours % 12 || 12;
    return `${displayHour}:${String(minutes).padStart(2, '0')} ${suffix}`;
};

function transformBiometric(attendanceMap, employees) {
    const records = [];
    for (const [date, empMap] of Object.entries(attendanceMap || {})) {
        for (const [empId, data] of Object.entries(empMap || {})) {
            if (!data?.status) continue;
            
            // 👇 FIX: Find the employee. If not in master list, skip this record.
            const emp = employees.find(e => String(e.id) === String(empId));
            if (!emp) continue; 

            records.push({
                date,
                employeeId: empId,
                name: emp.name, // Now we can safely use emp.name directly
                status: data.status,
                checkIn: data.time || '',
                checkOut: data.outTime || '',
                checkIns: data.time ? [data.time] : [],
                checkOuts: data.outTime ? [data.outTime] : [],
                workTime: data.workTime || '', // (Add this if your version has it)
                halfDay: data.status === 'half-day' ? 'Yes' : 'No',
                permission: '-',
                weekOff: data.status === 'weekoff' ? 'Yes' : 'No',
                isBiometric: true
            });
        }
    }
    return records;
}

const Reports = () => {
    const { rules, saveSummaryTimeZones, saveSummaryDates } = useWorkforce();
    const { showToast } = useToast();
    const now = new Date();
    const [source, setSource] = useState(() => localStorage.getItem('default_report_source') || 'biometric');
    const [tab, setTab] = useState('daily');
    const [month, setMonth] = useState(now.getMonth() + 1);
    const [year, setYear] = useState(now.getFullYear());
    const [attRecords, setAttRecords] = useState([]);
    const [mergedAttRecords, setMergedAttRecords] = useState([]);
    const [penRecords, setPenRecords] = useState([]);
    const [employees, setEmployees] = useState([]);
    const [loading, setLoading] = useState(false);
    const [selectedEmployee, setSelectedEmployee] = useState('');
    const [selectedDate, setSelectedDate] = useState('');
    const [search, setSearch] = useState('');
    const [dateSearch, setDateSearch] = useState('');
    
// Ported states from PdfSummaryReport
const [selectedSummaryDates, setSelectedSummaryDates] = useState([]);
const selectedSummaryDatesRef = useRef([]);
const summaryDateSaveTimers = useRef(new Map());
const pendingSummaryDatesSave = useRef(new Map());
const summaryDateSaveVersions = useRef(new Map());

const currentSummaryMonth = `${year}-${String(month).padStart(2, '0')}`;

useEffect(() => {
    if (pendingSummaryDatesSave.current.has(currentSummaryMonth)) {
        return;
    }

    const saved = rules.summaryDates;
    const dates = Array.isArray(saved)
        ? saved.filter(date => date.startsWith(`${currentSummaryMonth}-`))
        : (saved?.[currentSummaryMonth] || []);

    selectedSummaryDatesRef.current = dates;
    setSelectedSummaryDates(dates);
}, [rules.summaryDates, currentSummaryMonth]);

const [selectedSummaryEmployeeIds, setSelectedSummaryEmployeeIds] = useState([]);
const selectAllSummaryRef = useRef(null);
const initializedSummarySelection = useRef(false);

const [timeZones, setTimeZones] = useState(() => (
    Array.isArray(rules.summaryTimeZones) && rules.summaryTimeZones.length === 3
        ? rules.summaryTimeZones
        : DEFAULT_TIME_ZONES
));

const isFirstLoad = useRef(true);
const reportFetchRequestId = useRef(0);

useEffect(() => {
    if (Array.isArray(rules.summaryTimeZones) && rules.summaryTimeZones.length === 3) {
        setTimeZones(rules.summaryTimeZones);
    }
}, [rules.summaryTimeZones]);

const toggleSummaryDate = (date) => {
    const monthKey = date.slice(0, 7);
    const currentDates = selectedSummaryDatesRef.current;

    const nextDates = currentDates.includes(date)
        ? currentDates.filter(item => item !== date)
        : [...currentDates, date];

    selectedSummaryDatesRef.current = nextDates;
    setSelectedSummaryDates(nextDates);

    const version = (summaryDateSaveVersions.current.get(monthKey) || 0) + 1;
    summaryDateSaveVersions.current.set(monthKey, version);

    const timers = summaryDateSaveTimers.current;

    if (timers.has(monthKey)) {
        clearTimeout(timers.get(monthKey));
    }

    pendingSummaryDatesSave.current.set(monthKey, {
        dates: nextDates,
        version
    });

timers.set(monthKey, setTimeout(async () => {
    timers.delete(monthKey);

    const pendingSave = pendingSummaryDatesSave.current.get(monthKey);

    if (!pendingSave || pendingSave.version !== version) return;

    try {
        await saveSummaryDates(monthKey, nextDates);

        if (summaryDateSaveVersions.current.get(monthKey) === version) {
            pendingSummaryDatesSave.current.delete(monthKey);
        }
    } catch (error) {
        if (summaryDateSaveVersions.current.get(monthKey) === version) {
            const saved = rules.summaryDates;
            const rollbackDates = Array.isArray(saved)
                ? saved.filter(item => item.startsWith(`${monthKey}-`))
                : (saved?.[monthKey] || []);

            pendingSummaryDatesSave.current.delete(monthKey);

            if (currentSummaryMonth === monthKey) {
                selectedSummaryDatesRef.current = rollbackDates;
                setSelectedSummaryDates(rollbackDates);
            }

            showToast(
                error.message || 'Unable to save selected summary dates.',
                'error'
            );
        }
    }
}, 300));
};

useEffect(() => {
    return () => {
        const timers = summaryDateSaveTimers.current;
        const pending = pendingSummaryDatesSave.current;

        for (const [monthKey, timer] of timers.entries()) {
            clearTimeout(timer);

            const save = pending.get(monthKey);
            if (save) {
                saveSummaryDates(monthKey, save.dates).catch(() => {});
            }
        }

        timers.clear();
        pending.clear();
    };
}, []);


    const updateTimeZone = async (zoneIndex, field, value) => {
        const nextTimeZones = timeZones.map((zone, index) => (
            index === zoneIndex ? { ...zone, [field]: value } : zone
        ));
        setTimeZones(nextTimeZones);

        try {
            await saveSummaryTimeZones(nextTimeZones);
        } catch (error) {
            setTimeZones(
                Array.isArray(rules.summaryTimeZones) && rules.summaryTimeZones.length === 3
                    ? rules.summaryTimeZones
                    : DEFAULT_TIME_ZONES
            );
            showToast(error.message || 'Unable to save summary time ranges.', 'error');
        }
    };

    const deduplicatedAttRecords = useMemo(() => {
        const map = new Map();
        for (const r of attRecords) {
            const key = r.employeeId ? `${r.date}-${r.employeeId}` : `${r.date}-${r.name}`;
            if (!map.has(key)) {
                map.set(key, { ...r });
            } else {
                const existing = map.get(key);
                // Absent overrides, or record with time overrides empty
                if (r.status === 'absent') map.set(key, { ...r, checkIn: '', checkOut: '' });
                else if (!existing.checkIn && r.checkIn) map.set(key, r);
            }
        }
        return Array.from(map.values());
    }, [attRecords]);

    const [allWhatsappNames, setAllWhatsappNames] = useState([]); // 👈 Add state for names

useEffect(() => {
    const requestId = ++reportFetchRequestId.current;

    const fetchData = async () => {
        setLoading(true);

        try {
            const token = localStorage.getItem('wf_auth_token');
            const headers = token ? { Authorization: 'Bearer ' + token } : {};
            const prefix = year + '-' + String(month).padStart(2, '0') + '-';

            let currentEmployees = employees;

            if (currentEmployees.length === 0) {
                const empResponse = await fetch(API_BASE + '/api/employees', { headers });
                if (!empResponse.ok) throw new Error('Unable to fetch employees.');

                const empRes = await empResponse.json();
                if (requestId !== reportFetchRequestId.current) return;

                currentEmployees = Array.isArray(empRes) ? empRes : [];
                setEmployees(currentEmployees);
            }

            if (source === 'whatsapp') {
                const [attResponse, penResponse] = await Promise.all([
                    fetch(API_BASE + '/api/attendance-report?month=' + month + '&year=' + year, { headers }),
                    fetch(API_BASE + '/api/penalty-report?month=' + month + '&year=' + year, { headers })
                ]);

                if (!attResponse.ok || !penResponse.ok) {
                    throw new Error('Unable to fetch report data.');
                }

                const [att, pen] = await Promise.all([
                    attResponse.json(),
                    penResponse.json()
                ]);

                if (requestId !== reportFetchRequestId.current) return;

                const whatsapp = att.records || [];
                setAllWhatsappNames(att.distinctNames || []);

                if (
                    isFirstLoad.current &&
                    att.availableMonths?.length > 0 &&
                    whatsapp.length === 0
                ) {
                    const latest = att.availableMonths[0];
                    const [latestYear, latestMonth] = latest.split('-');

                    if (parseInt(latestYear) !== year || parseInt(latestMonth) !== month) {
                        isFirstLoad.current = false;
                        setMonth(parseInt(latestMonth));
                        setYear(parseInt(latestYear));
                        return;
                    }
                }

                isFirstLoad.current = false;
                setAttRecords(whatsapp);
                setPenRecords(pen.records || []);
            } else {
                const response = await fetch(
                    API_BASE + `/api/attendance?month=${month}&year=${year}`,
                    { headers }
                );

                if (!response.ok) throw new Error('Unable to fetch attendance.');

                const attMap = await response.json();

                if (requestId !== reportFetchRequestId.current) return;

                const biometric = transformBiometric(attMap, currentEmployees)
                    .filter(record => record.date.startsWith(prefix));

                setAttRecords(biometric);
                setPenRecords([]);
            }
        } catch (error) {
            if (requestId === reportFetchRequestId.current) {
                console.error(error);
            }
        } finally {
            if (requestId === reportFetchRequestId.current) {
                setLoading(false);
            }
        }
    };

    fetchData();

    window.addEventListener('name-mappings-updated', fetchData);

    return () => {
        reportFetchRequestId.current++;
        window.removeEventListener('name-mappings-updated', fetchData);
    };
}, [month, year, source, employees.length]);

    const allDates = useMemo(() => Array.from(new Set(attRecords.map(r => r.date))).sort().reverse(), [attRecords]);
    // 👇 2. Calculate Max Date based on source
    const today = new Date().toISOString().split('T')[0];
    // WhatsApp tab: Latest available date in records | System tab: Today's date
    const maxSelectableDate = source === 'whatsapp' && allDates.length > 0 ? allDates[0] : today;

    const allMonthDates = useMemo(() => {
        const daysInMonth = new Date(year, month, 0).getDate();
        const dates = [];
        for (let d = 1; d <= daysInMonth; d++) {
            dates.push(`${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
        }
        return dates.reverse();
    }, [month, year]);
        useEffect(() => { 
        if (!allDates.length) return;
        if (!selectedDate) {
            setSelectedDate(allDates[0]);
            return;
        }
        
        const [sYear, sMonth] = selectedDate.split('-');
        const isCurrentMonth = parseInt(sYear) === year && parseInt(sMonth) === month;
        
        // Only fallback if the date is completely outside the current month
        if (!allDates.includes(selectedDate) && !isCurrentMonth) {
            setSelectedDate(allDates[0]);
        }
    }, [allDates, selectedDate, month, year]);

    // 👇 ADD THIS function inside the Reports component
    const handleDateWiseChange = (newDateStr) => {
        setSelectedDate(newDateStr);
        if (newDateStr) {
            const [y, m] = newDateStr.split('-');
            if (parseInt(y) !== year || parseInt(m) !== month) {
                setMonth(parseInt(m));
                setYear(parseInt(y));
            }
        }
    };

    // 👇 1. Dropdown Logic (WhatsApp: ONLY WA names | System: All employees)
    const dropdownEmployees = useMemo(() => {
        // System tab- id wise
        if (source === 'biometric') {
            return [...employees]
                .map(emp => ({ ...emp, isMapped: true })) // 👈 Add isMapped: true
                .sort((a, b) => 
                    String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
                );
        }
        
       //show only whatsapp parsed name only
        const map = new Map();
        attRecords.forEach(r => {
            const isUnmapped = !r.employeeId || String(r.employeeId).startsWith('unmapped_');
            const key = isUnmapped ? r.name : String(r.employeeId);
            
            if (!map.has(key)) {
                const emp = employees.find(e => String(e.id) === String(r.employeeId));
                map.set(key, {
                    id: key,
                    name: emp ? emp.name : r.name,
                    isMapped: !isUnmapped
                });
            }
        });
        
        // 👇 Custom Sort: Mapped by ID, Unmapped by Name/Number
        return Array.from(map.values()).sort((a, b) => {

            if (a.isMapped && b.isMapped) {
                return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
            }

            if (!a.isMapped && !b.isUnmapped) {
                return String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
            }
  
            return a.isMapped ? -1 : 1;
        });
    }, [employees, attRecords, source]);

    // 👇 2. Get selected employee object
    const selectedEmpObj = useMemo(() => {
        return dropdownEmployees.find(e => String(e.id) === String(selectedEmployee));
    }, [dropdownEmployees, selectedEmployee]);

    // 👇 3. Sync Selected Employee (Only set if empty)
    useEffect(() => {
        // Only set default if nothing is selected
        if (!selectedEmployee && dropdownEmployees.length > 0) {
            setSelectedEmployee(String(dropdownEmployees[0].id));
        }
    }, [dropdownEmployees, selectedEmployee]); 

    // 👇 4. Show selected employee in dropdown even if not in list
    const displayDropdownEmployees = useMemo(() => {
        const list = [...dropdownEmployees];
        if (selectedEmployee && !list.some(e => String(e.id) === String(selectedEmployee))) {
            const emp = employees.find(e => String(e.id) === String(selectedEmployee));
            list.unshift({ id: selectedEmployee, name: emp ? emp.name : selectedEmployee, isMapped: !!emp });
        }
        // Sort again to ensure the unshifted item is also in the correct position
        return list.sort((a, b) => {
            if (a.isMapped && b.isMapped) {
                return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
            }
            if (!a.isMapped && !b.isMapped) {
                return String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
            }
            return a.isMapped ? -1 : 1;
        });
    }, [dropdownEmployees, selectedEmployee, employees]);

    // 👇 4. Name Wise Data Filter
    const nameWiseData = useMemo(() => {
        if (!selectedEmpObj) return [];
        
        return attRecords.filter(r => {
            const isUnmapped = !r.employeeId || String(r.employeeId).startsWith('unmapped_');
            if (selectedEmpObj.isMapped) {
                return !isUnmapped && String(r.employeeId) === String(selectedEmpObj.id);
            } else {
                return isUnmapped && r.name === selectedEmpObj.name;
            }
        }).sort((a, b) => b.date.localeCompare(a.date));
    }, [attRecords, selectedEmpObj]);

    const dateWiseData = useMemo(() => {
        if (!selectedDate) return [];
        
        // Start with all employees (biometric) or all whatsapp names
        const baseList = source === 'biometric' ? employees : dropdownEmployees;
        
        const mapped = baseList.map(emp => {
            // Find record for this specific date
            const record = deduplicatedAttRecords.find(r => 
                r.date === selectedDate && 
                (r.employeeId ? String(r.employeeId) === String(emp.id) : r.name === emp.name)
            );
            
            if (record) return { ...record, empId: emp.id, name: emp.name };
            
            // If no record, return empty state
            return {
                date: selectedDate,
                employeeId: emp.id,
                name: emp.name,
                status: 'no-record',
                checkIn: '-',
                checkOut: '-',
                halfDay: 'No',
                permission: '-',
                weekOff: 'No'
            };
        });
        
        if (!dateSearch.trim()) return mapped;
        const s = dateSearch.toLowerCase();
        return mapped.filter(r => r.name.toLowerCase().includes(s) || (r.employeeId && String(r.employeeId).toLowerCase().includes(s)));
    }, [deduplicatedAttRecords, selectedDate, dateSearch, employees, dropdownEmployees, source]);

    const dailyData = useMemo(() => {
        if (!selectedDate) return [];
        const filtered = deduplicatedAttRecords.filter(r => r.date === selectedDate);
        if (!search.trim()) return filtered;
        return filtered.filter(r => r.name.toLowerCase().includes(search.toLowerCase()));
    }, [deduplicatedAttRecords, selectedDate, search]);

    const dailySummary = useMemo(() => ({
        total: dailyData.length,
        present: dailyData.filter(r => ['present', 'late', 'half-day'].includes(r.status)).length,
        halfDay: dailyData.filter(r => r.halfDay === 'Yes').length,
        weekOff: dailyData.filter(r => r.weekOff === 'Yes').length,
        permission: dailyData.filter(r => r.permission && r.permission !== '-').length
    }), [dailyData]);

    const summaryRows = useMemo(() => {
        const map = new Map();
        const baseEmployees = source === 'biometric' ? employees : dropdownEmployees;
        for (const employee of baseEmployees) {
            const key = String(employee.id);
            map.set(key, {
                key,
                name: employee.name,
                empId: source === 'whatsapp' && !employee.isMapped ? '-' : employee.id,
                c1: 0,
                c2: 0,
                c3: 0
            });
        }

        for (const record of deduplicatedAttRecords) {
            if (!selectedSummaryDates.includes(record.date)) continue;

            const isUnmapped = !record.employeeId || String(record.employeeId).startsWith('unmapped_');
            const key = isUnmapped ? record.name : String(record.employeeId);
            const row = map.get(key) || {
                key,
                name: record.name,
                empId: isUnmapped ? '-' : record.employeeId,
                c1: 0,
                c2: 0,
                c3: 0
            };
            const checkInMinutes = toMinutes(record.checkIn);
            if (checkInMinutes >= toMinutes(timeZones[0].start) && checkInMinutes <= toMinutes(timeZones[0].end)) row.c1++;
            if (checkInMinutes >= toMinutes(timeZones[1].start) && checkInMinutes <= toMinutes(timeZones[1].end)) row.c2++;
            if (checkInMinutes >= toMinutes(timeZones[2].start) && checkInMinutes <= toMinutes(timeZones[2].end)) row.c3++;
            map.set(key, row);
        }

        return Array.from(map.values())
            .sort((a, b) => {
                if (a.empId === '-' && b.empId !== '-') return 1;
                if (b.empId === '-' && a.empId !== '-') return -1;
                return String(a.empId).localeCompare(String(b.empId), undefined, { numeric: true });
            });
    }, [source, employees, dropdownEmployees, deduplicatedAttRecords, selectedSummaryDates, timeZones]);

    useEffect(() => {
        if (!summaryRows.length || initializedSummarySelection.current) return;
        initializedSummarySelection.current = true;
        setSelectedSummaryEmployeeIds(summaryRows
            .filter(row => {
                const employeeId = String(row.empId);
                return employeeId.startsWith('2') ||
                    (employeeId.startsWith('1') && DEFAULT_SELECTED_EMPLOYEE_IDS.has(employeeId));
            })
            .map(row => row.key));
    }, [summaryRows]);

    useEffect(() => {
        setSelectedSummaryEmployeeIds(current => current.filter(id => (
            summaryRows.some(row => row.key === id)
        )));
    }, [summaryRows]);

    const selectedSummaryRows = useMemo(() => (
        summaryRows.filter(row => selectedSummaryEmployeeIds.includes(row.key))
    ), [selectedSummaryEmployeeIds, summaryRows]);

    const allSummaryRowsSelected = summaryRows.length > 0 &&
        selectedSummaryRows.length === summaryRows.length;

    useEffect(() => {
        if (selectAllSummaryRef.current) {
            selectAllSummaryRef.current.indeterminate = (
                selectedSummaryRows.length > 0 &&
                selectedSummaryRows.length < summaryRows.length
            );
        }
    }, [selectedSummaryRows.length, summaryRows.length]);

    const toggleAllSummaryEmployees = () => {
        setSelectedSummaryEmployeeIds(allSummaryRowsSelected
            ? []
            : summaryRows.map(row => row.key));
    };

    const toggleSummaryEmployee = (employeeId) => {
        setSelectedSummaryEmployeeIds(current => current.includes(employeeId)
            ? current.filter(id => id !== employeeId)
            : [...current, employeeId]);
    };


    const downloadSummaryPdf = async () => {
        if (!selectedSummaryEmployeeIds.length) {
            showToast('Select at least one employee in the summary table before downloading the PDF.', 'error');
            return;
        }

        if (!selectedSummaryDates.length) {
            showToast('Select at least one date before downloading the summary PDF.', 'error');
            return;
        }

        if (!selectedSummaryRows.length) {
            showToast('No summary data is available for this employee and date selection.', 'error');
            return;
        }

        try {
            const token = localStorage.getItem('wf_auth_token');

            const response = await fetch(`${API_BASE}/api/export/summary-pdf`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                },
                body: JSON.stringify({
                    source,
                    month,
                    year,
                    dates: selectedSummaryDates,
                    timeZones,
                    employees: selectedSummaryRows.map(row => ({
                        key: row.key,
                        id: row.empId === '-' ? '' : String(row.empId),
                        name: row.name
                    }))
                })
            });

            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                throw new Error(error.error || 'Unable to generate summary PDF.');
            }

            const blob = await response.blob();

            if (!blob.size || blob.type !== 'application/pdf') {
                throw new Error('Invalid PDF response received from server.');
            }

            const disposition = response.headers.get('Content-Disposition');
            const filenameMatch = disposition?.match(/filename="?([^";]+)"?/i);
            const filename = filenameMatch?.[1] ||
                `Summary_${year}_${String(month).padStart(2, '0')}.pdf`;

            const url = window.URL.createObjectURL(blob);
            const link = document.createElement('a');

            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            link.remove();

            window.URL.revokeObjectURL(url);

            showToast('Summary PDF downloaded successfully.', 'success');
        } catch (error) {
            showToast(error.message || 'Failed to download summary PDF.', 'error');
        }
    };


    const tabs = [
        { id: 'daily', label: 'Daily Attendance', icon: CalendarDays },
        { id: 'name', label: 'Name Wise', icon: Table },
        { id: 'date', label: 'Date Wise', icon: CalendarCheck },
        { id: 'summary', label: 'Summary', icon: FileText }
    ];

        const renderStatusPills = (r) => {
        return (
            <div style={{ display: 'flex', gap: '4px', justifyContent: 'center', flexWrap: 'wrap' }}>
                {r.status === 'absent' && <span className="pill p-red">Absent</span>}
                {r.status === 'weekoff' && <span className="pill p-sl">Week Off</span>}
                {r.status === 'present' && <span className="pill p-green">Present</span>}
                {r.status === 'late' && <span className="pill p-amber">Late</span>}
                {r.halfDay === 'Yes' && <span className="pill p-amber">Half Day</span>}
                {r.permission && r.permission !== '-' && <span className="pill p-blue">Permission</span>}
                {(!r.status || r.status === 'no-record') && r.halfDay !== 'Yes' && (!r.permission || r.permission === '-') && '—'}
            </div>
        );
    };

    return (
        <div className="pg active">
            <div className="card">
                <div className="ch">
                    <h2 className="ct">Reports</h2>
                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', gap: '0.25rem', padding: '0.25rem', background: 'var(--input-bg)', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
                            <button className={'small-btn ' + (source === 'biometric' ? 'primary-btn' : 'secondary-btn')} onClick={() => setSource('biometric')} style={{ padding: '0.4rem 0.8rem', width: 'auto' }}>System Attendance</button>
                            <button className={'small-btn ' + (source === 'whatsapp' ? 'primary-btn' : 'secondary-btn')} onClick={() => setSource('whatsapp')} style={{ padding: '0.4rem 0.8rem', width: 'auto' }}>WhatsApp Data</button>
                        </div>
                        <select value={month} onChange={(e) => setMonth(parseInt(e.target.value))} style={{ padding: '0.5rem', width: 'auto' }}>
                            {MONTHS.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
                        </select>
                        <input type="number" value={year} onChange={(e) => setYear(parseInt(e.target.value))} style={{ width: '100px', padding: '0.5rem' }} />
                    </div>
                </div>

                <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
                    {tabs.map(t => {
                        const Icon = t.icon;
                        return <button key={t.id} onClick={() => setTab(t.id)} className={'small-btn ' + (tab === t.id ? 'primary-btn' : 'secondary-btn')} style={{ padding: '0.5rem 1rem', width: 'auto' }}><Icon size={16} style={{ marginRight: '6px' }} /> {t.label}</button>;
                    })}
                </div>

                {loading ? ( // SPINNER
                    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '40vh' }}>
                        <Loader2 size={48} color="var(--primary)" style={{ animation: 'spin 1s linear infinite' }} />
                    </div>
                ) : tab === 'name' ? (
                    <>
                        <select value={selectedEmployee} onChange={(e) => setSelectedEmployee(e.target.value)} style={{ marginBottom: '1rem', maxWidth: '300px' }}>
                            {displayDropdownEmployees.length === 0 && <option value="">No records found for this month</option>}
                            {displayDropdownEmployees.map(e => (
                                <option key={e.id} value={String(e.id)}>
                                    {e.isMapped ? `${e.id} — ${e.name}` : e.name}
                                </option>
                            ))}
                        </select>
                        <table>
                            <thead><tr><th>Date</th><th>Check In</th><th>Check Out</th><th style={{ textAlign: 'center' }}>Status</th></tr></thead>
                            <tbody>
                                {nameWiseData.map((r, i) => (
                                    <tr key={i}>
                                        <td>{r.date.split('-').reverse().join('/')}</td>
                                        <td style={{ color: 'var(--success)' }}>{r.status === 'absent' || r.status === 'no-record' ? '-' : (r.checkIn || '-')}</td>
                                        <td style={{ color: 'var(--danger)' }}>{r.status === 'absent' || r.status === 'no-record' ? '-' : (r.checkOut || '-')}</td>
                                        <td>{renderStatusPills(r)}</td>
                                    </tr>
                                ))}
                                {nameWiseData.length === 0 && (
                                    <tr>
                                        <td colSpan={4} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-secondary)' }}>
                                            No {source} records for <strong>{selectedEmpObj?.name || employees.find(e => String(e.id) === String(selectedEmployee))?.name || selectedEmployee}</strong>
                                        </td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </>
                ) : tab === 'date' ? (
                    <>
                        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap', alignItems: 'center' }}>

                            <input 
                                type="date" 
                                value={selectedDate} 
                                onChange={(e) => handleDateWiseChange(e.target.value)} 
                                max={maxSelectableDate}
                                style={{ maxWidth: '200px' }} 
                            />
                            <div style={{ position: 'relative', flex: 1, minWidth: '200px', maxWidth: '400px' }}>
                                <Search size={16} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-secondary)' }} />
                                <input type="text" placeholder="Search employee..." value={dateSearch} onChange={(e) => setDateSearch(e.target.value)} style={{ paddingLeft: '2.25rem', width: '100%' }} />
                            </div>
                        </div>
                        <table>
                            <thead><tr><th>Employee</th><th>Check In</th><th>Check Out</th><th style={{ textAlign: 'center' }}>Status</th></tr></thead>
                            <tbody>
                                {dateWiseData.map((r, i) => (
                                    <tr key={i}>
                                        <td><strong>{r.name}</strong></td>
                                        <td style={{ color: 'var(--success)' }}>{r.status === 'absent' || r.status === 'no-record' ? '-' : (r.checkIn || '-')}</td>
                                        <td style={{ color: 'var(--danger)' }}>{r.status === 'absent' || r.status === 'no-record' ? '-' : (r.checkOut || '-')}</td>
                                        <td>{renderStatusPills(r)}</td>
                                    </tr>
                                ))}
                                {dateWiseData.length === 0 && <tr><td colSpan={4} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-secondary)' }}>No records on {selectedDate}</td></tr>}
                            </tbody>
                        </table>
                    </>
                ) : tab === 'daily' ? (
                    <AttendanceReport 
                        month={month} 
                        year={year} 
                        source={source} 
                        hideHeader={true} 
                        employees={employees}
                        allWhatsappNames={allWhatsappNames}
                        onMonthChange={(newMonth, newYear) => {
                            setMonth(newMonth);
                            setYear(newYear);
                        }}
                    />
                ) : (
                    <div className="reports-summary-layout" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)', gap: '1rem', marginBottom: '1.5rem' }}>
                        <div style={{ background: 'var(--card-bg)', padding: '1rem', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
                            <h4 style={{ marginBottom: '1rem', fontSize: '0.9rem', color: 'var(--text-primary)' }}>1. Select Dates</h4>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', maxHeight: '200px', overflowY: 'auto' }}>
                                {allMonthDates.map(date => {
                                    const isSel = selectedSummaryDates.includes(date);
                                    const [y, m, d] = date.split('-');
                                    const displayDate = `${d}/${m}/${y}`;
                                    return <button key={date} type="button" onClick={() => toggleSummaryDate(date)} style={{ padding: '0.4rem 0.8rem', borderRadius: '6px', fontSize: '0.8rem', background: isSel ? 'var(--primary)' : 'var(--input-bg)', color: isSel ? '#fff' : 'var(--text-primary)', border: '1px solid var(--border-color)', cursor: 'pointer', width: 'auto' }}>{displayDate}</button>;
                                })}
                            </div>
                        </div>
                        <div style={{ background: 'var(--card-bg)', padding: '1rem', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
                            <h4 style={{ marginBottom: '1rem', fontSize: '0.9rem', color: 'var(--text-primary)' }}>2. Time Zones</h4>
                            {timeZones.map((zone, i) => (
                                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem' }}>
                                    <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Zone {i + 1}:</span>
                                    <input type="time" value={zone.start} onChange={e => updateTimeZone(i, 'start', e.target.value)} style={{ padding: '0.3rem', width: '100px' }} />
                                    <span>-</span>
                                    <input type="time" value={zone.end} onChange={e => updateTimeZone(i, 'end', e.target.value)} style={{ padding: '0.3rem', width: '100px' }} />
                                </div>
                            ))}
                            <p style={{ margin: '1rem 0 0.75rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                                3. Select employees using the checkboxes in the summary table.
                            </p>
                            <button
                                type="button"
                                className="small-btn primary-btn"
                                onClick={downloadSummaryPdf}
                                disabled={!selectedSummaryEmployeeIds.length || selectedSummaryDates.length === 0}
                                style={{ width: '100%' }}
                            >
                                Download Selected Employee Summary PDF
                            </button>
                        </div>

                        {selectedSummaryDates.length > 0 && (
                            <div className="summary-print-box" style={{ gridColumn: '1 / -1', padding: '2rem', borderRadius: '12px', overflowX: 'auto' }}>
                                <h2 style={{ textAlign: 'center', marginBottom: '0.5rem', fontSize: '1.5rem', fontWeight: 700, color: 'var(--text-primary)' }}>Morning Batch Attendance</h2>
                                <div style={{ textAlign: 'center', marginBottom: '1.5rem', color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                                    <strong>Selected Dates: </strong>
                                    {selectedSummaryDates.length > 0 
                                        ? selectedSummaryDates.map(d => d.split('-').reverse().join('/')).join(', ') 
                                        : 'None'}
                                </div>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
                                    <thead>
                                        <tr>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>
                                                <input
                                                    ref={selectAllSummaryRef}
                                                    type="checkbox"
                                                    checked={allSummaryRowsSelected}
                                                    onChange={toggleAllSummaryEmployees}
                                                    aria-label="Select all employees for export"
                                                    style={{ width: 'auto', margin: 0 }}
                                                />
                                            </th>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)' }}>S.No</th>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)' }}>Emp ID</th>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)' }}>Name</th>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>Zone 1: {timeZones[0].start} - {timeZones[0].end}</th>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>Zone 2: {timeZones[1].start} - {timeZones[1].end}</th>
                                            <th style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>Zone 3: {timeZones[2].start} - {timeZones[2].end}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {summaryRows.map((row, index) => (
                                                <tr key={row.key}>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>
                                                        <input
                                                            type="checkbox"
                                                            checked={selectedSummaryEmployeeIds.includes(row.key)}
                                                            onChange={() => toggleSummaryEmployee(row.key)}
                                                            aria-label={`Select ${row.name} for the PDF`}
                                                            style={{ width: 'auto', margin: 0 }}
                                                        />
                                                    </td>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)' }}>{index + 1}</td>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)' }}>{row.empId}</td>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)', fontWeight: 'bold' }}>{row.name}</td>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>{row.c1 || 'NIL'}</td>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>{row.c2 || 'NIL'}</td>
                                                    <td style={{ padding: '0.5rem', border: '1px solid var(--border-color)', textAlign: 'center' }}>{row.c3 || 'NIL'}</td>
                                                </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};

export default Reports;












