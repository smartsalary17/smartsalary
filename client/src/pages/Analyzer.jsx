import React, { useState, useEffect, useRef } from 'react';
import { Upload, Loader2, Send, CheckCircle2, AlertTriangle, X, Trash2, FileText, Info, ArrowRight, Download } from 'lucide-react';
import { API_BASE } from '../context/workforceShared';
import ConfirmModal from '../components/ConfirmModal';
import { useToast } from '../context/ToastContext'; 

const getAnalyzerHeaders = () => {
    const token = localStorage.getItem('wf_auth_token');
    return token ? { Authorization: 'Bearer ' + token } : {};
};

const fileToBase64 = async (file) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const chunkSize = 0x8000;

    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }

    return btoa(binary);
};

const Analyzer = ({ setPage }) => {
    const [activeTab, setActiveTab] = useState('upload'); // 'upload' | 'paste'

    const [text, setText] = useState(() => localStorage.getItem('analyzer_text') || '');
const [uploadedFiles, setUploadedFiles] = useState([]);
const [generatedFiles, setGeneratedFiles] = useState([]);
const [previewFile, setPreviewFile] = useState(null);
const [uploading, setUploading] = useState(false);
    
    const [loading, setLoading] = useState(false);
    const [clearing, setClearing] = useState(false);
    const [hasDbData, setHasDbData] = useState(false);
    const [showClearModal, setShowClearModal] = useState(false);
    const [confirmAction, setConfirmAction] = useState({
        isOpen: false,
        title: '',
        message: '',
        confirmText: '',
        onConfirm: null
    });
    const [result, setResult] = useState(() => {
        const saved = localStorage.getItem('analyzer_result');
        return saved ? JSON.parse(saved) : null;
    });
    const [error, setError] = useState('');
    const { showToast } = useToast();
    
    const fileInputRef = useRef(null);

useEffect(() => {
    let active = true;
    const headers = getAnalyzerHeaders();

    const checkDb = async () => {
        try {
            const res = await fetch(API_BASE + '/api/analyzer/check', { headers });
            if (res.ok && active) {
                const data = await res.json();
                setHasDbData(data.hasData);
            }
        } catch (err) {
            console.error(err);
        }
    };

    const loadFiles = async () => {
        try {
            const res = await fetch(API_BASE + '/api/analyzer/files', { headers });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to load uploaded files.');
            if (active) setUploadedFiles(data.files || []);
        } catch (err) {
            if (active) showToast(err.message || 'Unable to load uploaded files.', 'error');
        }
    };

    const loadGeneratedFiles = async () => {
        try {
            const res = await fetch(API_BASE + '/api/analyzer/generated-files', { headers });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to load generated files.');
            if (active) setGeneratedFiles(data.files || []);
        } catch (err) {
            if (active) showToast(err.message || 'Unable to load generated files.', 'error');
        }
    };

    checkDb();
    loadFiles();
    loadGeneratedFiles();
    window.addEventListener('analyzer-files-updated', loadFiles);
    window.addEventListener('analyzer-files-updated', loadGeneratedFiles);

    return () => {
        active = false;
        window.removeEventListener('analyzer-files-updated', loadFiles);
        window.removeEventListener('analyzer-files-updated', loadGeneratedFiles);
    };
}, [showToast]);

useEffect(() => {
    localStorage.setItem('analyzer_text', text);

    if (result) {
        localStorage.setItem('analyzer_result', JSON.stringify(result));
    } else {
        localStorage.removeItem('analyzer_result');
    }
}, [text, result]);

useEffect(() => {
    localStorage.setItem('analyzer_text', text);

    if (result) {
        localStorage.setItem('analyzer_result', JSON.stringify(result));
    } else {
        localStorage.removeItem('analyzer_result');
    }
}, [text, result]);

const handleFiles = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    setResult(null);
    setError('');
    setUploading(true);
    try {
        for (const file of files) {
            if (!file.name.toLowerCase().endsWith('.txt')) {
                showToast(`${file.name}: Only .txt files are supported.`, 'error');
                continue;
            }

            if (!file.size || file.size > 5 * 1024 * 1024) {
                showToast(`${file.name}: File must be smaller than 5 MB.`, 'error');
                continue;
            }

            const existing = uploadedFiles.find(
                item => item.fileName.toLowerCase() === file.name.toLowerCase()
            );

            if (existing) {
                const oldRes = await fetch(
                    `${API_BASE}/api/analyzer/files/${encodeURIComponent(existing.id)}`,
                    { headers: getAnalyzerHeaders() }
                );

                if (!oldRes.ok) throw new Error(`Unable to compare ${file.name}.`);

                const oldText = await oldRes.text();
                const newText = await file.text();

                if (oldText === newText) {
                    showToast(`${file.name} already exists with the same content.`, 'info');
                    continue;
                }
            }

            const base64 = await fileToBase64(file);
            const res = await fetch(API_BASE + '/api/analyzer/files', {
                method: 'POST',
                headers: {
                    ...getAnalyzerHeaders(),
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ fileName: file.name, data: base64 })
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || `Failed to upload ${file.name}.`);

            if (existing) {
                const deleteRes = await fetch(
                    `${API_BASE}/api/analyzer/files/${encodeURIComponent(existing.id)}`,
                    { method: 'DELETE', headers: getAnalyzerHeaders() }
                );

                if (!deleteRes.ok) {
                    showToast(`${file.name} uploaded, but the previous copy could not be removed.`, 'error');
                } else {
                    showToast(`${file.name} updated with new content.`, 'success');
                }
            } else {
                showToast(`${file.name} uploaded successfully.`, 'success');
            }
        }

        const listRes = await fetch(API_BASE + '/api/analyzer/files', {
            headers: getAnalyzerHeaders()
        });
        const listData = await listRes.json();
        if (!listRes.ok) throw new Error(listData.error || 'Failed to refresh files.');

        setUploadedFiles(listData.files || []);
    } catch (err) {
        showToast(err.message || 'File upload failed.', 'error');
    } finally {
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
    }
};

const removeFile = async (file) => {
    try {
        const res = await fetch(
            `${API_BASE}/api/analyzer/files/${encodeURIComponent(file.id)}`,
            { method: 'DELETE', headers: getAnalyzerHeaders() }
        );

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to remove file.');

        setUploadedFiles(prev => prev.filter(item => item.id !== file.id));
        setResult(null);
        showToast(`${file.fileName} removed.`, 'info');
    } catch (err) {
        showToast(err.message || 'Unable to remove file.', 'error');
    }
};

const downloadFile = async (file) => {
    try {
        const res = await fetch(
            `${API_BASE}/api/analyzer/files/${encodeURIComponent(file.id)}`,
            { headers: getAnalyzerHeaders() }
        );

        if (!res.ok) {
            const data = await res.json();
            throw new Error(data.error || 'Download failed.');
        }

        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
        showToast(err.message || 'Unable to download file.', 'error');
    }
};

const getGeneratedFile = async (file) => {
    const res = await fetch(
        `${API_BASE}/api/analyzer/generated-files/${encodeURIComponent(file.id)}`,
        { headers: getAnalyzerHeaders() }
    );

    if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Unable to open generated file.');
    }

    return await res.text();
};

const previewGeneratedFile = async (file) => {
    try {
        const content = await getGeneratedFile(file);
        setPreviewFile({ ...file, content });
    } catch (err) {
        showToast(err.message || 'Preview failed.', 'error');
    }
};

const downloadGeneratedFile = async (file) => {
    try {
        const content = await getGeneratedFile(file);
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
        showToast(err.message || 'Download failed.', 'error');
    }
};

const removeGeneratedFile = async (file) => {
    try {
        const res = await fetch(
            `${API_BASE}/api/analyzer/generated-files/${encodeURIComponent(file.id)}`,
            { method: 'DELETE', headers: getAnalyzerHeaders() }
        );

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to delete generated file.');

        setGeneratedFiles(prev => prev.filter(item => item.id !== file.id));
        if (previewFile?.id === file.id) setPreviewFile(null);
        showToast(`${file.fileName} deleted. Duplicate history is retained.`, 'success');
    } catch (err) {
        showToast(err.message || 'Unable to delete generated file.', 'error');
    }
};

    const clearUpload = () => {
        setUploadedFiles([]);
        setResult(null);
        setError('');
        if (fileInputRef.current) fileInputRef.current.value = '';
        showToast('Uploaded files cleared.', 'info');
    };

    const clearPaste = () => {
        setText('');
        setResult(null);
        setError('');
        localStorage.removeItem('analyzer_text');
        showToast('Pasted text cleared.', 'info');
    };

    const clearAll = () => {
        setUploadedFiles([]);
        setGeneratedFiles([]);
        setPreviewFile(null);
        setText('');
        setResult(null);
        setError('');
        localStorage.removeItem('analyzer_text');
        localStorage.removeItem('analyzer_result');
        if (fileInputRef.current) fileInputRef.current.value = '';
        showToast('All files and text cleared.', 'info');
    };

const handleClearDatabase = async () => {
    setClearing(true);

    try {
        const res = await fetch(API_BASE + '/api/analyzer', {
            method: 'DELETE',
            headers: getAnalyzerHeaders()
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Clear failed.');

        const fileRes = await fetch(API_BASE + '/api/analyzer/files', {
            method: 'DELETE',
            headers: getAnalyzerHeaders()
        });

        const fileData = await fileRes.json();

        if (!fileRes.ok) {
            const listRes = await fetch(API_BASE + '/api/analyzer/files', {
                headers: getAnalyzerHeaders()
            });
            const listData = await listRes.json();
            if (listRes.ok) setUploadedFiles(listData.files || []);

            setHasDbData(false);
            throw new Error('Attendance and penalty data were deleted, but some uploaded files could not be cleared.');
        }

        clearAll();
        setHasDbData(false);

        showToast(
            `Deleted ${data.deletedAttendance} attendance, ${data.deletedPenalty} penalty rows and ${fileData.deletedCount} uploaded files.`,
            'success'
        );
    } catch (err) {
        showToast(err.message || 'Failed to clear data.', 'error');
    } finally {
        setClearing(false);
    }
};

const handleAnalyze = async () => {
    setLoading(true);
    setError('');
    setResult(null);

    try {
        let contentToAnalyze = text;

        if (activeTab === 'upload') {
            if (!uploadedFiles.length) {
                throw new Error('Please upload at least one file.');
            }

            const fileContents = await Promise.all(uploadedFiles.map(async file => {
                const res = await fetch(
                    `${API_BASE}/api/analyzer/files/${encodeURIComponent(file.id)}`,
                    { headers: getAnalyzerHeaders() }
                );

                if (!res.ok) throw new Error(`Unable to read ${file.fileName}.`);
                return res.text();
            }));

            contentToAnalyze = fileContents.join('\n\n');
        }

        if (!contentToAnalyze.trim()) {
            throw new Error('Please provide WhatsApp text to analyze.');
        }

        const res = await fetch(API_BASE + '/api/analyzer', {
            method: 'POST',
            headers: {
                ...getAnalyzerHeaders(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ text: contentToAnalyze, type: 'whatsapp' })
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);

        setResult(data);
        setHasDbData(true);
        const generatedRes = await fetch(API_BASE + '/api/analyzer/generated-files', {
            headers: getAnalyzerHeaders()
        });
        const generatedData = await generatedRes.json();
        if (!generatedRes.ok) {
            throw new Error(generatedData.error || 'Failed to refresh generated files.');
        }
        setGeneratedFiles(generatedData.files || []);

        showToast('Analysis completed and saved to Database!', 'success');
    } catch (err) {
        setError(err.message || 'Analysis failed.');
        showToast(err.message || 'Analysis failed. Please check the data.', 'error');
    } finally {
        setLoading(false);
    }
};

    const hasContent = activeTab === 'upload' ? uploadedFiles.length > 0 : text.trim().length > 0;

    return (
        <div className="pg active" style={{ maxWidth: '900px', margin: '0 auto', paddingBottom: '3rem' }}>
            
            {/* Header Area */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '2rem' }}>
                <div>
                    <h2 style={{ fontSize: '1.8rem', fontWeight: 700, margin: '0 0 0.5rem 0', color: 'var(--text-primary)' }}>
                        WhatsApp Analyzer
                    </h2>
                    <p style={{ color: 'var(--text-secondary)', margin: 0, fontSize: '0.95rem' }}>
                        Extract attendance and penalties effortlessly from chat logs.
                    </p>
                </div>
            </div>

            {/* Main Card */}
            <div style={{ 
                background: 'var(--card-bg)', 
                borderRadius: '16px', 
                border: '1px solid var(--border-color)',
                boxShadow: '0 8px 30px rgba(0,0,0,0.04)',
                overflow: 'hidden'
            }}>
                
                {/* Modern Tabs */}
                <div style={{ display: 'flex', padding: '1rem 1.5rem 0 1.5rem', gap: '0.5rem', borderBottom: '1px solid var(--border-color)', background: 'var(--bg-secondary)' }}>
                    <button 
                        onClick={() => setActiveTab('upload')} 
                        style={{
                            padding: '0.8rem 1.5rem',
                            background: activeTab === 'upload' ? 'var(--card-bg)' : 'transparent',
                            border: '1px solid var(--border-color)',
                            borderBottom: activeTab === 'upload' ? '1px solid var(--card-bg)' : '1px solid transparent',
                            borderTopLeftRadius: '10px', borderTopRightRadius: '10px',
                            color: activeTab === 'upload' ? 'var(--primary)' : 'var(--text-secondary)',
                            fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px',
                            marginBottom: '-1px', transition: 'all 0.2s'
                        }}
                    >
                        <Upload size={18} /> Upload File
                    </button>
                    <button 
                        onClick={() => setActiveTab('paste')} 
                        style={{
                            padding: '0.8rem 1.5rem',
                            background: activeTab === 'paste' ? 'var(--card-bg)' : 'transparent',
                            border: '1px solid var(--border-color)',
                            borderBottom: activeTab === 'paste' ? '1px solid var(--card-bg)' : '1px solid transparent',
                            borderTopLeftRadius: '10px', borderTopRightRadius: '10px',
                            color: activeTab === 'paste' ? 'var(--primary)' : 'var(--text-secondary)',
                            fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px',
                            marginBottom: '-1px', transition: 'all 0.2s'
                        }}
                    >
                        <FileText size={18} /> Paste Text
                    </button>
                </div>

                <div style={{ padding: '2rem' }}>
                    
                    {/* UPLOAD TAB CONTENT */}
                    {activeTab === 'upload' && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
                            
                            {/* Beautiful Dropzone */}
                            <div style={{ 
                                position: 'relative', border: '2px dashed var(--border-color)', borderRadius: '16px', 
                                padding: '3rem 2rem', textAlign: 'center', background: 'var(--bg-secondary)', transition: 'all 0.2s'
                            }}>
                                <div style={{ width: '64px', height: '64px', background: 'rgba(59, 130, 246, 0.1)', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 1rem auto' }}>
                                    {uploading ? (
    <Loader2 size={32} className="animate-spin" style={{ color: 'var(--primary)' }} />
) : (
    <Upload size={32} style={{ color: 'var(--primary)' }} />
)}
                                </div>
                                <h3 style={{ margin: '0 0 0.5rem 0', fontSize: '1.1rem', color: 'var(--text-primary)' }}>{uploading ? 'Uploading files...' : 'Click or drag files to upload'}</h3>
                                <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', margin: 0 }}>Supports .txt files (Multiple allowed)</p>
                                <input ref={fileInputRef} type="file" accept=".txt" multiple onChange={handleFiles} disabled={uploading} style={{ position: 'absolute', inset: 0, opacity: 0, cursor: uploading ? 'not-allowed' : 'pointer' }} />
                            </div>

{/* Modern Uploaded Files List */}
{uploadedFiles.length > 0 && (
    <div style={{ marginTop: '0.5rem' }}>
<div style={{
    display: 'flex',
    alignItems: 'center',
    gap: '0.75rem',
    marginBottom: '1rem'
}}>
    <div>
        <h4 style={{
            margin: 0,
            fontSize: '0.95rem',
            fontWeight: 700,
            color: 'var(--text-primary)'
        }}>
            Uploaded Files
        </h4>
        <p style={{
            margin: '4px 0 0',
            fontSize: '0.8rem',
            color: 'var(--text-secondary)'
        }}>
            {uploadedFiles.length} file{uploadedFiles.length !== 1 ? 's' : ''} ready for analysis
        </p>
    </div>
</div>
        <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',
            gap: '0.85rem'
        }}>
            {uploadedFiles.map((file, index) => (
                <div
                    key={file.id}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '12px',
                        padding: '14px',
                        background: 'var(--bg-secondary)',
                        border: '1px solid var(--border-color)',
                        borderRadius: '12px',
                        transition: 'border-color 0.2s, transform 0.2s'
                    }}
                >
                    <div style={{
                        width: '44px',
                        height: '44px',
                        flexShrink: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        borderRadius: '10px',
                        background: 'rgba(59,130,246,0.1)',
                        color: 'var(--primary)'
                    }}>
                        <FileText size={21} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                        <p style={{
                            margin: 0,
                            fontSize: '0.88rem',
                            fontWeight: 600,
                            color: 'var(--text-primary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                        }} title={file.fileName}>
                            {file.fileName}
                        </p>
                        <div style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px',
                            marginTop: '6px'
                        }}>
                            <CheckCircle2 size={13} color="var(--success)" />
                            <span style={{
                                fontSize: '0.75rem',
                                color: 'var(--success)',
                                fontWeight: 500
                            }}>
                                Ready for analysis
                            </span>
                            
                        </div>
                    </div>

                    {/* <button
                        onClick={() => downloadFile(file)}
                        title={`Download ${file.fileName}`}
                        aria-label={`Download ${file.fileName}`}
                        style={{
                            width: '36px',
                            height: '36px',
                            flexShrink: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            background: 'rgba(59,130,246,0.08)',
                            border: '1px solid rgba(59,130,246,0.18)',
                            borderRadius: '10px',
                            color: 'var(--primary)',
                            cursor: 'pointer',
                            padding: 0
                        }}
                    >
                        <Download size={17} />
                    </button> */}

<button
    onClick={() => setConfirmAction({
        isOpen: true,
        title: 'Remove File?',
        message: `Are you sure you want to remove "${file.fileName}" from shared storage?`,
        confirmText: 'Yes, Remove',
        onConfirm: async () => {
            setConfirmAction(prev => ({ ...prev, isOpen: false }));
            await removeFile(file);
        }
    })}
    title={`Remove ${file.fileName}`}
    aria-label={`Remove ${file.fileName}`}
    style={{
        width: '36px',
        height: '36px',
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(239,68,68,0.08)',
        border: '1px solid rgba(239,68,68,0.18)',
        borderRadius: '10px',
        color: 'var(--danger)',
        cursor: 'pointer',
        padding: 0,
        transition: 'all 0.2s',
        overflow: 'hidden'
    }}
    onMouseEnter={e => {
        e.currentTarget.style.background = 'rgba(239,68,68,0.18)';
        e.currentTarget.style.borderColor = 'var(--danger)';
    }}
    onMouseLeave={e => {
        e.currentTarget.style.background = 'rgba(239,68,68,0.08)';
        e.currentTarget.style.borderColor = 'rgba(239,68,68,0.18)';
    }}
>
    <Trash2 size={17} />
</button>

                </div>
            ))}
        </div>
    </div>
)}

                            {generatedFiles.length > 0 && (
                                <div style={{ marginTop: '0.5rem' }}>
                                    <div style={{ marginBottom: '1rem' }}>
                                        <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700, color: 'var(--text-primary)' }}>Generated Files</h4>
                                        <p style={{ margin: '4px 0 0', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Files containing only newly detected messages</p>
                                    </div>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: '0.85rem' }}>
                                        {generatedFiles.map(file => (
                                            <div key={file.id} style={{ padding: '14px', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '12px' }}>
                                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                                    <FileText size={21} color="var(--primary)" />
                                                    <div style={{ flex: 1, minWidth: 0 }}>
                                                        <p title={file.fileName} style={{ margin: 0, fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.fileName}</p>
                                                        <p style={{ margin: '5px 0 0', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>{file.newMessageCount || 0} new · {file.duplicateMessageCount || 0} duplicate</p>
                                                    </div>
                                                </div>
                                                <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
                                                    <button onClick={() => previewGeneratedFile(file)} style={{ flex: 1, padding: '8px', border: '1px solid var(--border-color)', borderRadius: '8px', background: 'var(--card-bg)', color: 'var(--text-primary)', cursor: 'pointer' }}>Preview</button>
                                                    <button onClick={() => downloadGeneratedFile(file)} title="Download file" style={{ padding: '8px 10px', border: '1px solid var(--border-color)', borderRadius: '8px', background: 'var(--card-bg)', color: 'var(--primary)', cursor: 'pointer' }}><Download size={16} /></button>
                                                    <button onClick={() => setConfirmAction({
                                                        isOpen: true,
                                                        title: 'Delete Generated File?',
                                                        message: `Delete "${file.fileName}"? Duplicate history will be retained.`,
                                                        confirmText: 'Yes, Delete',
                                                        onConfirm: async () => {
                                                            setConfirmAction(prev => ({ ...prev, isOpen: false }));
                                                            await removeGeneratedFile(file);
                                                        }
                                                    })} title="Delete generated file" style={{ padding: '8px 10px', border: '1px solid rgba(239,68,68,0.18)', borderRadius: '8px', background: 'rgba(239,68,68,0.08)', color: 'var(--danger)', cursor: 'pointer' }}><Trash2 size={16} /></button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                    {previewFile && (
                                        <div style={{ marginTop: '1rem', padding: '1rem', border: '1px solid var(--border-color)', borderRadius: '12px', background: 'var(--bg-secondary)' }}>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', marginBottom: '0.75rem' }}>
                                                <strong style={{ color: 'var(--text-primary)', fontSize: '0.9rem' }}>{previewFile.fileName}</strong>
                                                <button onClick={() => setPreviewFile(null)} title="Close preview" style={{ border: 'none', background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer' }}><X size={18} /></button>
                                            </div>
                                            <pre style={{ margin: 0, maxHeight: '320px', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '0.8rem', color: 'var(--text-primary)', fontFamily: 'monospace' }}>{previewFile.content}</pre>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* PASTE TAB CONTENT */}
                    {activeTab === 'paste' && (
                        <div>
                            <textarea 
                                value={text} 
                                onChange={(e) => setText(e.target.value)} 
                                placeholder="Paste your WhatsApp chat history here..." 
                                style={{ 
                                    minHeight: '250px', width: '100%', padding: '1.5rem', fontFamily: 'monospace', fontSize: '0.9rem',
                                    background: 'var(--bg-secondary)', color: 'var(--text-primary)', 
                                    border: '1px solid var(--border-color)', borderRadius: '12px', resize: 'vertical'
                                }} 
                            />
                            {text && (
                                <div style={{ textAlign: 'right', marginTop: '1rem' }}>
                                    <button 
                                        onClick={() => setConfirmAction({
                                            isOpen: true, title: 'Clear Text?', message: 'Are you sure you want to clear the pasted text?', confirmText: 'Yes, Clear',
                                            onConfirm: () => { clearPaste(); setConfirmAction(prev => ({ ...prev, isOpen: false })); }
                                        })}
                                        style={{ background: 'none', border: 'none', color: 'var(--danger)', cursor: 'pointer', fontWeight: 600, fontSize: '0.85rem' }}
                                    >
                                        Clear Text
                                    </button>
                                </div>
                            )}
                        </div>
                    )}

                    {error && (
                        <div style={{ marginTop: '1.5rem', padding: '1rem', background: 'rgba(239,68,68,0.1)', borderRadius: '12px', display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--danger)' }}>
                            <AlertTriangle size={20} />
                            <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>{error}</span>
                        </div>
                    )}

                    {/* DASHBOARD RESULT SECTION */}
                    {result && (
                        <div style={{ marginTop: '2rem', padding: '1.5rem', borderRadius: '16px', background: 'linear-gradient(to right bottom, rgba(34,197,94,0.08), transparent)', border: '1px solid rgba(34,197,94,0.3)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '1.5rem' }}>
                                <CheckCircle2 size={24} color="var(--success)" />
                                <h3 style={{ margin: 0, fontSize: '1.2rem', color: 'var(--success)' }}>Analysis Successful</h3>
                            </div>
                            
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '1.5rem' }}>
                                <div style={{ background: 'var(--card-bg)', padding: '1.2rem', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
                                    <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Attendance Rows</p>
                                    <p style={{ margin: '0.5rem 0 0 0', fontSize: '1.8rem', fontWeight: 700, color: 'var(--primary)' }}>{result.attendanceRows}</p>
                                </div>
                                <div style={{ background: 'var(--card-bg)', padding: '1.2rem', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
                                    <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Penalty Rows</p>
                                    <p style={{ margin: '0.5rem 0 0 0', fontSize: '1.8rem', fontWeight: 700, color: 'var(--primary)' }}>{result.penaltyRows}</p>
                                </div>
                            </div>

                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                                    <Info size={14} style={{ display: 'inline', verticalAlign: 'text-bottom', marginRight: '4px' }}/>
                                    Saved to DB: Attendance = {result.savedAttendance}, Penalty = {result.savedPenalty}
                                </p>
                                <button 
                                    onClick={() => { localStorage.setItem('default_report_source', 'whatsapp'); setPage('reports'); }} 
                                    style={{ background: 'var(--success)', color: 'white', border: 'none', padding: '0.6rem 1.2rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}
                                >
                                    View Reports <ArrowRight size={16} />
                                </button>
                            </div>
                        </div>
                    )}
                </div>

                {/* Footer Action Bar */}
                <div style={{ padding: '1.5rem 2rem', background: 'var(--bg-secondary)', borderTop: '1px solid var(--border-color)', display: 'flex', justifyContent: 'flex-end', gap: '1rem' }}>
                    {(hasDbData || uploadedFiles.length > 0 || generatedFiles.length > 0 || text) && (
                        <button 
                            onClick={() => setShowClearModal(true)}
                            disabled={clearing || loading}
                            style={{ padding: '0.8rem 1.5rem', background: 'transparent', color: 'var(--danger)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: '8px', cursor: clearing || loading ? 'not-allowed' : 'pointer', fontWeight: 600, opacity: clearing || loading ? 0.6 : 1, display: 'flex', alignItems: 'center', gap: '8px' }}
                        >
                            {clearing
                                ? <Loader2 size={18} style={{ animation: 'spin 1s linear infinite' }} />
                                : <Trash2 size={18} />
                            }
                            Clear
                        </button>
                    )}
                    <button 
                        onClick={handleAnalyze} 
                        disabled={loading || clearing || !hasContent}
                        style={{ 
                            padding: '0.8rem 2rem', 
                            background: hasContent ? 'var(--primary)' : 'var(--border-color)', 
                            color: hasContent ? 'white' : 'var(--text-secondary)', 
                            border: 'none', borderRadius: '8px', cursor: hasContent ? 'pointer' : 'not-allowed', 
                            fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px',
                            boxShadow: hasContent ? '0 4px 12px rgba(59, 130, 246, 0.3)' : 'none',
                            transition: 'all 0.2s'
                        }}
                    >
                        {loading ? <><Loader2 size={18} style={{ animation: 'spin 1s linear infinite' }} /> Analyzing...</> : <><Send size={18} /> Analyze Data</>}
                    </button>
                </div>
            </div>

            {/* DB Delete Confirm Modal */}
            <ConfirmModal
                isOpen={showClearModal}
                title="Delete Data?"
                message="This will delete WhatsApp attendance and penalty data, original uploaded files, generated files, duplicate message history, and pasted text. Biometric data is not affected. Continue?"
                confirmText="Yes, Delete Data"
                onConfirm={() => {
                    setShowClearModal(false);
                    handleClearDatabase();
                }}
                onCancel={() => setShowClearModal(false)}
                danger={true}
            />

            {/* Generic Action Confirm Modal */}
            <ConfirmModal
                isOpen={confirmAction.isOpen}
                title={confirmAction.title}
                message={confirmAction.message}
                confirmText={confirmAction.confirmText}
                onConfirm={confirmAction.onConfirm}
                onCancel={() => setConfirmAction(prev => ({ ...prev, isOpen: false }))}
                danger={true}
            />

        </div>
    );
};

export default Analyzer;


