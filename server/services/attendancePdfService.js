const { jsPDF } = require('jspdf');
const autoTableModule = require('jspdf-autotable');
const autoTable = autoTableModule.default || autoTableModule;

const { getEmployees } = require('../routes/employees');
const { getAttendanceMap } = require('../routes/attendance');
const AttendanceRecord = require('../models/AttendanceRecord');
const { shouldUseMockStore } = require('../config/db');

const normalizeName = value => String(value || '').trim().toLowerCase();

const parseTime = value => {
    if (!value || value === '--:--' || value === '---') return 0;
    const [hours, minutes] = String(value).split(':').map(Number);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return 0;
    return hours * 60 + minutes;
};

const formatTime = minutes => {
    if (!Number.isFinite(minutes) || minutes <= 0) return '00:00';
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(remainingMinutes).padStart(2, '0')}`;
};

const mapStatus = status => {
    if (!status || typeof status !== 'string') return '--';
    if (status === 'present' || status === 'late') return 'P';
    if (status === 'absent') return 'A';
    if (status === 'weekoff') return 'WO';
    if (status === 'half-day') return 'HD';
    if (status === 'sick_leave' || status.includes('leave')) return 'LV';
    if (status === 'holiday') return 'HL';
    return status.substring(0, 2).toUpperCase();
};

const getBiometricRecords = attendanceMap => {
    const records = [];

    Object.entries(attendanceMap || {}).forEach(([date, employees]) => {
        Object.entries(employees || {}).forEach(([employeeId, data]) => {
            const status = data?.status || '';
            records.push({
                date,
                employeeId: String(employeeId),
                name: `Employee ${employeeId}`,
                status,
                checkIn: data?.time || '',
                checkOut: data?.outTime || '',
                workTime: data?.workTime || '',
                halfDay: status === 'half-day' ? 'Yes' : 'No',
                permission: '-',
                weekOff: status === 'weekoff' ? 'Yes' : 'No'
            });
        });
    });

    return records;
};

const buildPreviewData = ({ employees, records, source, month, year }) => {
    const daysInMonth = new Date(year, month, 0).getDate();
    const dates = Array.from({ length: daysInMonth }, (_, index) => index + 1);

    return employees.map(employee => {
        const employeeId = String(employee.id ?? '');
        const employeeName = String(employee.name || '').trim();
        const normalizedEmployeeName = normalizeName(employeeName);

        const stats = {
            P: 0,
            A: 0,
            WO: 0,
            HL: 0,
            LV: 0,
            workMins: 0
        };

        const employeeRecords = records.filter(record => {
            if (source === 'whatsapp') {
                return normalizeName(record.name) === normalizedEmployeeName;
            }

            return String(record.employeeId || '') === employeeId ||
                normalizeName(record.name) === normalizedEmployeeName;
        });

        const dailyRecords = dates.map(day => {
            const dateString = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const record = employeeRecords.find(item => item.date === dateString);
            const status = mapStatus(record?.status);
            const dayName = new Date(year, month - 1, day)
                .toLocaleDateString('en-US', { weekday: 'short' });

            if (status === 'P' || status === 'HD') stats.P++;
            if (status === 'A') stats.A++;
            if (status === 'WO') stats.WO++;
            if (status === 'HL') stats.HL++;
            if (status === 'LV') stats.LV++;

            const isEmpty = !record;
            const isOff = ['WO', 'A', 'HL', 'LV'].includes(status);
            const isNoWork = isEmpty || isOff;

            let workTime = record?.workTime || '00:00';
            let breakTime = record?.breakTime || '01:00';

            if (source === 'whatsapp' && !isNoWork) {
                const checkIn = record.checkIn || record.checkIns?.[0] || '';
                const checkOut = record.checkOut || record.checkOuts?.[0] || '';

                if (checkIn && checkOut) {
                    let duration = parseTime(checkOut) - parseTime(checkIn);
                    if (duration < 0) duration += 1440;
                    workTime = formatTime(Math.max(0, duration - 60));
                } else {
                    workTime = '00:00';
                }

                breakTime = '01:00';
            }

            if (!isNoWork && workTime !== '00:00' && workTime !== '--:--') {
                stats.workMins += parseTime(workTime);
            }

            return {
                day,
                dayName,
                in: isNoWork ? '---' : (record.checkIn || record.checkIns?.[0] || '---'),
                out: isNoWork ? '---' : (record.checkOut || record.checkOuts?.[0] || '---'),
                work: isNoWork ? '---' : workTime,
                break: isNoWork ? '---' : breakTime,
                st: status === '--' ? 'A' : status
            };
        });

        return {
            employee,
            stats,
            dates,
            dailyRecords
        };
    });
};

const generateAttendancePdf = async ({ source, month, year, employees }) => {
    if (!['system', 'whatsapp'].includes(source)) {
        throw new Error('Invalid attendance source.');
    }

    if (!Number.isInteger(month) || month < 1 || month > 12) {
        throw new Error('Month must be between 1 and 12.');
    }

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        throw new Error('Invalid year.');
    }

    if (!Array.isArray(employees) || employees.length === 0) {
        throw new Error('Select at least one employee.');
    }

    const selectedEmployees = employees
        .filter(item => item && item.id != null && String(item.name || '').trim())
        .map(item => ({
            id: String(item.id),
            name: String(item.name).trim()
        }));

    if (selectedEmployees.length === 0) {
        throw new Error('No valid employees were selected.');
    }

    let records = [];

    if (source === 'system') {
        const attendanceMap = await getAttendanceMap(month, year);
        records = getBiometricRecords(attendanceMap);
    } else {
        if (shouldUseMockStore()) {
            const error = new Error('WhatsApp attendance export requires persistent database storage.');
            error.status = 503;
            error.code = 'WHATSAPP_STORAGE_UNAVAILABLE';
            throw error;
        }

        const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
        records = await AttendanceRecord.find({
            date: { $regex: `^${monthPrefix}` }
        }).sort({ date: -1, name: 1 }).lean();
    }

    const previewData = buildPreviewData({
        employees: selectedEmployees,
        records,
        source,
        month,
        year
    });

    const doc = new jsPDF('l', 'mm', 'a4');
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    let currentY = 15;

    doc.setFontSize(18);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 41, 59);
    doc.text('SMART SALARY', 14, 15);

    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Microbotware Technology', 14, 21);

    doc.setFontSize(16);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 41, 59);
    doc.text(
        `ATTENDANCE REPORT - ${source === 'system' ? 'BIOMETRIC' : 'WHATSAPP'}`,
        pageWidth - 14,
        15,
        { align: 'right' }
    );

    const monthNames = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'
    ];

    doc.setFontSize(11);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text(`${monthNames[month - 1]} ${year}`, pageWidth - 14, 21, { align: 'right' });

    doc.setDrawColor(198, 63, 63);
    doc.setLineWidth(0.5);
    doc.line(14, 26, pageWidth - 14, 26);

    currentY = 33;

    previewData.forEach(({ employee, stats, dates, dailyRecords }) => {
        if (currentY > pageHeight - 65) {
            doc.addPage();
            currentY = 15;
        }

        const summaryRow = [
            'Empcode',
            employee.id,
            'Name',
            employee.name,
            'Present',
            String(stats.P),
            'WO',
            String(stats.WO),
            'HL',
            String(stats.HL),
            'LV',
            String(stats.LV),
            'Absent',
            String(stats.A),
            'Tot. Work',
            formatTime(stats.workMins)
        ];

        autoTable(doc, {
            body: [summaryRow],
            startY: currentY,
            theme: 'grid',
            styles: {
                fontSize: 7,
                cellPadding: 1.5,
                halign: 'left',
                textColor: [0, 0, 0],
                lineColor: [200, 200, 200],
                lineWidth: 0.1
            },
            columnStyles: {
                0: { fontStyle: 'bold' },
                2: { fontStyle: 'bold' },
                4: { fontStyle: 'bold', textColor: [22, 163, 74] },
                6: { fontStyle: 'bold' },
                8: { fontStyle: 'bold' },
                10: { fontStyle: 'bold' },
                12: { fontStyle: 'bold', textColor: [220, 38, 38] },
                14: { fontStyle: 'bold' }
            }
        });

        const dayRow = ['Day', ...dates.map(String)];
        const dayNameRow = ['', ...dailyRecords.map(record => record.dayName)];
        const inRow = ['IN', ...dailyRecords.map(record => record.in)];
        const outRow = ['OUT', ...dailyRecords.map(record => record.out)];
        const workRow = ['WORK', ...dailyRecords.map(record => record.work)];
        const breakRow = ['Break', ...dailyRecords.map(record => record.break)];
        const statusRow = ['Status', ...dailyRecords.map(record => record.st)];

        autoTable(doc, {
            startY: doc.lastAutoTable.finalY,
            head: [dayRow, dayNameRow],
            body: [inRow, outRow, workRow, breakRow, statusRow],
            theme: 'grid',
            pageBreak: 'avoid',
            styles: {
                fontSize: 7,
                cellPadding: 1.5,
                halign: 'center',
                textColor: [0, 0, 0],
                lineColor: [200, 200, 200],
                lineWidth: 0.1,
                overflow: 'linebreak'
            },
            headStyles: {
                fillColor: [255, 255, 255],
                textColor: [0, 0, 0],
                fontStyle: 'normal',
                halign: 'center'
            },
            columnStyles: {
                0: {
                    fontStyle: 'bold',
                    halign: 'center',
                    cellWidth: 15
                }
            },
            didParseCell: data => {
                if (data.section === 'body' && data.row.index === 4) {
                    const status = data.cell.raw;

                    if (status === 'P') data.cell.styles.textColor = [22, 163, 74];
                    if (status === 'A') data.cell.styles.textColor = [220, 38, 38];
                    if (status === 'WO') data.cell.styles.textColor = [99, 102, 241];

                    data.cell.styles.fontStyle = 'bold';
                }
            }
        });

        currentY = doc.lastAutoTable.finalY + 8;
    });

    const sourceName = source === 'system' ? 'Biometric' : 'Whatsapp';
    const filename = `Attendance_Report_${sourceName}_${monthNames[month - 1]}_${year}.pdf`;

    return {
        buffer: Buffer.from(doc.output('arraybuffer')),
        filename
    };
};

module.exports = { generateAttendancePdf };
