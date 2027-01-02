
const { jsPDF } = require('jspdf');
const autoTableModule = require('jspdf-autotable');
const autoTable = autoTableModule.default || autoTableModule;

const AttendanceRecord = require('../models/AttendanceRecord');
const { getAttendanceMap } = require('../routes/attendance');
const { shouldUseMockStore } = require('../config/db');
const mockStore = require('../config/mockStore');

const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const parseTime = value => {
    if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) {
        return null;
    }

    const [hours, minutes] = value.split(':').map(Number);

    if (hours > 23 || minutes > 59) return null;

    return hours * 60 + minutes;
};

const formatSummaryTime = value => {
    const minutes = parseTime(value);
    if (minutes === null) return value;

    const hours = Math.floor(minutes / 60);
    const minute = minutes % 60;
    const suffix = hours >= 12 ? 'PM' : 'AM';
    const displayHour = hours % 12 || 12;

    return `${displayHour}:${String(minute).padStart(2, '0')} ${suffix}`;
};

const isInZone = (time, start, end) => (
    time !== null && time >= start && time <= end
);

const fail = (message, status = 400, code) => {
    const error = new Error(message);
    error.status = status;
    if (code) error.code = code;
    throw error;
};

const deduplicateWhatsAppRecords = records => {
    const map = new Map();

    for (const record of records) {
        const employeeId = String(record.employeeId || '').trim();
        const name = String(record.name || '').trim();
        const date = String(record.date || '').trim();
        const key = employeeId
            ? `${date}-${employeeId}`
            : `${date}-${name}`;

        if (!map.has(key)) {
            map.set(key, { ...record });
            continue;
        }

        const existing = map.get(key);

        if (record.status === 'absent') {
            map.set(key, {
                ...record,
                checkIn: '',
                checkOut: ''
            });
        } else if (!existing.checkIn && record.checkIn) {
            map.set(key, { ...record });
        }
    }

    return Array.from(map.values());
};

const sortWhatsAppRecords = records => {
    return [...records].sort((a, b) => {
        const dateCompare = String(b.date || '').localeCompare(
            String(a.date || '')
        );

        if (dateCompare !== 0) return dateCompare;

        return String(a.name || '').localeCompare(
            String(b.name || '')
        );
    });
};

const generateSummaryPdf = async ({
    source,
    month,
    year,
    dates,
    timeZones,
    employees
}) => {
    if (!['biometric', 'whatsapp'].includes(source)) {
        fail('Invalid attendance source.');
    }

    if (!Number.isInteger(month) || month < 1 || month > 12) {
        fail('Invalid month.');
    }

    if (!Number.isInteger(year) || year < 2000 || year > 9999) {
        fail('Invalid year.');
    }

    if (!Array.isArray(dates) || dates.length === 0) {
        fail('Select at least one date.');
    }

    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    const selectedDates = [...new Set(dates)].sort();

    const isValidDate = date => {
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return false;
        }

        const [dateYear, dateMonth, dateDay] = date.split('-').map(Number);
        const parsed = new Date(Date.UTC(dateYear, dateMonth - 1, dateDay));

        return parsed.toISOString().slice(0, 10) === date;
    };

    if (selectedDates.some(date =>
        !isValidDate(date) || !date.startsWith(prefix)
    )) {
        fail('Invalid selected dates.');
    }

    if (!Array.isArray(timeZones) || timeZones.length !== 3) {
        fail('Exactly three time zones are required.');
    }

    const zones = timeZones.map((zone, index) => {
        const start = parseTime(zone?.start);
        const end = parseTime(zone?.end);

        if (start === null || end === null || end < start) {
            fail('Invalid time zone.');
        }

        return {
            start,
            end,
            label: `Zone ${index + 1}\n${formatSummaryTime(zone.start)}\n- ${formatSummaryTime(zone.end)}`
        };
    });

    if (!Array.isArray(employees) || employees.length === 0) {
        fail('Select at least one employee.');
    }

    const rows = employees.map(employee => {
        const id = String(employee?.id || '').trim();
        const name = String(employee?.name || '').trim();
        const originalKey = String(employee?.key || (id || name)).trim();

        if (!originalKey || !name) {
            fail('Invalid employee selection.');
        }

        const isUnmapped = source === 'whatsapp' &&
            (!id || id.startsWith('unmapped_'));

        return {
            key: isUnmapped ? name : (id || originalKey),
            id: isUnmapped ? '-' : id,
            name,
            counts: [0, 0, 0]
        };
    });

    if (new Set(rows.map(row => row.key)).size !== rows.length) {
        fail('Duplicate employees were selected.');
    }
        
    rows.sort((a, b) => {
        if (a.id === '-' && b.id !== '-') return 1;
        if (b.id === '-' && a.id !== '-') return -1;

        return String(a.id).localeCompare(
            String(b.id),
            undefined,
            { numeric: true }
        );
    });

    const selectedDateSet = new Set(selectedDates);
    const rowMap = new Map(rows.map(row => [row.key, row]));

    if (source === 'biometric') {
        const attendanceMap = await getAttendanceMap(month, year);

        for (const date of selectedDates) {
            const dayRecords = attendanceMap[date] || {};

            for (const row of rows) {
                if (!row.id) continue;

                const record = dayRecords[row.id];

                if (!record || !record.status) continue;

                const time = parseTime(record.time);

                zones.forEach((zone, index) => {
                    if (isInZone(time, zone.start, zone.end)) {
                        row.counts[index]++;
                    }
                });
            }
        }
    } else {
        let records;

        if (shouldUseMockStore()) {
            records = [...mockStore.mockAnalyzerAttendance.values()]
                .filter(record => selectedDateSet.has(record.date));
        } else {
            records = await AttendanceRecord.find({
                date: { $in: [...selectedDateSet] }
            })
                .sort({ date: -1, name: 1 })
                .lean();
        }

        const sortedRecords = sortWhatsAppRecords(records);
        const deduplicatedRecords = deduplicateWhatsAppRecords(sortedRecords);

        for (const record of deduplicatedRecords) {
            if (!selectedDateSet.has(record.date)) continue;

            const employeeId = String(record.employeeId || '').trim();
            const name = String(record.name || '').trim();

            const isUnmapped = !employeeId ||
                employeeId.startsWith('unmapped_');

            const key = isUnmapped ? name : employeeId;
            const row = rowMap.get(key);

            if (!row) continue;

            const time = parseTime(
                typeof record.checkIn === 'string' ? record.checkIn : ''
            );

            zones.forEach((zone, index) => {
                if (isInZone(time, zone.start, zone.end)) {
                    row.counts[index]++;
                }
            });
        }
    }

    const totalCheckIns = rows.reduce(
        (sum, row) => sum + row.counts.reduce((a, b) => a + b, 0),
        0
    );

    const zoneTotals = [0, 0, 0];

    rows.forEach(row => {
        row.counts.forEach((count, index) => {
            zoneTotals[index] += count;
        });
    });

    const grandTotalDays = zoneTotals.reduce((a, b) => a + b, 0);

    const doc = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4'
    });

    const pageWidth = doc.internal.pageSize.getWidth();
    const margin = 14;
    const contentWidth = pageWidth - margin * 2;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.setTextColor(31, 41, 55);
    doc.text('MORNING BATCH ATTENDANCE', pageWidth / 2, 17, {
        align: 'center'
    });

    const metricTop = 25;
    const metricHeight = 18;
    const metricGap = 4;
    const metricWidth = (contentWidth - metricGap * 2) / 3;

    const metrics = [
        { label: 'EMPLOYEES', value: rows.length },
        { label: 'DATES RECORDED', value: selectedDates.length },
        { label: 'TOTAL CHECK-INS', value: totalCheckIns }
    ];

    metrics.forEach((metric, index) => {
        const x = margin + index * (metricWidth + metricGap);

        doc.setFillColor(243, 244, 246);
        doc.roundedRect(
            x,
            metricTop,
            metricWidth,
            metricHeight,
            1.5,
            1.5,
            'F'
        );

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7);
        doc.setTextColor(75, 85, 99);
        doc.text(metric.label, x + metricWidth / 2, metricTop + 6, {
            align: 'center'
        });

        doc.setFontSize(14);
        doc.setTextColor(31, 41, 55);
        doc.text(String(metric.value), x + metricWidth / 2, metricTop + 14, {
            align: 'center'
        });
    });

    const sectionTop = metricTop + 27;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(31, 41, 55);

    const dateText = `Month: ${MONTHS[month - 1]} ${year} (Dates: ${selectedDates
        .map(date => date.slice(-2))
        .join(', ')})`;
    const dateLines = doc.splitTextToSize(dateText, contentWidth);

    doc.text(dateLines, margin, sectionTop + 3);

    const tableStartY = sectionTop + 3 + dateLines.length * 4 + 3;

    const body = rows.map((row, index) => [
        index + 1,
        row.id || '-',
        row.name,
        ...row.counts,
        row.counts.reduce((a, b) => a + b, 0)
    ]);

    body.push([
        '',
        '',
        'Grand Total',
        ...zoneTotals,
        grandTotalDays
    ]);

    autoTable(doc, {
        startY: tableStartY,
        head: [[
            'S.No',
            'Emp ID',
            'Employee Name',
            ...zones.map(zone => zone.label),
            'Total Days'
        ]],
        body,
        theme: 'grid',
        margin: {
            left: margin,
            right: margin
        },
        styles: {
            font: 'helvetica',
            fontSize: 7,
            cellPadding: 2.2,
            lineColor: [203, 213, 225],
            lineWidth: 0.2,
            textColor: [31, 41, 55]
        },
        headStyles: {
            fillColor: [45, 54, 64],
            textColor: [255, 255, 255],
            fontStyle: 'bold',
            fontSize: 6.5,
            halign: 'center',
            valign: 'middle'
        },
        bodyStyles: {
            fillColor: [255, 255, 255]
        },
        alternateRowStyles: {
            fillColor: [248, 250, 252]
        },
        columnStyles: {
            0: { cellWidth: 12, halign: 'center' },
            1: { cellWidth: 22, halign: 'center' },
            2: { cellWidth: 'auto' },
            3: { cellWidth: 26, halign: 'center', valign: 'middle' },
            4: { cellWidth: 26, halign: 'center', valign: 'middle' },
            5: { cellWidth: 26, halign: 'center', valign: 'middle' },
            6: { cellWidth: 22, halign: 'center', valign: 'middle' }
        },
        didParseCell: data => {
            if (
                data.section === 'body' &&
                data.row.index === rows.length
            ) {
                data.cell.styles.fillColor = [229, 231, 235];
                data.cell.styles.fontStyle = 'bold';
            }
        }
    });

    const buffer = Buffer.from(doc.output('arraybuffer'));
    const filename = `Morning_Batch_Attendance_${year}_${String(month).padStart(2, '0')}.pdf`;

    return { buffer, filename };
};

module.exports = { generateSummaryPdf };
