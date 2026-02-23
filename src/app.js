import { WatermarkEngine, calculateWatermarkPosition } from './core/watermarkEngine.js';
import i18n from './i18n.js';
import { loadImage, checkOriginal, getOriginalStatus, setStatusMessage, showLoading, hideLoading } from './utils.js';
import JSZip from 'jszip';
import mediumZoom from 'medium-zoom';

// global state
let engine = null;
let imageQueue = [];
let processedCount = 0;
let zoom = null;
let processingVersion = 0;
const AUTO_DETECT_MAX_SCORE = 0.12;
const AUTO_DETECT_MARGIN_TOLERANCE = 6;
const AUTO_DETECT_LARGE_SCORE = 0.05;
const AUTO_DETECT_SMALL_SCORE = 0.02;

// dom elements references
const uploadArea = document.getElementById('uploadArea');
const uploadPlaceholder = document.getElementById('uploadPlaceholder');
const fileInput = document.getElementById('fileInput');
const singlePreview = document.getElementById('singlePreview');
const multiPreview = document.getElementById('multiPreview');
const imageList = document.getElementById('imageList');
const progressText = document.getElementById('progressText');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const originalImage = document.getElementById('originalImage');
const processedSection = document.getElementById('processedSection');
const processedImage = document.getElementById('processedImage');
const originalInfo = document.getElementById('originalInfo');
const processedInfo = document.getElementById('processedInfo');
const downloadBtn = document.getElementById('downloadBtn');
const resetBtn = document.getElementById('resetBtn');
const watermarkMode = document.getElementById('watermarkMode');

function isUploadLocked() {
    return imageQueue.length === 1;
}

function setUploadAreaPreview(src = '') {
    const hasPreview = Boolean(src);
    if (uploadPlaceholder) {
        uploadPlaceholder.style.display = hasPreview ? 'none' : 'flex';
    }

    if (hasPreview) {
        originalImage.src = src;
        originalImage.classList.remove('hidden');
        uploadArea.classList.remove('cursor-pointer');
        uploadArea.classList.add('cursor-default');
    } else {
        originalImage.src = '';
        originalImage.classList.add('hidden');
        uploadArea.classList.remove('cursor-default');
        uploadArea.classList.add('cursor-pointer');
    }
}

function getSelectedWatermarkConfig() {
    const selectedMode = watermarkMode
        ? watermarkMode.querySelector('input[name="watermarkMode"]:checked')
        : null;
    if (!selectedMode) return null;

    const mode = selectedMode.value;
    if (mode === 'small') {
        return {
            logoSize: 48,
            marginRight: 32,
            marginBottom: 32
        };
    }

    return {
        logoSize: 96,
        marginRight: 64,
        marginBottom: 64
    };
}

function buildManualWatermarkInfo(width, height, config = getSelectedWatermarkConfig()) {
    if (!config) return null;

    return {
        size: config.logoSize,
        position: calculateWatermarkPosition(width, height, config),
        config,
        mode: 'manual'
    };
}

function setWatermarkMode(mode, triggerChange = false) {
    if (!watermarkMode) return false;
    const input = watermarkMode.querySelector(`input[name="watermarkMode"][value="${mode}"]`);
    if (!input) return false;
    input.checked = true;
    if (triggerChange) {
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
}

function getAutoDetectedMode(detectedInfo) {
    if (!detectedInfo || detectedInfo.mode !== 'auto') {
        return null;
    }

    const details = detectedInfo.candidateDetails || {};
    const small = details[48];
    const large = details[96];

    const isNear = (value, target) =>
        Number.isFinite(value) && Math.abs(value - target) <= AUTO_DETECT_MARGIN_TOLERANCE;

    const isSmallStrong = Boolean(
        small
        && Number.isFinite(small.score)
        && small.score <= AUTO_DETECT_SMALL_SCORE
        && isNear(small?.config?.marginRight, 32)
        && isNear(small?.config?.marginBottom, 32)
    );

    const isLargeStrong = Boolean(
        large
        && Number.isFinite(large.score)
        && large.score <= AUTO_DETECT_LARGE_SCORE
        && isNear(large?.config?.marginRight, 64)
        && isNear(large?.config?.marginBottom, 64)
    );

    if (isLargeStrong && !isSmallStrong) {
        return 'large';
    }

    if (isSmallStrong && !isLargeStrong) {
        return 'small';
    }

    if (isLargeStrong && isSmallStrong) {
        return null;
    }

    if (small && !large) {
        return small.score <= AUTO_DETECT_MAX_SCORE ? 'small' : null;
    }

    if (large && !small) {
        return large.score <= AUTO_DETECT_MAX_SCORE ? 'large' : null;
    }

    return null;
}

async function tryAutoDetectAndTrigger(item, expectedVersion = processingVersion) {
    if (getSelectedWatermarkConfig()) return false;
    if (!engine || !item) return false;

    try {
        const img = await ensureItemPrepared(item);
        if (expectedVersion !== processingVersion) return false;
        if (getSelectedWatermarkConfig()) return false;

        const detectedInfo = await engine.detectWatermarkInfo(img);
        if (expectedVersion !== processingVersion) return false;

        const mode = getAutoDetectedMode(detectedInfo);
        if (!mode) return false;

        return setWatermarkMode(mode, true);
    } catch (error) {
        console.warn('auto-detect watermark mode failed:', error);
        return false;
    }
}

function clearWatermarkSelection() {
    if (!watermarkMode) return;
    watermarkMode.querySelectorAll('input[name="watermarkMode"]').forEach((input) => {
        input.checked = false;
    });
}

function resetProcessedItem(item) {
    if (item.processedUrl) {
        URL.revokeObjectURL(item.processedUrl);
        item.processedUrl = null;
    }
    item.processedBlob = null;
}

async function ensureItemPrepared(item) {
    if (!item.originalImg) {
        item.originalImg = await loadImage(item.file);
        item.originalUrl = item.originalImg.src;
    }

    if (!item.originalCheck) {
        const check = await checkOriginal(item.file);
        const originalMessage = getOriginalStatus(check);
        item.originalCheck = {
            ...check,
            message: originalMessage,
            type: check.is_google && check.is_original ? 'success' : 'warn'
        };
    }

    return item.originalImg;
}

function updateSingleStatusMessage(item) {
    const needSelection = !getSelectedWatermarkConfig();
    const prompt = needSelection ? i18n.t('status.selectSize') : '';
    const baseMessage = item?.originalCheck?.message || '';
    const message = [baseMessage, prompt].filter(Boolean).join(' ');
    const type = baseMessage ? item.originalCheck.type : '';
    setStatusMessage(message, type);
}

/**
 * initialize the application
 */
async function init() {
    try {
        await i18n.init();
        setupLanguageSwitch();
        showLoading(i18n.t('status.loading'));

        engine = await WatermarkEngine.create();

        hideLoading();
        setupEventListeners();
        clearWatermarkSelection();
        setUploadAreaPreview('');

        zoom = mediumZoom('[data-zoomable]', {
            margin: 24,
            scrollOffset: 0,
            background: 'rgba(255, 255, 255, .6)',
        })
    } catch (error) {
        hideLoading();
        console.error('initialize error:', error);
    }
}

/**
 * setup language switch
 */
function setupLanguageSwitch() {
    const btn = document.getElementById('langSwitch');
    btn.textContent = i18n.locale === 'zh-CN' ? 'EN' : '中文';
    btn.addEventListener('click', async () => {
        const newLocale = i18n.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
        await i18n.switchLocale(newLocale);
        btn.textContent = newLocale === 'zh-CN' ? 'EN' : '中文';
        updateDynamicTexts();
    });
}

/**
 * setup event listeners
 */
function setupEventListeners() {
    uploadArea.addEventListener('click', () => {
        if (isUploadLocked()) return;
        fileInput.click();
    });
    fileInput.addEventListener('change', (e) => { void handleFileSelect(e); });

    uploadArea.addEventListener('dragover', (e) => {
        if (isUploadLocked()) return;
        e.preventDefault();
        uploadArea.classList.add('dragover');
    });

    uploadArea.addEventListener('dragleave', () => {
        if (isUploadLocked()) return;
        uploadArea.classList.remove('dragover');
    });

    uploadArea.addEventListener('drop', (e) => {
        if (isUploadLocked()) return;
        e.preventDefault();
        uploadArea.classList.remove('dragover');
        void handleFiles(Array.from(e.dataTransfer.files));
    });

    downloadAllBtn.addEventListener('click', downloadAll);
    resetBtn.addEventListener('click', reset);
    if (watermarkMode) {
        watermarkMode.addEventListener('change', () => { void onWatermarkModeChange(); });
    }
}

function reset() {
    processingVersion++;
    singlePreview.style.display = 'none';
    multiPreview.style.display = 'none';
    processedSection.style.display = 'none';
    downloadBtn.style.display = 'none';
    downloadAllBtn.style.display = 'none';
    setStatusMessage('', '');
    clearWatermarkSelection();
    setUploadAreaPreview('');
    originalInfo.innerHTML = '';

    imageQueue.forEach(item => {
        if (item.originalUrl) URL.revokeObjectURL(item.originalUrl);
        if (item.processedUrl) URL.revokeObjectURL(item.processedUrl);
    });

    imageQueue = [];
    processedCount = 0;
    fileInput.value = '';
}

async function handleFileSelect(e) {
    await handleFiles(Array.from(e.target.files));
}

async function handleFiles(files) {
    const validFiles = files.filter(file => {
        if (!file.type.match('image/(jpeg|png|webp)')) return false;
        if (file.size > 20 * 1024 * 1024) return false;
        return true;
    });

    if (validFiles.length === 0) return;

    imageQueue.forEach(item => {
        if (item.originalUrl) URL.revokeObjectURL(item.originalUrl);
        if (item.processedUrl) URL.revokeObjectURL(item.processedUrl);
    });

    const currentVersion = ++processingVersion;
    clearWatermarkSelection();
    setUploadAreaPreview('');
    originalInfo.innerHTML = '';

    imageQueue = validFiles.map((file, index) => ({
        id: Date.now() + index,
        file,
        name: file.name,
        status: 'pending',
        originalImg: null,
        originalCheck: null,
        processedBlob: null,
        originalUrl: null,
        processedUrl: null
    }));

    processedCount = 0;
    downloadAllBtn.style.display = 'none';
    processedSection.style.display = 'none';
    downloadBtn.style.display = 'none';

    if (validFiles.length === 1) {
        singlePreview.style.display = 'block';
        multiPreview.style.display = 'none';
        await prepareSinglePreview(imageQueue[0], currentVersion);
        await tryAutoDetectAndTrigger(imageQueue[0], currentVersion);
    } else {
        singlePreview.style.display = 'none';
        multiPreview.style.display = 'block';
        imageList.innerHTML = '';
        updateProgress();
        multiPreview.scrollIntoView({ behavior: 'smooth', block: 'start' });
        imageQueue.forEach(item => createImageCard(item));
        await prepareMultiPreview(currentVersion);
        await tryAutoDetectAndTrigger(imageQueue[0], currentVersion);
    }
}

async function prepareSinglePreview(item, expectedVersion = processingVersion) {
    try {
        const img = await ensureItemPrepared(item);
        if (expectedVersion !== processingVersion) return;
        setUploadAreaPreview(img.src);

        const pendingMark = '-';
        originalInfo.innerHTML = `
            <p>${i18n.t('info.size')}: ${img.width}×${img.height}</p>
            <p>${i18n.t('info.watermark')}: ${pendingMark}</p>
            <p>${i18n.t('info.position')}: ${pendingMark}</p>
        `;

        updateSingleStatusMessage(item);
    } catch (error) {
        console.error(error);
    }
}

async function prepareMultiPreview(expectedVersion = processingVersion) {
    const prepareTasks = imageQueue.map(async (item, index) => {
        const img = await ensureItemPrepared(item);
        if (expectedVersion !== processingVersion) return;
        if (index === 0) {
            setUploadAreaPreview(img.src);
        }
        const resultEl = document.getElementById(`result-${item.id}`);
        if (resultEl) {
            resultEl.src = img.src;
            zoom.attach(`#result-${item.id}`);
        }
        updateStatus(item.id, i18n.t('status.selectSize'));
        item.status = 'pending';
    });

    await Promise.all(prepareTasks);
}

async function onWatermarkModeChange() {
    if (imageQueue.length === 0) return;

    if (imageQueue.length === 1) {
        await processSingle(imageQueue[0]);
    } else {
        await processQueue();
    }
}

async function processSingle(item) {
    const selectedConfig = getSelectedWatermarkConfig();
    if (!selectedConfig) {
        updateSingleStatusMessage(item);
        return;
    }

    const currentVersion = ++processingVersion;

    try {
        const img = await ensureItemPrepared(item);
        if (currentVersion !== processingVersion) return;

        setUploadAreaPreview(img.src);
        resetProcessedItem(item);

        const manualWatermarkInfo = buildManualWatermarkInfo(img.width, img.height, selectedConfig);
        const { canvas: result, watermarkInfo } = await engine.removeWatermarkFromImage(img, {
            watermarkInfo: manualWatermarkInfo,
            returnInfo: true
        });
        if (currentVersion !== processingVersion) return;
        originalInfo.innerHTML = `
            <p>${i18n.t('info.size')}: ${img.width}×${img.height}</p>
            <p>${i18n.t('info.watermark')}: ${watermarkInfo.size}×${watermarkInfo.size}</p>
            <p>${i18n.t('info.position')}: (${watermarkInfo.position.x},${watermarkInfo.position.y})</p>
        `;
        const blob = await new Promise(resolve => result.toBlob(resolve, 'image/png'));
        if (currentVersion !== processingVersion) return;
        item.processedBlob = blob;

        item.processedUrl = URL.createObjectURL(blob);
        processedImage.src = item.processedUrl;
        processedSection.style.display = 'block';
        downloadBtn.style.display = 'flex';
        downloadBtn.onclick = () => downloadImage(item);

        processedInfo.innerHTML = `
            <p>${i18n.t('info.size')}: ${img.width}×${img.height}</p>
            <p>${i18n.t('info.status')}: ${i18n.t('info.removed')}</p>
        `;

        setStatusMessage(item?.originalCheck?.message || '', item?.originalCheck?.type || '');

        zoom.detach();
        zoom.attach('[data-zoomable]');

        processedSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
        console.error(error);
    }
}

function createImageCard(item) {
    const card = document.createElement('div');
    card.id = `card-${item.id}`;
    card.className = 'bg-white md:h-[140px] rounded-xl shadow-card border border-gray-100 overflow-hidden';
    card.innerHTML = `
        <div class="flex flex-wrap h-full">
            <div class="w-full md:w-auto h-full flex border-b border-gray-100">
                <div class="w-24 md:w-48 flex-shrink-0 bg-gray-50 p-2 flex items-center justify-center">
                    <img id="result-${item.id}" class="max-w-full max-h-24 md:max-h-full rounded" data-zoomable />
                </div>
                <div class="flex-1 p-4 flex flex-col min-w-0">
                    <h4 class="font-semibold text-sm text-gray-900 mb-2 truncate">${item.name}</h4>
                    <div class="text-xs text-gray-500" id="status-${item.id}">${i18n.t('status.pending')}</div>
                </div>
            </div>
            <div class="w-full md:w-auto ml-auto flex-shrink-0 p-2 md:p-4 flex items-center justify-center">
                <button id="download-${item.id}" class="px-4 py-2 bg-gray-900 hover:bg-gray-800 text-white rounded-lg text-xs md:text-sm hidden">${i18n.t('btn.download')}</button>
            </div>
        </div>
    `;
    imageList.appendChild(card);
}

async function processQueue() {
    const selectedConfig = getSelectedWatermarkConfig();
    if (!selectedConfig) {
        imageQueue.forEach(item => {
            item.status = 'pending';
            updateStatus(item.id, i18n.t('status.selectSize'));
        });
        return;
    }

    const currentVersion = ++processingVersion;

    await Promise.all(imageQueue.map(async item => {
        await ensureItemPrepared(item);
        if (item.processedUrl) {
            URL.revokeObjectURL(item.processedUrl);
            item.processedUrl = null;
        }
        item.processedBlob = null;
        item.status = 'pending';
        const resultEl = document.getElementById(`result-${item.id}`);
        if (resultEl) resultEl.src = item.originalImg.src;
    }));
    if (currentVersion !== processingVersion) return;

    processedCount = 0;
    updateProgress();
    downloadAllBtn.style.display = 'none';

    const concurrency = 3;
    for (let i = 0; i < imageQueue.length; i += concurrency) {
        await Promise.all(imageQueue.slice(i, i + concurrency).map(async item => {
            if (currentVersion !== processingVersion) return;
            if (item.status !== 'pending') return;

            item.status = 'processing';
            updateStatus(item.id, i18n.t('status.processing'));

            try {
                const manualWatermarkInfo = buildManualWatermarkInfo(item.originalImg.width, item.originalImg.height, selectedConfig);
                const { canvas: result, watermarkInfo } = await engine.removeWatermarkFromImage(item.originalImg, {
                    watermarkInfo: manualWatermarkInfo,
                    returnInfo: true
                });
                if (currentVersion !== processingVersion) return;
                const blob = await new Promise(resolve => result.toBlob(resolve, 'image/png'));
                if (currentVersion !== processingVersion) return;
                item.processedBlob = blob;

                item.processedUrl = URL.createObjectURL(blob);
                document.getElementById(`result-${item.id}`).src = item.processedUrl;

                item.status = 'completed';

                updateStatus(item.id, `<p>${i18n.t('info.size')}: ${item.originalImg.width}×${item.originalImg.height}</p>
            <p>${i18n.t('info.watermark')}: ${watermarkInfo.size}×${watermarkInfo.size}</p>
            <p>${i18n.t('info.position')}: (${watermarkInfo.position.x},${watermarkInfo.position.y})</p>`, true);

                const downloadBtn = document.getElementById(`download-${item.id}`);
                downloadBtn.classList.remove('hidden');
                downloadBtn.onclick = () => downloadImage(item);

                processedCount++;
                updateProgress();

                if (item?.originalCheck?.message) {
                    const statusEl = document.getElementById(`status-${item.id}`);
                    if (statusEl) statusEl.innerHTML += `<p class="inline-block mt-1 text-xs md:text-sm text-warn">${item.originalCheck.message}</p>`;
                }
            } catch (error) {
                item.status = 'error';
                updateStatus(item.id, i18n.t('status.failed'));
                console.error(error);
            }
        }));
    }

    if (currentVersion === processingVersion && processedCount > 0) {
        downloadAllBtn.style.display = 'flex';
    }
}

function updateStatus(id, text, isHtml = false) {
    const el = document.getElementById(`status-${id}`);
    if (el) el.innerHTML = isHtml ? text : text.replace(/\n/g, '<br>');
}

function updateProgress() {
    progressText.textContent = `${i18n.t('progress.text')}: ${processedCount}/${imageQueue.length}`;
}

function updateDynamicTexts() {
    if (progressText.textContent) {
        updateProgress();
    }
}

function downloadImage(item) {
    const a = document.createElement('a');
    a.href = item.processedUrl;
    a.download = `unwatermarked_${Date.now()}.png`;
    a.click();
}

async function downloadAll() {
    const completed = imageQueue.filter(item => item.status === 'completed');
    if (completed.length === 0) return;

    const zip = new JSZip();
    completed.forEach(item => {
        const filename = `unwatermarked_${Date.now()}.png`;
        zip.file(filename, item.processedBlob);
    });

    const blob = await zip.generateAsync({ type: 'blob' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `unwatermarked_${Date.now()}.zip`;
    a.click();
}

init();
