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

        const fileData = {
            fileName: safeName,
            mimeType: 'text/plain',
            size: buffer.length,
            data: buffer
        };

        if (shouldUseMockStore()) {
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

router.post('/', async (req, res, next) => {
    try {
        const { text } = req.body;
        if (!text || !String(text).trim()) {
            return res.status(400).json({ error: 'text is required.' });
        }

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const employees = await Employee.find().select('id name').lean();
        const employeeNames = employees.map(e => e.name).filter(Boolean);
        const mappings = await NameMapping.find().lean();
        const mappingPayload = mappings.map(m => ({
            id: m._id, employeeName: m.employeeName, empId: m.empId, aliases: m.aliases || []
        }));

        let messages, attendanceData, penaltyData;
        
        try {
            messages = parseWhatsAppChat(text);
            if (!messages || messages.length === 0) {
                return res.status(422).json({ error: 'No valid WhatsApp messages found.' });
            }

            const rawDates = messages.map(m => m.date);
            const normalizedDates = normalizeDateSequence(rawDates);
            messages.forEach((m, i) => {
                m.date = normalizedDates[i];
            });

            attendanceData = parseAttendance(messages, undefined, employeeNames, mappingPayload);
            penaltyData = parsePenalty(messages, undefined, employeeNames, mappingPayload);
            
        } catch (parseErr) {
            // 👇 FIX: Properly close the catch block here
            return res.status(500).json({ error: 'Parser failed: ' + parseErr.message });
        }

        // 👇 THIS CODE SHOULD BE OUTSIDE THE TRY-CATCH
        const attendanceRecords = convertAttendance(attendanceData, mappings);
        const penaltyRecords = convertPenalty(penaltyData, mappings);
        await autoAppendAliases(messages, mappings, employees);

        const savedAttendance = await bulkUpsertAttendance(attendanceRecords);
        const savedPenalty = await bulkReplacePenalty(penaltyRecords);

        const io = req.app.get('io');
        if (io) io.emit('state_changed', { type: 'coco_import' });

        return res.json({
            success: true,
            attendanceRows: attendanceRecords.length,
            penaltyRows: penaltyRecords.length,
            savedAttendance,
            savedPenalty,
            meta: { rows: messages.length, attendanceRows: attendanceData.length, penaltyRows: penaltyData.length }
        });
    } catch (e) { 
        next(e); 
    }
});

// DELETE route (Attendance only, Penalty untouched)
router.delete('/', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }
        
        // Delete both Attendance and Penalty records
        const atDel = await AttendanceRecord.deleteMany({ source: 'coco_analyze' });
        const penDel = await PenaltyRecord.deleteMany({ source: 'coco_penalty' });
        
        const io = req.app.get('io');
        if (io) io.emit('state_changed', { type: 'coco_import' });
        
        return res.json({ 
            success: true, 
            deletedAttendance: atDel.deletedCount,
            deletedPenalty: penDel.deletedCount
        });
    } catch (e) { next(e); }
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


