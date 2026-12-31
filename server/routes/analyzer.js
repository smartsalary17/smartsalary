const express = require('express');
const AttendanceRecord = require('../models/AttendanceRecord');
const PenaltyRecord = require('../models/PenaltyRecord');
const NameMapping = require('../models/NameMapping');
const Employee = require('../models/Employee');
const { ensurePersistentStore, respondStorageUnavailable, shouldUseMockStore } = require('../config/db');
const { convertAttendance, convertPenalty } = require('../utils/cocoFormat');

const { parseWhatsAppChat } = require('../parsers/whatsappParser');
const { parseAttendance } = require('../parsers/attendanceParser');
const { parsePenalty } = require('../parsers/penaltyParser');
const { normalizeDateSequence, createNameResolver } = require('../parsers/attendanceUtils');

const router = express.Router();
const mongoose = require('mongoose');
const crypto = require('crypto');
const AnalyzerFile = require('../models/AnalyzerFile');
const { mockAnalyzerFiles } = require('../config/mockStore');

const MAX_ANALYZER_FILE_SIZE = 5 * 1024 * 1024;

const AnalyzerMessage = require('../models/AnalyzerMessage');
const AnalyzerGeneratedFile = require('../models/AnalyzerGeneratedFile');
const mockStore = require('../config/mockStore');
const { getWhatsAppMessageKey } = require('../parsers/whatsappParser');

function sanitizeAnalyzerFileName(name) {
    return String(name || 'upload.txt')
        .replace(/[\\/\r\n"]/g, '_')
        .trim()
        .slice(0, 180) || 'upload.txt';
}

function sendAnalyzerFile(res, file) {
    const data = Buffer.isBuffer(file.data)
        ? file.data
        : Buffer.from(file.data || []);

    const fileName = sanitizeAnalyzerFileName(file.fileName);
    const fallbackName = fileName.replace(/[^\x20-\x7E]/g, '_');

    res.set({
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': data.length,
        'Content-Disposition': `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'X-Content-Type-Options': 'nosniff'
    });

    return res.end(data);
}

async function bulkUpsertAttendance(records) {
    if (!records.length) return 0;
    const ops = records.map(rec => ({
        updateOne: {
            filter: rec.employeeId
                ? { date: rec.date, employeeId: rec.employeeId }
                : { date: rec.date, name: rec.name },
            update: { $set: rec },
            upsert: true
        }
    }));
    const result = await AttendanceRecord.bulkWrite(ops, { ordered: false });
    return result.upsertedCount + result.modifiedCount;
}

async function autoAppendAliases(messages, mappings, employees) {
    const allNames = employees.map(e => e.name).filter(Boolean);
    const resolver = createNameResolver(allNames, mappings);
    const newAliasesMap = new Map();

    for (const msg of messages) {
        const sender = String(msg.sender || '').trim();
        if (!sender || sender.includes('+91') || sender.includes('+')) continue;
        
        const resolvedName = resolver.resolveOriginal(sender);
        if (!resolvedName) continue;
        

const matchingEmployees = employees.filter(
    e => String(e.name || '').trim().toLowerCase() === String(resolvedName || '').trim().toLowerCase()
);

if (matchingEmployees.length !== 1) continue;

const emp = matchingEmployees[0];

        // 👇 FIX: Skip if sender is exactly the employee's name (case-insensitive)
        if (sender.toLowerCase() === emp.name.toLowerCase()) continue;
        
        const existingMapping = mappings.find(m => String(m.empId) === String(emp.id));
        const existingAliases = existingMapping ? existingMapping.aliases : [];
        
        if (existingAliases.some(a => a.toLowerCase() === sender.toLowerCase())) continue;
        
        if (!newAliasesMap.has(emp.id)) newAliasesMap.set(emp.id, new Set());
        newAliasesMap.get(emp.id).add(sender);
    }

    for (const [empId, aliases] of newAliasesMap.entries()) {
        const emp = employees.find(e => String(e.id) === String(empId));
        let mapping = await NameMapping.findOne({ empId: String(empId) });
        
        if (!mapping) {
            mapping = new NameMapping({
                empId: String(empId),
                employeeName: emp.name,
                aliases: []
            });
        }
        
        let changed = false;
        aliases.forEach(alias => {
            if (!mapping.aliases.includes(alias)) {
                mapping.aliases.push(alias);
                changed = true;
            }
        });
        
        if (changed) {
            await mapping.save({ validateBeforeSave: false });
        }


        // 👇 ADD THIS: Update existing Attendance and Penalty records instantly
        // 👇 FIX: Update both employeeId and name in existing records
        for (const alias of aliases) {
            await AttendanceRecord.updateMany(
                { name: { $regex: `^${escapeRegex(alias)}$`, $options: 'i' } },
                {
                    $set: {
                        employeeId: String(empId),
                        name: emp.name,
                        originalName: alias
                    }
                }
            );
            await PenaltyRecord.updateMany(
                { name: { $regex: `^${escapeRegex(alias)}$`, $options: 'i' } },
                {
                    $set: {
                        employeeId: String(empId),
                        name: emp.name,
                        originalName: alias
                    }
                }
            );
        }
    }
}

async function bulkReplacePenalty(records) {
    if (!records.length) return 0;
    const affected = new Set();
    for (const rec of records) {
        affected.add(`${rec.name.toLowerCase()}|${rec.date}`);
    }
    const deleteOps = [...affected].map(key => {
        const [name, date] = key.split('|');
        return { name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' }, date };
    });
    if (deleteOps.length) {
        await PenaltyRecord.deleteMany({ $or: deleteOps });
    }
    await PenaltyRecord.insertMany(records, { ordered: false });
    return records.length;
}

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getMessageHash(message) {
    return crypto.createHash('sha256')
        .update(getWhatsAppMessageKey(message), 'utf8')
        .digest('hex');
}

function formatGeneratedMessage(message) {
    return `${message.date}, ${message.time} - ${message.sender}: ${message.message}`;
}

function getTimeValue(value) {
    const match = String(value || '').match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
    if (!match) return 0;

    let hour = Number(match[1]);
    const minute = Number(match[2]);
    const period = (match[3] || '').toUpperCase();

    if (period === 'PM' && hour < 12) hour += 12;
    if (period === 'AM' && hour === 12) hour = 0;

    return hour * 60 + minute;
}

function sortAnalyzerMessages(messages) {
    return messages.sort((a, b) =>
        String(a.date).localeCompare(String(b.date)) ||
        getTimeValue(a.time) - getTimeValue(b.time)
    );
}

async function getAnalyzerEmployees() {
    if (shouldUseMockStore()) {
        return [...mockStore.mockEmployees];
    }

    return Employee.find().select('id name').lean();
}

async function getAnalyzerMappings() {
    if (shouldUseMockStore()) {
        return mockStore.mockNameMappings;
    }

    return NameMapping.find().lean();
}

async function getAnalyzerHistory() {
    if (shouldUseMockStore()) {
        return [...mockStore.mockAnalyzerMessages.values()];
    }

    return AnalyzerMessage.find().lean();
}

async function replaceAnalyzerAttendance(records) {
    if (shouldUseMockStore()) {
        for (const [date, employees] of Object.entries(mockStore.mockAttendance)) {
            for (const [id, record] of Object.entries(employees)) {
                if (record?.isCoco) {
                    delete employees[id];
                }
            }

            if (Object.keys(employees).length === 0) {
                delete mockStore.mockAttendance[date];
            }
        }

        mockStore.mockAnalyzerAttendance.clear();

        for (const record of records) {
            const id = String(record.employeeId || record.name);
            mockStore.mockAnalyzerAttendance.set(`${record.date}|${id}`, record);

            if (!mockStore.mockAttendance[record.date]) {
                mockStore.mockAttendance[record.date] = {};
            }

            mockStore.mockAttendance[record.date][id] = {
                status: record.status,
                time: record.checkIn,
                outTime: record.checkOut,
                workTime: record.workTime,
                isBiometric: false,
                isCoco: true
            };
        }

        return records.length;
    }

    await AttendanceRecord.deleteMany({ source: 'coco_analyze' });

    if (records.length) {
        await AttendanceRecord.insertMany(records, { ordered: false });
    }

    return records.length;
}

async function replaceAnalyzerPenalties(records) {
    if (shouldUseMockStore()) {
        mockStore.mockAnalyzerPenalties.clear();

        records.forEach((record, index) => {
            mockStore.mockAnalyzerPenalties.set(
                `${record.date}|${record.employeeId || record.name}|${index}`,
                record
            );
        });

        return records.length;
    }

    await PenaltyRecord.deleteMany({ source: 'coco_penalty' });

    if (records.length) {
        await PenaltyRecord.insertMany(records, { ordered: false });
    }

    return records.length;
}

// Upload original Analyzer file
router.post('/files', async (req, res, next) => {
    try {
        const { fileName, data } = req.body || {};
        const safeName = sanitizeAnalyzerFileName(fileName);

        if (!safeName.toLowerCase().endsWith('.txt')) {
            return res.status(400).json({ error: 'Only .txt files are supported.' });
        }

        if (typeof data !== 'string' || !data || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
            return res.status(400).json({ error: 'Invalid file data.' });
        }

        if (data.length > Math.ceil(MAX_ANALYZER_FILE_SIZE / 3) * 4) {
            return res.status(413).json({ error: 'File must be smaller than 5 MB.' });
        }

        const buffer = Buffer.from(data, 'base64');

        if (!buffer.length || buffer.length > MAX_ANALYZER_FILE_SIZE || buffer.toString('base64') !== data) {
            return res.status(400).json({ error: 'Invalid file size or data.' });
        }

        const contentHash = crypto.createHash('sha256').update(buffer).digest('hex');

        const fileData = {
            fileName: safeName,
            mimeType: 'text/plain',
            size: buffer.length,
            contentHash,
            data: buffer
        };

        if (shouldUseMockStore()) {
            for (const existing of mockAnalyzerFiles.values()) {
                const existingBuffer = Buffer.isBuffer(existing.data)
                    ? existing.data
                    : Buffer.from(existing.data || []);

                if (
                    existing.contentHash === contentHash ||
                    (existing.size === buffer.length && existingBuffer.equals(buffer))
                ) {
                    return res.status(200).json({
                        success: true,
                        duplicate: true,
                        message: 'This file has already been uploaded.'
                    });
                }
            }

            const id = crypto.randomUUID();
            mockAnalyzerFiles.set(id, {
                _id: id,
                ...fileData,
                createdAt: new Date()
            });

            req.app.get('io').emit('state_changed', { type: 'analyzer_files' });
            return res.status(201).json({
                success: true,
                file: {
                    id,
                    fileName: safeName,
                    size: buffer.length,
                    createdAt: mockAnalyzerFiles.get(id).createdAt
                }
            });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const existing = await AnalyzerFile.findOne({ contentHash }).select('_id');

        if (existing) {
            return res.status(200).json({
                success: true,
                duplicate: true,
                message: 'This file has already been uploaded.'
            });
        }

        const legacyFiles = await AnalyzerFile.find({
            contentHash: { $exists: false },
            size: buffer.length
        }).select('+data');

        for (const existingFile of legacyFiles) {
            if (Buffer.from(existingFile.data).equals(buffer)) {
                return res.status(200).json({
                    success: true,
                    duplicate: true,
                    message: 'This file has already been uploaded.'
                });
            }
        }

        const saved = await AnalyzerFile.create(fileData);

        req.app.get('io').emit('state_changed', { type: 'analyzer_files' });
        return res.status(201).json({
            success: true,
            file: {
                id: saved._id,
                fileName: saved.fileName,
                size: saved.size,
                createdAt: saved.createdAt
            }
        });
    } catch (e) {
        if (e && e.code === 11000) {
            return res.status(200).json({
                success: true,
                duplicate: true,
                message: 'This file has already been uploaded.'
            });
        }

        next(e);
    }
});
// List uploaded original files
router.get('/files', async (req, res, next) => {
    try {
        if (shouldUseMockStore()) {
            const files = [...mockAnalyzerFiles.values()]
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
                .map(file => ({
                    id: file._id,
                    fileName: file.fileName,
                    size: file.size,
                    createdAt: file.createdAt
                }));

            return res.json({ files });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const files = await AnalyzerFile.find()
            .select('fileName size createdAt')
            .sort({ createdAt: -1 })
            .lean();

        return res.json({
            files: files.map(file => ({
                id: String(file._id),
                fileName: file.fileName,
                size: file.size,
                createdAt: file.createdAt
            }))
        });
    } catch (e) {
        next(e);
    }
});

// Download original file
router.get('/files/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        if (shouldUseMockStore()) {
            const file = mockAnalyzerFiles.get(id);
            if (!file) return res.status(404).json({ error: 'File not found.' });
            return sendAnalyzerFile(res, file);
        }

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid file ID.' });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const file = await AnalyzerFile.findById(id).select('+data');

        if (!file) return res.status(404).json({ error: 'File not found.' });

        return sendAnalyzerFile(res, file);
    } catch (e) {
        next(e);
    }
});

// Delete all uploaded Analyzer files
router.delete('/files', async (req, res, next) => {
    try {
        if (shouldUseMockStore()) {
            const deletedCount = mockAnalyzerFiles.size;
            mockAnalyzerFiles.clear();
            req.app.get('io').emit('state_changed', { type: 'analyzer_files' });
            return res.json({ success: true, deletedCount });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const result = await AnalyzerFile.deleteMany({});
        req.app.get('io').emit('state_changed', { type: 'analyzer_files' });
        return res.json({ success: true, deletedCount: result.deletedCount || 0 });
    } catch (e) {
        next(e);
    }
});
// Delete one uploaded original file
router.delete('/files/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        if (shouldUseMockStore()) {
            const deleted = mockAnalyzerFiles.delete(id);
            if (!deleted) return res.status(404).json({ error: 'File not found.' });
            req.app.get('io').emit('state_changed', { type: 'analyzer_files' });
            return res.json({ success: true });
        }

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid file ID.' });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const deleted = await AnalyzerFile.findByIdAndDelete(id);

        if (!deleted) return res.status(404).json({ error: 'File not found.' });

        req.app.get('io').emit('state_changed', { type: 'analyzer_files' });
        return res.json({ success: true });
    } catch (e) {
        next(e);
    }
});

router.get('/generated-files', async (req, res, next) => {
    try {
        if (shouldUseMockStore()) {
            const files = [...mockStore.mockAnalyzerGeneratedFiles.values()]
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
                .map(file => ({
                    id: file._id,
                    fileName: file.fileName,
                    size: file.size,
                    newMessageCount: file.newMessageCount,
                    duplicateMessageCount: file.duplicateMessageCount,
                    createdAt: file.createdAt
                }));

            return res.json({ files });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const files = await AnalyzerGeneratedFile.find()
            .select('fileName size newMessageCount duplicateMessageCount createdAt')
            .sort({ createdAt: -1 })
            .lean();

        return res.json({
            files: files.map(file => ({
                id: String(file._id),
                fileName: file.fileName,
                size: file.size,
                newMessageCount: file.newMessageCount,
                duplicateMessageCount: file.duplicateMessageCount,
                createdAt: file.createdAt
            }))
        });
    } catch (error) {
        next(error);
    }
});

router.get('/generated-files/:id', async (req, res, next) => {
    try {
        const { id } = req.params;
        let file;

        if (shouldUseMockStore()) {
            file = mockStore.mockAnalyzerGeneratedFiles.get(id);
        } else {
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid file ID.' });
            }

            if (!(await ensurePersistentStore())) {
                return await respondStorageUnavailable(res);
            }

            file = await AnalyzerGeneratedFile.findById(id).select('+data');
        }

        if (!file) {
            return res.status(404).json({ error: 'Generated file not found.' });
        }

        return sendAnalyzerFile(res, file);
    } catch (error) {
        next(error);
    }
});

router.delete('/generated-files/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        if (shouldUseMockStore()) {
            const deleted = mockStore.mockAnalyzerGeneratedFiles.delete(id);

            if (!deleted) {
                return res.status(404).json({ error: 'File not found.' });
            }
        } else {
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid file ID.' });
            }

            if (!(await ensurePersistentStore())) {
                return await respondStorageUnavailable(res);
            }

            const deleted = await AnalyzerGeneratedFile.findByIdAndDelete(id);

            if (!deleted) {
                return res.status(404).json({ error: 'File not found.' });
            }
        }

        const io = req.app.get('io');
        if (io) io.emit('state_changed', { type: 'analyzer_files' });

        return res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

router.post('/', async (req, res, next) => {
    try {
        const { text } = req.body || {};

        if (!text || !String(text).trim()) {
            return res.status(400).json({ error: 'text is required.' });
        }

        const isMock = shouldUseMockStore();

        if (!isMock && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const employees = await getAnalyzerEmployees();
        const employeeNames = employees.map(e => e.name).filter(Boolean);
        const mappings = await getAnalyzerMappings();

        let incomingMessages;

        try {
            incomingMessages = parseWhatsAppChat(String(text));

            if (!incomingMessages.length) {
                return res.status(422).json({
                    error: 'No valid WhatsApp messages found.'
                });
            }

            const normalizedDates = normalizeDateSequence(
                incomingMessages.map(m => m.date)
            );

            incomingMessages.forEach((message, index) => {
                message.date = normalizedDates[index];
            });
        } catch (error) {
            return res.status(500).json({
                error: 'Parser failed: ' + error.message
            });
        }

        const history = await getAnalyzerHistory();
        const existingHashes = new Set(history.map(message => message.hash));

        const newMessages = [];
        const incomingHashes = new Set();

        for (const message of incomingMessages) {
            const hash = getMessageHash(message);

            if (existingHashes.has(hash) || incomingHashes.has(hash)) {
                continue;
            }

            incomingHashes.add(hash);
            newMessages.push({
                ...message,
                hash
            });
        }

        const duplicateCount = incomingMessages.length - newMessages.length;

        const completeHistory = sortAnalyzerMessages([
            ...history,
            ...newMessages
        ]);

        const parserMessages = completeHistory.map((message, index) => ({
            id: String(index),
            date: message.date,
            time: message.time,
            sender: message.sender,
            message: message.message
        }));

        if (!isMock) {
            await autoAppendAliases(parserMessages, mappings, employees);
        }

        const updatedMappings = isMock
            ? mappings
            : await getAnalyzerMappings();

        const updatedMappingPayload = updatedMappings.map(m => ({
            id: m._id || m.id,
            employeeName: m.employeeName,
            empId: m.empId,
            aliases: m.aliases || []
        }));

        const attendanceData = parseAttendance(
            parserMessages,
            undefined,
            employeeNames,
            updatedMappingPayload
        );

        const penaltyData = parsePenalty(
            parserMessages,
            undefined,
            employeeNames,
            updatedMappingPayload
        );

        const attendanceRecords = convertAttendance(
            attendanceData,
            updatedMappings
        );

        const penaltyRecords = convertPenalty(
            penaltyData,
            updatedMappings
        );

        const savedAttendance = await replaceAnalyzerAttendance(attendanceRecords);
        const savedPenalty = await replaceAnalyzerPenalties(penaltyRecords);

        let generatedFile = null;

        if (newMessages.length) {
            const generatedText = sortAnalyzerMessages(
                [...newMessages]
            ).map(formatGeneratedMessage).join('\n');

            const buffer = Buffer.from(generatedText, 'utf8');
            const fileName = `New Messages - ${new Date().toISOString().slice(0, 10)}.txt`;

            if (isMock) {
                const id = crypto.randomUUID();

                const file = {
                    _id: id,
                    fileName,
                    mimeType: 'text/plain',
                    size: buffer.length,
                    data: buffer,
                    newMessageCount: newMessages.length,
                    duplicateMessageCount: duplicateCount,
                    createdAt: new Date()
                };

                mockStore.mockAnalyzerGeneratedFiles.set(id, file);

                generatedFile = {
                    id,
                    fileName,
                    size: buffer.length,
                    newMessageCount: newMessages.length,
                    duplicateMessageCount: duplicateCount
                };
            } else {
                const file = await AnalyzerGeneratedFile.create({
                    fileName,
                    mimeType: 'text/plain',
                    size: buffer.length,
                    data: buffer,
                    newMessageCount: newMessages.length,
                    duplicateMessageCount: duplicateCount
                });

                generatedFile = {
                    id: String(file._id),
                    fileName,
                    size: file.size,
                    newMessageCount: file.newMessageCount,
                    duplicateMessageCount: file.duplicateMessageCount
                };
            }
        }

        if (newMessages.length) {
            if (isMock) {
                newMessages.forEach(message => {
                    mockStore.mockAnalyzerMessages.set(message.hash, {
                        ...message,
                        createdAt: new Date()
                    });
                });
            } else {
                await AnalyzerMessage.insertMany(
                    newMessages.map(message => ({
                        hash: message.hash,
                        date: message.date,
                        time: message.time,
                        sender: message.sender,
                        message: message.message
                    })),
                    { ordered: false }
                );
            }
        }

        const io = req.app.get('io');

        if (io) {
            io.emit('state_changed', { type: 'coco_import' });
            io.emit('state_changed', { type: 'analyzer_files' });
        }

        return res.json({
            success: true,
            attendanceRows: attendanceRecords.length,
            penaltyRows: penaltyRecords.length,
            savedAttendance,
            savedPenalty,
            newMessages: newMessages.length,
            duplicateMessages: duplicateCount,
            totalMessages: completeHistory.length,
            generatedFile,
            meta: {
                rows: parserMessages.length,
                attendanceRows: attendanceData.length,
                penaltyRows: penaltyData.length
            }
        });
    } catch (error) {
        next(error);
    }
});

// DELETE route (Attendance only, Penalty untouched)
router.delete('/', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        let deletedAttendance = 0;
        let deletedPenalty = 0;

        if (shouldUseMockStore()) {
            deletedAttendance = mockStore.mockAnalyzerAttendance.size;
            deletedPenalty = mockStore.mockAnalyzerPenalties.size;

            mockStore.mockAnalyzerAttendance.clear();
            mockStore.mockAnalyzerPenalties.clear();
            mockStore.mockAnalyzerMessages.clear();
            mockStore.mockAnalyzerGeneratedFiles.clear();

            for (const [date, employees] of Object.entries(mockStore.mockAttendance)) {
                for (const [id, record] of Object.entries(employees)) {
                    if (record?.isCoco) {
                        delete employees[id];
                    }
                }

                if (Object.keys(employees).length === 0) {
                    delete mockStore.mockAttendance[date];
                }
            }
        } else {
            const attendanceResult = await AttendanceRecord.deleteMany({
                source: 'coco_analyze'
            });

            const penaltyResult = await PenaltyRecord.deleteMany({
                source: 'coco_penalty'
            });

            await AnalyzerMessage.deleteMany({});
            await AnalyzerGeneratedFile.deleteMany({});

            deletedAttendance = attendanceResult.deletedCount || 0;
            deletedPenalty = penaltyResult.deletedCount || 0;
        }

        const io = req.app.get('io');

        if (io) {
            io.emit('state_changed', { type: 'coco_import' });
            io.emit('state_changed', { type: 'analyzer_files' });
        }

        return res.json({
            success: true,
            deletedAttendance,
            deletedPenalty,
            clearedHistory: true,
            clearedGeneratedFiles: true
        });
    } catch (error) {
        next(error);
    }
});

router.get('/check', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const count = shouldUseMockStore()
            ? mockStore.mockAnalyzerAttendance.size
            : await AttendanceRecord.countDocuments({
                source: 'coco_analyze'
            });

        return res.json({ hasData: count > 0 });
    } catch (error) {
        next(error);
    }
});


// GET route to check if COCO data exists
router.get('/check', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }
        const count = await AttendanceRecord.countDocuments({ source: 'coco_analyze' });
        return res.json({ hasData: count > 0 });
    } catch (e) { next(e); }
});

module.exports = { route: router };


