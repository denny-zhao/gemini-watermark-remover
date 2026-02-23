/**
 * Watermark engine main module
 * Coordinate watermark detection, alpha map calculation, and removal operations
 */

import { calculateAlphaMap } from './alphaMap.js';
import { removeWatermark } from './blendModes.js';
import BG_48_PATH from '../assets/bg_48.png';
import BG_96_PATH from '../assets/bg_96.png';

const DETECTION_ALPHA_THRESHOLD = 0.08;
const DETECTION_MARGIN_MIN = 0;
const DETECTION_MARGIN_MAX = 192;
const DETECTION_MARGIN_STEP = 4;

function getPreferredMargin(size) {
    return size === 96 ? 64 : 32;
}

function buildMarginCandidates(maxMargin, preferredMargin) {
    if (maxMargin < DETECTION_MARGIN_MIN) {
        return [];
    }

    const clampedPreferred = Math.max(
        DETECTION_MARGIN_MIN,
        Math.min(maxMargin, preferredMargin)
    );

    const candidates = [];
    const seen = new Set();
    const maxDelta = Math.max(
        clampedPreferred - DETECTION_MARGIN_MIN,
        maxMargin - clampedPreferred
    );

    for (let delta = 0; delta <= maxDelta; delta += DETECTION_MARGIN_STEP) {
        const lower = clampedPreferred - delta;
        if (lower >= DETECTION_MARGIN_MIN && !seen.has(lower)) {
            seen.add(lower);
            candidates.push(lower);
        }

        const upper = clampedPreferred + delta;
        if (upper <= maxMargin && !seen.has(upper)) {
            seen.add(upper);
            candidates.push(upper);
        }
    }

    if (!seen.has(DETECTION_MARGIN_MIN)) {
        seen.add(DETECTION_MARGIN_MIN);
        candidates.push(DETECTION_MARGIN_MIN);
    }

    if (!seen.has(maxMargin)) {
        seen.add(maxMargin);
        candidates.push(maxMargin);
    }

    return candidates;
}

/**
 * Detect watermark configuration based on image size
 * @param {number} imageWidth - Image width
 * @param {number} imageHeight - Image height
 * @returns {Object} Watermark configuration {logoSize, marginRight, marginBottom}
 */
export function detectWatermarkConfig(imageWidth, imageHeight) {
    // Gemini's watermark rules:
    // If both image width and height are greater than 1024, use 96×96 watermark
    // Otherwise, use 48×48 watermark
    if (imageWidth > 1024 && imageHeight > 1024) {
        return {
            logoSize: 96,
            marginRight: 64,
            marginBottom: 64
        };
    } else {
        return {
            logoSize: 48,
            marginRight: 32,
            marginBottom: 32
        };
    }
}

/**
 * Calculate watermark position in image based on image size and watermark configuration
 * @param {number} imageWidth - Image width
 * @param {number} imageHeight - Image height
 * @param {Object} config - Watermark configuration {logoSize, marginRight, marginBottom}
 * @returns {Object} Watermark position {x, y, width, height}
 */
export function calculateWatermarkPosition(imageWidth, imageHeight, config) {
    const { logoSize, marginRight, marginBottom } = config;

    return {
        x: imageWidth - marginRight - logoSize,
        y: imageHeight - marginBottom - logoSize,
        width: logoSize,
        height: logoSize
    };
}

/**
 * Watermark engine class
 * Coordinate watermark detection, alpha map calculation, and removal operations
 */
export class WatermarkEngine {
    constructor(bgCaptures) {
        this.bgCaptures = bgCaptures;
        this.alphaMaps = {};
        this.detectionMasks = {};
    }

    static async create() {
        const bg48 = new Image();
        const bg96 = new Image();

        await Promise.all([
            new Promise((resolve, reject) => {
                bg48.onload = resolve;
                bg48.onerror = reject;
                bg48.src = BG_48_PATH;
            }),
            new Promise((resolve, reject) => {
                bg96.onload = resolve;
                bg96.onerror = reject;
                bg96.src = BG_96_PATH;
            })
        ]);

        return new WatermarkEngine({ bg48, bg96 });
    }

    /**
     * Get alpha map from background captured image based on watermark size
     * @param {number} size - Watermark size (48 or 96)
     * @returns {Promise<Float32Array>} Alpha map
     */
    async getAlphaMap(size) {
        // If cached, return directly
        if (this.alphaMaps[size]) {
            return this.alphaMaps[size];
        }

        // Select corresponding background capture based on watermark size
        const bgImage = size === 48 ? this.bgCaptures.bg48 : this.bgCaptures.bg96;

        // Create temporary canvas to extract ImageData
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bgImage, 0, 0);

        const imageData = ctx.getImageData(0, 0, size, size);

        // Calculate alpha map
        const alphaMap = calculateAlphaMap(imageData);

        // Cache result
        this.alphaMaps[size] = alphaMap;

        return alphaMap;
    }

    /**
     * Build a sparse mask for faster watermark detection.
     * Only keep alpha pixels with enough signal to avoid noise.
     * @param {number} size - Watermark size (48 or 96)
     * @returns {Promise<Object>} Sparse detection mask
     */
    async getDetectionMask(size) {
        if (this.detectionMasks[size]) {
            return this.detectionMasks[size];
        }

        const alphaMap = await this.getAlphaMap(size);
        const rows = [];
        const cols = [];
        const minimumValues = [];

        for (let row = 0; row < size; row++) {
            for (let col = 0; col < size; col++) {
                const idx = row * size + col;
                const alpha = alphaMap[idx];
                if (alpha < DETECTION_ALPHA_THRESHOLD) {
                    continue;
                }

                rows.push(row);
                cols.push(col);
                minimumValues.push(alpha * 255);
            }
        }

        const mask = {
            rows: new Uint16Array(rows),
            cols: new Uint16Array(cols),
            minimumValues: new Float32Array(minimumValues),
            sampleCount: rows.length
        };

        this.detectionMasks[size] = mask;
        return mask;
    }

    /**
     * Score watermark candidate by lower-bound violation.
     * True watermark regions should satisfy: pixel >= alpha * 255 for most channels.
     * @param {ImageData} imageData - Full image data
     * @param {Object} mask - Sparse detection mask
     * @param {number} x - Candidate top-left x
     * @param {number} y - Candidate top-left y
     * @param {number} bestScore - Best normalized score so far for early stop
     * @returns {number} Normalized penalty (lower is better)
     */
    scoreCandidate(imageData, mask, x, y, bestScore = Number.POSITIVE_INFINITY) {
        const { data, width } = imageData;
        const { rows, cols, minimumValues, sampleCount } = mask;

        if (sampleCount === 0) {
            return Number.POSITIVE_INFINITY;
        }

        let penalty = 0;
        const cutoff = Number.isFinite(bestScore)
            ? bestScore * sampleCount * 3
            : Number.POSITIVE_INFINITY;

        for (let i = 0; i < sampleCount; i++) {
            const idx = ((y + rows[i]) * width + (x + cols[i])) * 4;
            const minValue = minimumValues[i];

            let deficit = minValue - data[idx];
            if (deficit > 0) penalty += deficit;

            deficit = minValue - data[idx + 1];
            if (deficit > 0) penalty += deficit;

            deficit = minValue - data[idx + 2];
            if (deficit > 0) penalty += deficit;

            if (penalty > cutoff) {
                return Number.POSITIVE_INFINITY;
            }
        }

        return penalty / (sampleCount * 3);
    }

    /**
     * Find best watermark position for a given logo size.
     * @param {ImageData} imageData - Full image data
     * @param {number} size - Watermark size (48 or 96)
     * @returns {Promise<Object|null>} Candidate result or null
     */
    async findBestPositionForSize(imageData, size) {
        const { width, height } = imageData;
        if (size > width || size > height) {
            return null;
        }

        const maxMarginRight = Math.min(DETECTION_MARGIN_MAX, width - size);
        const maxMarginBottom = Math.min(DETECTION_MARGIN_MAX, height - size);
        const preferredMargin = getPreferredMargin(size);

        const rightMargins = buildMarginCandidates(maxMarginRight, preferredMargin);
        const bottomMargins = buildMarginCandidates(maxMarginBottom, preferredMargin);
        if (rightMargins.length === 0 || bottomMargins.length === 0) {
            return null;
        }

        const mask = await this.getDetectionMask(size);
        let best = null;
        let bestScore = Number.POSITIVE_INFINITY;

        for (const marginRight of rightMargins) {
            const x = width - size - marginRight;
            if (x < 0) continue;

            for (const marginBottom of bottomMargins) {
                const y = height - size - marginBottom;
                if (y < 0) continue;

                const score = this.scoreCandidate(imageData, mask, x, y, bestScore);
                if (score < bestScore) {
                    bestScore = score;
                    best = {
                        size,
                        score,
                        position: { x, y, width: size, height: size },
                        config: { logoSize: size, marginRight, marginBottom }
                    };
                }
            }
        }

        if (!best) {
            return null;
        }

        // Refine around best coarse result with pixel-level search.
        const refineDelta = DETECTION_MARGIN_STEP - 1;
        const minRight = Math.max(DETECTION_MARGIN_MIN, best.config.marginRight - refineDelta);
        const maxRight = Math.min(maxMarginRight, best.config.marginRight + refineDelta);
        const minBottom = Math.max(DETECTION_MARGIN_MIN, best.config.marginBottom - refineDelta);
        const maxBottom = Math.min(maxMarginBottom, best.config.marginBottom + refineDelta);

        for (let marginRight = minRight; marginRight <= maxRight; marginRight++) {
            const x = width - size - marginRight;
            if (x < 0) continue;

            for (let marginBottom = minBottom; marginBottom <= maxBottom; marginBottom++) {
                const y = height - size - marginBottom;
                if (y < 0) continue;

                const score = this.scoreCandidate(imageData, mask, x, y, bestScore);
                if (score < bestScore) {
                    bestScore = score;
                    best = {
                        size,
                        score,
                        position: { x, y, width: size, height: size },
                        config: { logoSize: size, marginRight, marginBottom }
                    };
                }
            }
        }

        return best;
    }

    /**
     * Detect watermark size and position from image data.
     * @param {ImageData} imageData - Full image data
     * @returns {Promise<Object>} Watermark information
     */
    async detectWatermarkInfoFromImageData(imageData) {
        const { width, height } = imageData;
        const fallbackConfig = detectWatermarkConfig(width, height);
        const fallbackPosition = calculateWatermarkPosition(width, height, fallbackConfig);

        const candidates = (await Promise.all([
            this.findBestPositionForSize(imageData, 48),
            this.findBestPositionForSize(imageData, 96)
        ])).filter(Boolean);

        if (candidates.length === 0) {
            return {
                size: fallbackConfig.logoSize,
                position: fallbackPosition,
                config: fallbackConfig,
                score: Number.POSITIVE_INFINITY,
                confidence: 0,
                mode: 'fallback',
                candidateScores: {}
            };
        }

        const candidateScores = {};
        const candidateDetails = {};
        candidates.forEach((candidate) => {
            candidateScores[candidate.size] = candidate.score;
            candidateDetails[candidate.size] = {
                size: candidate.size,
                score: candidate.score,
                position: candidate.position,
                config: candidate.config
            };
        });

        candidates.sort((a, b) => a.score - b.score);
        const best = candidates[0];
        const second = candidates[1];
        const confidence = second
            ? Math.max(0, second.score - best.score)
            : Number.POSITIVE_INFINITY;

        return {
            size: best.size,
            position: best.position,
            config: best.config,
            score: best.score,
            confidence,
            mode: 'auto',
            candidateScores,
            candidateDetails
        };
    }

    /**
     * Detect watermark information for an input image.
     * @param {HTMLImageElement|HTMLCanvasElement} image - Input image
     * @returns {Promise<Object>} Watermark information
     */
    async detectWatermarkInfo(image) {
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

        return this.detectWatermarkInfoFromImageData(imageData);
    }

    /**
     * Remove watermark from image based on watermark size
     * @param {HTMLImageElement|HTMLCanvasElement} image - Input image
     * @param {Object} options - Options {watermarkInfo, returnInfo}
     * @returns {Promise<HTMLCanvasElement|Object>} Processed canvas or {canvas, watermarkInfo}
     */
    async removeWatermarkFromImage(image, options = {}) {
        const { watermarkInfo = null, returnInfo = false } = options;

        // Create canvas to process image
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d');

        // Draw original image onto canvas
        ctx.drawImage(image, 0, 0);

        // Get image data
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

        // Auto-detect watermark info unless caller provides a manual override.
        const detectedInfo = watermarkInfo || await this.detectWatermarkInfoFromImageData(imageData);
        const logoSize = detectedInfo.size || detectedInfo?.config?.logoSize;
        if (!logoSize || !detectedInfo.position) {
            throw new Error('Unable to detect watermark configuration');
        }

        // Get alpha map for watermark size
        const alphaMap = await this.getAlphaMap(logoSize);

        // Remove watermark from image data
        removeWatermark(imageData, alphaMap, detectedInfo.position);

        // Write processed image data back to canvas
        ctx.putImageData(imageData, 0, 0);

        if (returnInfo) {
            return {
                canvas,
                watermarkInfo: detectedInfo
            };
        }

        return canvas;
    }

    /**
     * Get watermark information (for display)
     * @param {number} imageWidth - Image width
     * @param {number} imageHeight - Image height
     * @returns {Object} Watermark information {size, position, config}
     */
    getWatermarkInfo(imageWidth, imageHeight) {
        const config = detectWatermarkConfig(imageWidth, imageHeight);
        const position = calculateWatermarkPosition(imageWidth, imageHeight, config);

        return {
            size: config.logoSize,
            position: position,
            config: config
        };
    }
}
