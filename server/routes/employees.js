const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Employee = require('../models/Employee');
const EmployeeAsset = require('../models/EmployeeAsset');
const Attendance = require('../models/Attendance');
const AttendanceRecord = require('../models/AttendanceRecord');
const PenaltyRecord = require('../models/PenaltyRecord');
const mockStore = require('../config/mockStore');
const { shouldUseMockStore, ensurePersistentStore, respondStorageUnavailable } = require('../config/db');
const axios = require('axios');
const { getBiometricConfigs, getBiometricCredentials } = require('../services/biometricSync');
const NameMapping = require('../models/NameMapping');

const ASSET_TYPES = new Set(['photo', 'aadhaar', 'bank', 'voterId', 'drivingLicence']);
const DOCUMENT_MIME_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_ASSET_SIZE = 5 * 1024 * 1024;

const assetKey = (employeeId, type) => `${employeeId}:${type}`;
const normalizeIdentityValue = (value) => String(value || '').trim().toLowerCase();
const normalizePhone = (value) => String(value || '').replace(/\D/g, '');

const isSameEmployee = (first, second) => {
    if (normalizeIdentityValue(first.name) !== normalizeIdentityValue(second.name)) return false;

    const firstPhone = normalizePhone(first.phone);
    const secondPhone = normalizePhone(second.phone);
    if (firstPhone && secondPhone) return firstPhone === secondPhone;

    const firstDob = normalizeIdentityValue(first.dob);
    const secondDob = normalizeIdentityValue(second.dob);
    return Boolean(
        firstDob &&
        firstDob === secondDob &&
        normalizeIdentityValue(first.joinDate) === normalizeIdentityValue(second.joinDate)
    );
};

const sanitizeFileName = (fileName = 'document') => String(fileName)
    .replace(/[\r\n"\\/]/g, '_')
    .slice(0, 180) || 'document';

const serializeAsset = (asset) => ({
    type: asset.type,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    size: asset.size,
    updatedAt: asset.updatedAt || null
});

const getAssetBuffer = (data) => {
    if (Buffer.isBuffer(data)) return data;

    if (data && typeof data.value === 'function') {
        const value = data.value(true);
        if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
            return Buffer.from(value);
        }
    }

    if (data instanceof Uint8Array) return Buffer.from(data);
    if (data?.buffer instanceof Uint8Array) return Buffer.from(data.buffer);
    return null;
};

const getEmployees = async () => {
    let employees;
    if (shouldUseMockStore()) {
        employees = [...mockStore.mockEmployees];
    } else {
        employees = await Employee.find().lean();
        if (employees.length === 0 && mockStore.mockEmployees.length > 0) {
            await Employee.insertMany(mockStore.mockEmployees, { ordered: true });
            employees = await Employee.find().lean();
        }
    }
    employees.sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true, sensitivity: 'base' }));
    return employees;
};

const syncEmployees = async (employees = []) => {
    if (!Array.isArray(employees)) {
        throw new Error('Employees must be an array.');
    }

    if (shouldUseMockStore()) {
        const employeeMap = new Map(
            mockStore.mockEmployees.map(emp => [String(emp.id), emp])
        );
        const previousIds = new Set(
            mockStore.mockEmployees.flatMap(emp => (emp.previousIds || []).map(String))
        );
        const currentIds = new Set(mockStore.mockEmployees.map(emp => String(emp.id)));

        employees.forEach(emp => {
            if (emp?.id == null) return;
            const id = String(emp.id);
            if (previousIds.has(id) && !currentIds.has(id)) return;
            const employeeData = { ...emp };
            delete employeeData.previousIds;
            employeeMap.set(id, { ...employeeMap.get(id), ...employeeData });
        });

        mockStore.mockEmployees = [...employeeMap.values()].sort((a, b) =>
            String(a.id).localeCompare(String(b.id), undefined, { numeric: true, sensitivity: 'base' })
        );
        return;
    }

    if (employees.length === 0) return;

    const validEmployees = employees.filter(emp => emp?.id != null);
    if (validEmployees.length === 0) return;

    const incomingIds = validEmployees.map(emp => String(emp.id));
    const currentEmployees = await Employee.find({
        $or: [
            { id: { $in: incomingIds } },
            { previousIds: { $in: incomingIds } }
        ]
    }).select('id previousIds').lean();
    const previousIds = new Set(currentEmployees.flatMap(emp => (emp.previousIds || []).map(String)));
    const currentIds = new Set(currentEmployees.map(emp => String(emp.id)));
    const employeesToSync = validEmployees.filter(emp => {
        const id = String(emp.id);
        return !previousIds.has(id) || currentIds.has(id);
    });
    if (employeesToSync.length === 0) return;

    await Employee.bulkWrite(
        employeesToSync.map(emp => {
            const employeeData = { ...emp };
            delete employeeData._id;
            delete employeeData.__v;
            delete employeeData.previousIds;

            return {
                updateOne: {
                    filter: { id: String(emp.id) },
                    update: { $set: employeeData },
                    upsert: true
                }
            };
        }),
        { ordered: false }
    );
};

router.get('/', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }
        res.json(await getEmployees());
    } catch (e) { next(e); }
});

router.post('/sync', async (req, res, next) => {
    try {
        const { employees } = req.body;
        if (!Array.isArray(employees)) {
            return res.status(400).json({ error: 'employees must be an array.' });
        }

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        await syncEmployees(employees);
        req.app.get('io').emit('state_changed', { type: 'employees' });
        res.json({ success: true });
    } catch (e) { next(e); }
});

router.post('/:id', async (req, res, next) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).json({ error: 'Employee ID is required.' });
        }

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const employeeData = { ...req.body, id };
        delete employeeData._id;
        delete employeeData.__v;
        delete employeeData.previousIds;

        let employee;
        if (shouldUseMockStore()) {
            const existing = mockStore.mockEmployees.find(
                item => String(item.id) === id
            );
            if (existing) {
                return res.status(409).json({ error: 'Employee ID already exists.' });
            }

            employee = { ...employeeData };
            mockStore.mockEmployees.push(employee);
            mockStore.mockEmployees.sort((a, b) =>
                String(a.id).localeCompare(String(b.id), undefined, {
                    numeric: true,
                    sensitivity: 'base'
                })
            );
        } else {
            const existing = await Employee.findOne({ id });
            if (existing) {
                return res.status(409).json({ error: 'Employee ID already exists.' });
            }

            employee = await Employee.create(employeeData);
        }

        req.app.get('io').emit('state_changed', { type: 'employees' });
        res.status(201).json({ success: true, employee });
    } catch (e) {
        if (e.code === 11000) {
            return res.status(409).json({ error: 'Employee ID already exists.' });
        }
        next(e);
    }
});

router.get('/biometric-ids', async (req, res, next) => {
    try {
        const date = new Date();
        const apiDateStr = `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;

        const configs = getBiometricConfigs();
        let uniqueBiometricIds = [];
        const seenIds = new Set();

        for (const config of configs) {
            const credentials = getBiometricCredentials(config);
            const url = `https://api.etimeoffice.com/api/DownloadInOutPunchData?Empcode=ALL&FromDate=${apiDateStr}&ToDate=${apiDateStr}`;

            try {
                const response = await axios.get(url, { headers: { 'Authorization': credentials } });
                const data = response.data.InOutPunchData || [];

                data.forEach(record => {
                    const biometricId = String(record.Empcode || '');
                    if (biometricId && !seenIds.has(biometricId)) {
                        seenIds.add(biometricId);
                        uniqueBiometricIds.push({
                            id: biometricId,
                            name: record.Name,
                            corpId: config.corpId
                        });
                    }
                });
            } catch (err) {
                console.error(`Error fetching biometric IDs from ${config.corpId}:`, err.message);
            }
        }

        // Sort by ID
        uniqueBiometricIds.sort((a, b) => a.id.localeCompare(b.id));

        res.json(uniqueBiometricIds);
    } catch (e) {
        next(e);
    }
});

router.get('/:id/assets', async (req, res, next) => {
    try {
        const { id } = req.params;
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        let assets;
        if (shouldUseMockStore()) {
            assets = Array.from(mockStore.mockEmployeeAssets.values())
                .filter(asset => asset.employeeId === id)
                .map(serializeAsset);
        } else {
            assets = await EmployeeAsset.find({ employeeId: id })
                .select('type fileName mimeType size updatedAt')
                .lean();
        }

        res.json(assets);
    } catch (e) { next(e); }
});

router.get('/:id/assets/:type', async (req, res, next) => {
    try {
        const { id, type } = req.params;
        if (!ASSET_TYPES.has(type)) {
            return res.status(400).json({ error: 'Unsupported employee document type.' });
        }
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const asset = shouldUseMockStore()
            ? mockStore.mockEmployeeAssets.get(assetKey(id, type))
            : await EmployeeAsset.findOne({ employeeId: id, type }).select('+data').lean();

        if (!asset) {
            return res.status(404).json({ error: 'Employee document not found.' });
        }

        const fileBuffer = getAssetBuffer(asset.data);
        if (!fileBuffer?.length) {
            const error = new Error('The stored employee document has no file data.');
            error.statusCode = 500;
            throw error;
        }

        res.setHeader('Content-Type', asset.mimeType);
        res.setHeader('Content-Length', fileBuffer.length);
        res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFileName(asset.fileName)}"`);
        res.end(fileBuffer);
    } catch (e) { next(e); }
});

router.put('/:id/assets/:type', async (req, res, next) => {
    try {
        const { id, type } = req.params;
        const { fileName, mimeType, data } = req.body;
        if (!ASSET_TYPES.has(type)) {
            return res.status(400).json({ error: 'Unsupported employee document type.' });
        }
        if (!fileName || !mimeType || !data) {
            return res.status(400).json({ error: 'File name, type and data are required.' });
        }

        const allowedMimeTypes = type === 'photo' ? PHOTO_MIME_TYPES : DOCUMENT_MIME_TYPES;
        if (!allowedMimeTypes.has(mimeType)) {
            return res.status(400).json({ error: type === 'photo' ? 'Photo must be a JPG, PNG or WEBP image.' : 'Document must be a PDF, JPG, PNG or WEBP file.' });
        }

        const fileBuffer = Buffer.from(data, 'base64');
        if (!fileBuffer.length || fileBuffer.length > MAX_ASSET_SIZE) {
            return res.status(400).json({ error: 'File must be smaller than 5 MB.' });
        }
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const assetData = {
            employeeId: id,
            type,
            fileName: sanitizeFileName(fileName),
            mimeType,
            size: fileBuffer.length,
            data: fileBuffer,
            updatedAt: new Date()
        };

        let savedAsset;
        if (shouldUseMockStore()) {
            mockStore.mockEmployeeAssets.set(assetKey(id, type), assetData);
            savedAsset = assetData;
        } else {
            savedAsset = await EmployeeAsset.findOneAndUpdate(
                { employeeId: id, type },
                { $set: assetData },
                { new: true, upsert: true, runValidators: true }
            ).lean();
        }

        res.json({ success: true, asset: serializeAsset(savedAsset) });
    } catch (e) { next(e); }
});


router.delete('/:id/assets/:type', async (req, res, next) => {
    try {
        const { id, type } = req.params;

        if (!ASSET_TYPES.has(type)) {
            return res.status(400).json({
                error: 'Unsupported employee document type.'
            });
        }

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        let deletedAsset;

        if (shouldUseMockStore()) {
            const key = assetKey(id, type);
            deletedAsset = mockStore.mockEmployeeAssets.get(key);

            if (!deletedAsset) {
                return res.status(404).json({
                    error: 'Employee document not found.'
                });
            }

            mockStore.mockEmployeeAssets.delete(key);
        } else {
            deletedAsset = await EmployeeAsset.findOneAndDelete({
                employeeId: id,
                type
            });

            if (!deletedAsset) {
                return res.status(404).json({
                    error: 'Employee document not found.'
                });
            }
        }

        res.json({
            success: true,
            message: 'Employee document removed successfully.',
            type
        });
    } catch (e) {
        next(e);
    }
});


router.post('/sync/biometric', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const date = new Date();
        const apiDateStr = `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;

        const configs = getBiometricConfigs();
        const biometricEmployees = [];
        const seenIds = new Set();

        for (const config of configs) {
            const credentials = getBiometricCredentials(config);
            const url = `https://api.etimeoffice.com/api/DownloadInOutPunchData?Empcode=ALL&FromDate=${apiDateStr}&ToDate=${apiDateStr}`;

            try {
                const response = await axios.get(url, { headers: { 'Authorization': credentials } });
                const data = response.data.InOutPunchData || [];

                data.forEach(record => {
                    const biometricId = String(record.Empcode || '');
                    if (biometricId && !seenIds.has(biometricId)) {
                        seenIds.add(biometricId);
                        biometricEmployees.push({
                            id: biometricId,
                            name: record.Name || `Biometric Employee ${biometricId}`,
                            role: 'Employee',
                            dept: 'Biometric',
                            salary: 0,
                            checkin: '09:00',
                            weekoffs: []
                        });
                    }
                });
            } catch (err) {
                console.error(`Error fetching biometric IDs from ${config.corpId}:`, err.message);
            }
        }

        if (biometricEmployees.length === 0) {
            return res.json({ success: true, count: 0, message: 'No biometric employees found active today.' });
        }

        // Fetch current employees to avoid overwriting existing metadata (role, dept, salary, checkin, weekoffs)
        let currentEmployees;
        if (shouldUseMockStore()) {
            currentEmployees = mockStore.mockEmployees;
        } else {
            currentEmployees = await Employee.find().lean();
        }

        const currentEmpMap = new Map(currentEmployees.map(e => [String(e.id), e]));
        const mergedEmployees = [];

        biometricEmployees.forEach(bioEmp => {
            const existing = currentEmpMap.get(String(bioEmp.id));
            if (existing) {
                // If it already exists, update name if it matches placeholder or if we want to ensure latest name, 
                // but keep all existing role, dept, salary, checkin, weekoffs etc.
                mergedEmployees.push({
                    ...existing,
                    name: existing.name || bioEmp.name
                });
            } else {
                mergedEmployees.push(bioEmp);
            }
        });

        // Also carry over current employees who are NOT in today's biometric list (so we don't delete them!)
        currentEmployees.forEach(currEmp => {
            if (!seenIds.has(String(currEmp.id))) {
                mergedEmployees.push(currEmp);
            }
        });

        await syncEmployees(mergedEmployees);
        req.app.get('io').emit('state_changed', { type: 'employees' });

        res.json({
            success: true,
            count: biometricEmployees.length,
            message: `Successfully synced ${biometricEmployees.length} employee(s) from biometric system.`
        });
    } catch (e) {
        next(e);
    }
});

router.delete('/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        if (shouldUseMockStore()) {
            const index = mockStore.mockEmployees.findIndex(emp => String(emp.id) === String(id));

            if (index === -1) {
                return res.status(404).json({ error: 'Employee not found.' });
            }

            mockStore.mockEmployees.splice(index, 1);

            for (const [key, asset] of mockStore.mockEmployeeAssets.entries()) {
                if (String(asset.employeeId) === String(id)) {
                    mockStore.mockEmployeeAssets.delete(key);
                }
            }
        } else {
            const deletedEmployee = await Employee.findOneAndDelete({ id });

            if (!deletedEmployee) {
                return res.status(404).json({ error: 'Employee not found.' });
            }

            await NameMapping.deleteOne({ empId: id });
            await EmployeeAsset.deleteMany({ employeeId: id });
        }

        req.app.get('io').emit('state_changed', { type: 'employees' });
        res.json({ success: true });
    } catch (e) {
        next(e);
    }
});

router.put('/:id', async (req, res, next) => {
    try {
        const { id } = req.params;
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const newId = String(req.body.id == null ? id : req.body.id).trim();
        if (!newId) {
            return res.status(400).json({ error: 'Employee ID is required.' });
        }

        if (newId !== String(id)) {
            const updateData = { ...req.body, id: newId };
            delete updateData._id;
            delete updateData.__v;
            delete updateData.previousIds;

            if (shouldUseMockStore()) {
                const employeeIndex = mockStore.mockEmployees.findIndex(
                    employee => String(employee.id) === String(id)
                );
                if (employeeIndex === -1) {
                    return res.status(404).json({ error: 'Employee not found.' });
                }
                const duplicateIndex = mockStore.mockEmployees.findIndex(
                    employee => String(employee.id) === newId
                );
                const sourceEmployee = mockStore.mockEmployees[employeeIndex];
                const duplicateEmployee = duplicateIndex >= 0
                    ? mockStore.mockEmployees[duplicateIndex]
                    : null;
                if (duplicateEmployee && !isSameEmployee(sourceEmployee, duplicateEmployee)) {
                    return res.status(409).json({
                        error: 'That employee ID belongs to a different employee.'
                    });
                }

                const attendanceDates = Object.entries(mockStore.mockAttendance)
                    .filter(([, records]) => records && records[id] && records[newId])
                    .map(([date]) => date);
                if (attendanceDates.length) {
                    return res.status(409).json({
                        error: 'This employee ID cannot be changed because attendance exists under both IDs for the same date.'
                    });
                }

                const oldAssets = [...mockStore.mockEmployeeAssets.entries()]
                    .filter(([, asset]) => String(asset.employeeId) === String(id));
                const oldAssetTypes = new Set(oldAssets.map(([, asset]) => asset.type));
                const hasAssetConflict = [...mockStore.mockEmployeeAssets.values()].some(
                    asset => String(asset.employeeId) === newId && oldAssetTypes.has(asset.type)
                );
                if (hasAssetConflict) {
                    return res.status(409).json({
                        error: 'This employee ID cannot be changed because a document already exists under the new ID.'
                    });
                }

                for (const [date, records] of Object.entries(mockStore.mockAttendance)) {
                    if (records && records[id]) {
                        records[newId] = records[id];
                        delete records[id];
                    }
                }
                oldAssets.forEach(([key, asset]) => {
                    mockStore.mockEmployeeAssets.delete(key);
                    asset.employeeId = newId;
                    mockStore.mockEmployeeAssets.set(assetKey(newId, asset.type), asset);
                });

                const previousIds = [...new Set([
                    ...(sourceEmployee.previousIds || []),
                    ...(duplicateEmployee?.previousIds || []),
                    String(id)
                ])];
                const updatedEmployee = {
                    ...sourceEmployee,
                    ...duplicateEmployee,
                    ...updateData,
                    id: newId,
                    previousIds
                };
                mockStore.mockEmployees = mockStore.mockEmployees
                    .filter((employee, index) => index !== employeeIndex && index !== duplicateIndex)
                    .concat(updatedEmployee);
                req.app.get('io').emit('state_changed', { type: 'employees' });
                req.app.get('io').emit('state_changed', { type: 'attendance' });
                return res.json({ success: true, employee: updatedEmployee });
            }

            const session = await mongoose.startSession();
            let updatedEmployee;
            try {
                await session.withTransaction(async () => {
                    const existingEmployee = await Employee.findOne({ id }).session(session);
                    if (!existingEmployee) {
                        const error = new Error('Employee not found.');
                        error.status = 404;
                        throw error;
                    }

                    const duplicateEmployee = await Employee.findOne({ id: newId }).session(session);
                    if (duplicateEmployee && !isSameEmployee(existingEmployee, duplicateEmployee)) {
                        const error = new Error('That employee ID belongs to a different employee.');
                        error.status = 409;
                        throw error;
                    }

                    const hasDailyConflict = async (Model) => {
                        const [conflict] = await Model.aggregate([
                            { $match: { employeeId: { $in: [String(id), newId] } } },
                            { $group: { _id: '$date', recordCount: { $sum: 1 } } },
                            { $match: { recordCount: { $gt: 1 } } },
                            { $limit: 1 }
                        ]).session(session);
                        return Boolean(conflict);
                    };

                    const moveLinkedRecords = async (Model) => {
                        const recordCount = await Model.countDocuments({ employeeId: String(id) }).session(session);
                        if (!recordCount) return;
                        await Model.updateMany(
                            { employeeId: String(id) },
                            { $set: { employeeId: newId } },
                            { session }
                        );
                    };

                    if (
                        await hasDailyConflict(Attendance) ||
                        await hasDailyConflict(AttendanceRecord)
                    ) {
                        const error = new Error(
                            'This employee ID cannot be changed because attendance exists under both IDs for the same date.'
                        );
                        error.status = 409;
                        throw error;
                    }

                    const oldAssets = await EmployeeAsset.find({ employeeId: String(id) })
                        .select('type')
                        .session(session)
                        .lean();
                    const conflictingAsset = oldAssets.length
                        ? await EmployeeAsset.findOne({
                            employeeId: newId,
                            type: { $in: oldAssets.map(asset => asset.type) }
                        }).session(session)
                        : null;
                    if (conflictingAsset) {
                        const error = new Error(
                            'This employee ID cannot be changed because a document already exists under the new ID.'
                        );
                        error.status = 409;
                        throw error;
                    }

                    const existingMapping = await NameMapping.findOne({ empId: String(id) }).session(session);
                    const duplicateMapping = duplicateEmployee
                        ? await NameMapping.findOne({ empId: newId }).session(session)
                        : null;

                    await moveLinkedRecords(Attendance);
                    await moveLinkedRecords(AttendanceRecord);
                    await moveLinkedRecords(PenaltyRecord);
                    if (oldAssets.length) {
                        await EmployeeAsset.updateMany(
                            { employeeId: String(id) },
                            { $set: { employeeId: newId } },
                            { session }
                        );
                    }
                    if (existingMapping) {
                        if (duplicateMapping) {
                            const aliases = [...duplicateMapping.aliases];
                            const existingAliases = new Set(aliases.map(alias => alias.toLowerCase()));
                            existingMapping.aliases.forEach(alias => {
                                if (!existingAliases.has(alias.toLowerCase())) aliases.push(alias);
                            });
                            await NameMapping.updateOne(
                                { empId: newId },
                                {
                                    $set: {
                                        aliases,
                                        employeeName: updateData.name || duplicateMapping.employeeName
                                    }
                                },
                                { session }
                            );
                            await NameMapping.deleteOne({ empId: String(id) }, { session });
                        } else {
                            await NameMapping.updateOne(
                                { empId: String(id) },
                                {
                                    $set: {
                                        empId: newId,
                                        employeeName: updateData.name || existingMapping.employeeName
                                    }
                                },
                                { session }
                            );
                        }
                    }

                    if (duplicateEmployee) {
                        updatedEmployee = await Employee.findOneAndUpdate(
                            { id: newId },
                            {
                                $set: updateData,
                                $addToSet: {
                                    previousIds: {
                                        $each: [
                                            ...(existingEmployee.previousIds || []),
                                            String(id)
                                        ]
                                    }
                                }
                            },
                            { new: true, runValidators: true, session }
                        );
                        await Employee.deleteOne({ id }, { session });
                    } else {
                        updatedEmployee = await Employee.findOneAndUpdate(
                            { id },
                            {
                                $set: updateData,
                                $addToSet: { previousIds: String(id) }
                            },
                            { new: true, runValidators: true, session }
                        );
                    }
                });
            } catch (error) {
                if (error.status === 404 || error.status === 409 || error.code === 11000) {
                    return res.status(error.status || 409).json({
                        error: error.status ? error.message : 'That employee ID already exists.'
                    });
                }
                return next(error);
            } finally {
                await session.endSession();
            }

            req.app.get('io').emit('state_changed', { type: 'employees' });
            req.app.get('io').emit('state_changed', { type: 'attendance' });
            return res.json({ success: true, employee: updatedEmployee });
        }

        let updatedEmployee;
        if (shouldUseMockStore()) {
            const idx = mockStore.mockEmployees.findIndex(e => String(e.id) === String(id));
            if (idx !== -1) {
                const updateData = { ...req.body };
                delete updateData._id;
                delete updateData.id;
                mockStore.mockEmployees[idx] = { ...mockStore.mockEmployees[idx], ...updateData };
                updatedEmployee = mockStore.mockEmployees[idx];
            }
        } else {
            const updateData = { ...req.body };
            delete updateData._id;
            delete updateData.id;
            updatedEmployee = await Employee.findOneAndUpdate({ id }, updateData, { new: true });
        }

        if (!updatedEmployee) {
            return res.status(404).json({ error: 'Employee not found.' });
        }

        req.app.get('io').emit('state_changed', { type: 'employees' });
        res.json({ success: true, employee: updatedEmployee });
    } catch (e) {
        next(e);
    }
});

module.exports = { route: router, getEmployees, syncEmployees };
