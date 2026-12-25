const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const { BOARD } = require("../config");
const { CALIBRATION_FILE } = require("./paths");
const { FARMING_DEFAULTS } = require("./defaults");

const DEFAULT_WINDOW_TITLE = FARMING_DEFAULTS.windowTitle;
const DEFAULT_TIMING = FARMING_DEFAULTS.timing;
const SAME_BOARD_MAX_DIFF = FARMING_DEFAULTS.sameBoardMaxDiff;
const CELL_DETECTION = FARMING_DEFAULTS.cellDetection;

function isValidRect(rect) {
    return Boolean(
        rect &&
        typeof rect === "object" &&
        Number.isFinite(rect.left) &&
        Number.isFinite(rect.top) &&
        Number.isFinite(rect.width) &&
        Number.isFinite(rect.height) &&
        rect.width >= 50 &&
        rect.height >= 50
    );
}

function normalizeRect(rect) {
    return {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
    };
}

function loadCalibration({ required = false } = {}) {
    if (!fs.existsSync(CALIBRATION_FILE)) {
        if (required) {
            throw new Error(
                "No calibration.json found. Run `node calibrate.js` first " +
                "before farming multiple consecutive puzzles."
            );
        }
        return null;
    }

    const raw = JSON.parse(fs.readFileSync(CALIBRATION_FILE, "utf8"));
    return {
        windowTitle: raw.windowTitle || DEFAULT_WINDOW_TITLE,
        windowCheckEnabled: raw.windowCheckEnabled !== false,
        windowRect: isValidRect(raw.windowRect) ? normalizeRect(raw.windowRect) : null,
        boardRect: isValidRect(raw.boardRect) ? normalizeRect(raw.boardRect) : { ...BOARD },
        banner: raw.banner || null,
        done: raw.done || null,
        playAgain: raw.playAgain || null,
        animationSkipPoint: raw.animationSkipPoint || null,
        baselines: raw.baselines || {},
        timing: {
            ...DEFAULT_TIMING,
            ...(raw.timing || {})
        },
        calibratedAt: raw.calibratedAt || null,
        boardRectUpdatedAt: raw.boardRectUpdatedAt || null
    };
}

function resolveBoardRect(calibration = null) {
    if (isValidRect(calibration?.boardRect)) {
        return normalizeRect(calibration.boardRect);
    }

    const loaded = loadCalibration({ required: false });
    if (isValidRect(loaded?.boardRect)) {
        return normalizeRect(loaded.boardRect);
    }

    return normalizeRect(BOARD);
}

function hasBoardRectChanged(rectA, rectB, { posTol = 2, sizeTol = 2 } = {}) {
    if (!isValidRect(rectA) || !isValidRect(rectB)) return true;
    return (
        Math.abs(Math.round(rectB.left - rectA.left)) > posTol ||
        Math.abs(Math.round(rectB.top - rectA.top)) > posTol ||
        Math.abs(Math.round(rectB.width - rectA.width)) > sizeTol ||
        Math.abs(Math.round(rectB.height - rectA.height)) > sizeTol
    );
}

function isRidgePixel(a, center, b, minDelta) {
    const da = a - center;
    const db = b - center;
    return da * db > 0 && Math.min(Math.abs(da), Math.abs(db)) >= minDelta;
}

function medianValue(values) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function buildGridRidgeMaps(data, width, height, channels, ridgeMin) {
    const total = width * height;
    const vMap = new Uint8Array(total);
    const hMap = new Uint8Array(total);
    const d1 = 4;
    const d2 = 6;

    for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = d1; x < width - d1; x++) {
            const idx = rowOff + x;
            const c = data[idx * channels];
            const hit =
                isRidgePixel(data[(idx - d1) * channels], c, data[(idx + d1) * channels], ridgeMin) ||
                (x >= d2 &&
                    x < width - d2 &&
                    isRidgePixel(data[(idx - d2) * channels], c, data[(idx + d2) * channels], ridgeMin));
            if (hit) vMap[idx] = 1;
        }
    }

    for (let y = d1; y < height - d1; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            const idx = rowOff + x;
            const c = data[idx * channels];
            const hit =
                isRidgePixel(
                    data[(idx - d1 * width) * channels],
                    c,
                    data[(idx + d1 * width) * channels],
                    ridgeMin
                ) ||
                (y >= d2 &&
                    y < height - d2 &&
                    isRidgePixel(
                        data[(idx - d2 * width) * channels],
                        c,
                        data[(idx + d2 * width) * channels],
                        ridgeMin
                    ));
            if (hit) hMap[idx] = 1;
        }
    }

    return { vMap, hMap };
}

function findLineSegments(map, width, height, { horizontal, minLen, maxGap, minDensity }) {
    const outerLimit = horizontal ? height : width;
    const innerLimit = horizontal ? width : height;
    const raw = [];

    for (let outer = 0; outer < outerLimit; outer++) {
        let active = false;
        let start = 0;
        let end = 0;
        let hits = 0;
        let gap = 0;

        for (let inner = 0; inner < innerLimit; inner++) {
            const idx = horizontal ? outer * width + inner : inner * width + outer;
            if (map[idx]) {
                if (!active) {
                    active = true;
                    start = inner;
                    end = inner;
                    hits = 1;
                    gap = 0;
                } else {
                    end = inner;
                    hits++;
                    gap = 0;
                }
            } else if (active) {
                gap++;
                if (gap > maxGap) {
                    const len = end - start + 1;
                    if (len >= minLen && hits / len >= minDensity) {
                        raw.push({ pos: outer, start, end, len, hits });
                    }
                    active = false;
                }
            }
        }

        if (active) {
            const len = end - start + 1;
            if (len >= minLen && hits / len >= minDensity) {
                raw.push({ pos: outer, start, end, len, hits });
            }
        }
    }

    // Merge neighboring parallel rows/columns belonging to the same border line
    raw.sort((a, b) => a.pos - b.pos || b.hits - a.hits);
    const merged = [];

    for (const seg of raw) {
        let joined = false;
        for (let i = merged.length - 1; i >= 0; i--) {
            const cur = merged[i];
            if (seg.pos - cur.maxPos > 4) break;

            const overlap = Math.min(cur.end, seg.end) - Math.max(cur.start, seg.start) + 1;
            const minSegLen = Math.min(cur.len, seg.len);
            if (overlap >= minSegLen * 0.6) {
                cur.maxPos = Math.max(cur.maxPos, seg.pos);
                cur.weightedPos += seg.pos * seg.hits;
                cur.totalHits += seg.hits;
                if (seg.hits > cur.bestHits) {
                    cur.bestHits = seg.hits;
                    cur.start = seg.start;
                    cur.end = seg.end;
                    cur.len = seg.len;
                }
                joined = true;
                break;
            }
        }

        if (!joined) {
            merged.push({
                maxPos: seg.pos,
                weightedPos: seg.pos * seg.hits,
                totalHits: seg.hits,
                bestHits: seg.hits,
                start: seg.start,
                end: seg.end,
                len: seg.len
            });
        }
    }

    return merged
        .map(m => ({
            pos: Math.round(m.weightedPos / m.totalHits),
            start: m.start,
            end: m.end,
            len: m.len,
            hits: m.bestHits
        }))
        .sort((a, b) => a.pos - b.pos);
}

function groupLineSpans(lines, { startTol = 18, endTol = 18, minSpan = 200, maxSpan = Infinity }) {
    const groups = [];

    for (const line of lines) {
        if (line.len < minSpan || line.len > maxSpan) continue;

        let matched = null;
        for (const group of groups) {
            if (
                Math.abs(line.start - group.repStart) <= startTol &&
                Math.abs(line.end - group.repEnd) <= endTol
            ) {
                matched = group;
                break;
            }
        }

        if (!matched) {
            groups.push({
                repStart: line.start,
                repEnd: line.end,
                starts: [line.start],
                ends: [line.end],
                count: 1
            });
        } else {
            matched.starts.push(line.start);
            matched.ends.push(line.end);
            matched.count++;
        }
    }

    return groups
        .map(g => {
            const start = Math.round(medianValue(g.starts));
            const end = Math.round(medianValue(g.ends));
            return { start, end, len: end - start + 1, count: g.count };
        })
        .filter(g => g.len >= minSpan && g.len <= maxSpan)
        .sort((a, b) => b.count - a.count || b.len - a.len)
        .slice(0, 35);
}

function findBestPeakOffset(map, imgW, imgH, { horizontal, expectedPos, spanStart, spanEnd, searchRadius }) {
    const limit = horizontal ? imgH : imgW;
    const clampedStart = Math.max(0, Math.round(spanStart));
    const clampedEnd = Math.min((horizontal ? imgW : imgH) - 1, Math.round(spanEnd));
    let bestPos = Math.max(0, Math.min(limit - 1, Math.round(expectedPos)));
    let bestFrac = 0;

    for (let d = -searchRadius; d <= searchRadius; d++) {
        const pos = Math.round(expectedPos + d);
        if (pos < 0 || pos >= limit) continue;

        let hits = 0;
        let count = 0;
        for (let s = clampedStart; s <= clampedEnd; s += 2) {
            const idx = horizontal ? pos * imgW + s : s * imgW + pos;
            if (map[idx]) hits++;
            count++;
        }

        const frac = count > 0 ? hits / count : 0;
        if (frac > bestFrac) {
            bestFrac = frac;
            bestPos = pos;
        }
    }

    return { pos: bestPos, frac: bestFrac };
}

function fitGridEdges(peaks, fracs, fallbackStart, fallbackSpan, maxSize) {
    const strongIdx = [];
    for (let k = 0; k <= 9; k++) {
        if (fracs[k] >= 0.42) strongIdx.push(k);
    }

    let step = fallbackSpan / 9;
    let origin = fallbackStart;

    if (strongIdx.length >= 4) {
        const steps = [];
        for (let i = 0; i < strongIdx.length; i++) {
            for (let j = i + 1; j < strongIdx.length; j++) {
                const k1 = strongIdx[i];
                const k2 = strongIdx[j];
                steps.push((peaks[k2] - peaks[k1]) / (k2 - k1));
            }
        }
        step = medianValue(steps);

        const origins = strongIdx.map(k => peaks[k] - k * step);
        origin = medianValue(origins);
    }

    let start = origin;
    let end = origin + 9 * step;

    if (fracs[0] >= 0.35 && Math.abs(peaks[0] - start) <= 6) {
        start = peaks[0];
    }
    if (fracs[9] >= 0.35 && Math.abs(peaks[9] - end) <= 6) {
        end = peaks[9];
    }

    start = Math.max(0, Math.min(maxSize - 2, Math.round(start)));
    end = Math.max(start + 1, Math.min(maxSize - 1, Math.round(end)));
    return { start, end, size: end - start };
}

function scoreGridCandidate(vMap, hMap, imgW, imgH, rawRect) {
    const cellW = rawRect.width / 9;
    const cellH = rawRect.height / 9;
    const radX = Math.min(12, Math.max(6, Math.round(cellW * 0.18)));
    const radY = Math.min(12, Math.max(6, Math.round(cellH * 0.18)));

    const vPeaks = [];
    const vFracs = [];
    for (let k = 0; k <= 9; k++) {
        const res = findBestPeakOffset(vMap, imgW, imgH, {
            horizontal: false,
            expectedPos: rawRect.left + k * cellW,
            spanStart: rawRect.top + 6,
            spanEnd: rawRect.top + rawRect.height - 6,
            searchRadius: radX
        });
        vPeaks.push(res.pos);
        vFracs.push(res.frac);
    }

    const hPeaks = [];
    const hFracs = [];
    for (let k = 0; k <= 9; k++) {
        const res = findBestPeakOffset(hMap, imgW, imgH, {
            horizontal: true,
            expectedPos: rawRect.top + k * cellH,
            spanStart: rawRect.left + 6,
            spanEnd: rawRect.left + rawRect.width - 6,
            searchRadius: radY
        });
        hPeaks.push(res.pos);
        hFracs.push(res.frac);
    }

    let internalV = 0;
    let internalH = 0;
    for (let k = 1; k <= 8; k++) {
        if (vFracs[k] >= 0.42) internalV++;
        if (hFracs[k] >= 0.42) internalH++;
    }
    if (internalV < 6 || internalH < 6) return null;

    const outerV = (vFracs[0] >= 0.35 ? 1 : 0) + (vFracs[9] >= 0.35 ? 1 : 0);
    const outerH = (hFracs[0] >= 0.35 ? 1 : 0) + (hFracs[9] >= 0.35 ? 1 : 0);

    const fitX = fitGridEdges(vPeaks, vFracs, rawRect.left, rawRect.width, imgW);
    const fitY = fitGridEdges(hPeaks, hFracs, rawRect.top, rawRect.height, imgH);
    if (fitX.size < 200 || fitY.size < 200) return null;

    const aspect = fitX.size / fitY.size;
    if (aspect < 0.94 || aspect > 1.06) return null;

    let posErrSum = 0;
    let posErrCount = 0;
    for (let k = 1; k <= 8; k++) {
        if (vFracs[k] >= 0.42) {
            posErrSum += Math.abs(vPeaks[k] - (fitX.start + (k * fitX.size) / 9));
            posErrCount++;
        }
        if (hFracs[k] >= 0.42) {
            posErrSum += Math.abs(hPeaks[k] - (fitY.start + (k * fitY.size) / 9));
            posErrCount++;
        }
    }

    const avgLineFrac =
        (vFracs.reduce((a, b) => a + b, 0) + hFracs.reduce((a, b) => a + b, 0)) / 20;
    const posErr = posErrCount > 0 ? posErrSum / posErrCount : 10;
    const aspectErr = Math.abs(aspect - 1);

    const score =
        (internalV + internalH) * 100 +
        (outerV + outerH) * 35 +
        avgLineFrac * 80 -
        aspectErr * 60 -
        posErr * 4 +
        Math.min(fitX.size, fitY.size) * 0.02;

    return {
        rect: {
            left: fitX.start,
            top: fitY.start,
            width: fitX.size,
            height: fitY.size
        },
        score,
        internalV,
        internalH,
        outerV,
        outerH,
        avgLineFrac,
        posErr
    };
}

function collectRawGridCandidates(hLines, vLines, imgW, imgH, minSpan, maxSpan) {
    const candidates = [];
    const seen = new Set();

    const pushCandidate = (left, top, width, height) => {
        if (width < minSpan || height < minSpan || width > maxSpan || height > maxSpan) return;
        const aspect = width / height;
        if (aspect < 0.92 || aspect > 1.08) return;

        const key =
            `${Math.round(left / 12)},${Math.round(top / 12)},` +
            `${Math.round(width / 12)},${Math.round(height / 12)}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ left, top, width, height });
    };

    const hGroups = groupLineSpans(hLines, { minSpan, maxSpan });
    for (const g of hGroups) {
        const overlapping = hLines.filter(l => {
            const ov = Math.min(l.end, g.end) - Math.max(l.start, g.start) + 1;
            return ov >= g.len * 0.65;
        });
        if (overlapping.length < 6) continue;

        for (let i = 0; i < overlapping.length; i++) {
            for (let j = i + 1; j < overlapping.length; j++) {
                const height = overlapping[j].pos - overlapping[i].pos;
                if (height < minSpan || height > maxSpan) continue;
                const aspect = g.len / height;
                if (aspect >= 0.92 && aspect <= 1.08) {
                    pushCandidate(g.start, overlapping[i].pos, g.len, height);
                }
            }
        }
    }

    const vGroups = groupLineSpans(vLines, { minSpan, maxSpan });
    for (const g of vGroups) {
        const overlapping = vLines.filter(l => {
            const ov = Math.min(l.end, g.end) - Math.max(l.start, g.start) + 1;
            return ov >= g.len * 0.65;
        });
        if (overlapping.length < 6) continue;

        for (let i = 0; i < overlapping.length; i++) {
            for (let j = i + 1; j < overlapping.length; j++) {
                const width = overlapping[j].pos - overlapping[i].pos;
                if (width < minSpan || width > maxSpan) continue;
                const aspect = width / g.len;
                if (aspect >= 0.92 && aspect <= 1.08) {
                    pushCandidate(overlapping[i].pos, g.start, width, g.len);
                }
            }
        }
    }

    return candidates;
}

function shiftBoxClamped(box, dx, dy, imgWidth, imgHeight) {
    if (!isValidRect(box)) return box;
    return clampRect(
        {
            left: box.left + dx,
            top: box.top + dy,
            width: box.width,
            height: box.height
        },
        imgWidth,
        imgHeight
    );
}

function shiftCalibrationForBoard(calibration, newBoardRect, imgWidth, imgHeight) {
    const oldBoard = isValidRect(calibration?.boardRect)
        ? normalizeRect(calibration.boardRect)
        : null;
    const targetBoard = normalizeRect(newBoardRect);

    const dcx = oldBoard
        ? Math.round(
              targetBoard.left + targetBoard.width / 2 - (oldBoard.left + oldBoard.width / 2)
          )
        : 0;
    const dcy = oldBoard
        ? Math.round(
              targetBoard.top + targetBoard.height / 2 - (oldBoard.top + oldBoard.height / 2)
          )
        : 0;

    const banner = shiftBoxClamped(calibration?.banner, dcx, dcy, imgWidth, imgHeight);
    const done = shiftBoxClamped(calibration?.done, dcx, dcy, imgWidth, imgHeight);
    const playAgain = shiftBoxClamped(calibration?.playAgain, dcx, dcy, imgWidth, imgHeight);

    let animationSkipPoint = calibration?.animationSkipPoint || null;
    if (
        animationSkipPoint &&
        Number.isFinite(animationSkipPoint.x) &&
        Number.isFinite(animationSkipPoint.y)
    ) {
        animationSkipPoint = {
            x: Math.max(
                targetBoard.left + 20,
                Math.min(targetBoard.left + targetBoard.width - 20, Math.round(animationSkipPoint.x + dcx))
            ),
            y: Math.max(
                targetBoard.top + 20,
                Math.min(targetBoard.top + targetBoard.height - 20, Math.round(animationSkipPoint.y + dcy))
            )
        };
    }

    const boxes = [targetBoard, banner, done, playAgain].filter(isValidRect);
    const unionLeft = Math.min(...boxes.map(b => b.left));
    const unionTop = Math.min(...boxes.map(b => b.top));
    const unionRight = Math.max(...boxes.map(b => b.left + b.width));
    const unionBottom = Math.max(...boxes.map(b => b.top + b.height));

    const windowRect = padRect(
        {
            left: unionLeft,
            top: unionTop,
            width: unionRight - unionLeft,
            height: unionBottom - unionTop
        },
        180,
        120,
        imgWidth,
        imgHeight
    );

    return {
        ...(calibration || {}),
        windowTitle: calibration?.windowTitle || DEFAULT_WINDOW_TITLE,
        windowCheckEnabled: calibration?.windowCheckEnabled !== false,
        windowRect,
        boardRect: targetBoard,
        banner,
        done,
        playAgain,
        animationSkipPoint,
        baselines: calibration?.baselines || {},
        timing: {
            ...DEFAULT_TIMING,
            ...(calibration?.timing || {})
        },
        calibratedAt: calibration?.calibratedAt || null,
        boardRectUpdatedAt: new Date().toISOString()
    };
}

function measureBoardLinesFromGrey(data, width, height, channels = 1) {
    const cellW = width / 9;
    const cellH = height / 9;
    const offsetX = Math.max(3, Math.min(6, Math.round(cellW * 0.11)));
    const offsetY = Math.max(3, Math.min(6, Math.round(cellH * 0.11)));
    if (width <= offsetX * 2 + 1 || height <= offsetY * 2 + 1) {
        return { visible: false, verticalLines: 0, horizontalLines: 0, contrast: 0 };
    }

    const total = width * height;
    const samples = [];
    const sampleStep = Math.max(1, Math.floor(total / 1500));
    for (let i = 0; i < total; i += sampleStep) {
        samples.push(data[i * channels]);
    }
    samples.sort((a, b) => a - b);
    const p5 = samples[Math.floor(samples.length * 0.05)];
    const p95 = samples[Math.floor(samples.length * 0.95)];
    const contrast = p95 - p5;

    if (contrast < 18) {
        return { visible: false, verticalLines: 0, horizontalLines: 0, contrast };
    }

    const ridgeThreshold = 10;
    const searchRadX = Math.max(3, Math.min(8, Math.round(cellW * 0.14)));
    const searchRadY = Math.max(3, Math.min(8, Math.round(cellH * 0.14)));
    const minLineFraction = 0.45;

    let verticalLines = 0;
    for (let k = 1; k <= 8; k++) {
        const baseX = Math.round((k / 9) * (width - 1));
        let bestFraction = 0;

        for (let dx = -searchRadX; dx <= searchRadX; dx++) {
            const x = baseX + dx;
            if (x < offsetX || x >= width - offsetX) continue;

            let hits = 0;
            let count = 0;

            for (let y = offsetY; y < height - offsetY; y += 2) {
                const c = data[(y * width + x) * channels];
                const l = data[(y * width + (x - offsetX)) * channels];
                const r = data[(y * width + (x + offsetX)) * channels];
                if (Math.abs((l + r) * 0.5 - c) >= ridgeThreshold) {
                    hits++;
                }
                count++;
            }

            const fraction = count > 0 ? hits / count : 0;
            if (fraction > bestFraction) bestFraction = fraction;
        }

        if (bestFraction >= minLineFraction) verticalLines++;
    }

    let horizontalLines = 0;
    for (let k = 1; k <= 8; k++) {
        const baseY = Math.round((k / 9) * (height - 1));
        let bestFraction = 0;

        for (let dy = -searchRadY; dy <= searchRadY; dy++) {
            const y = baseY + dy;
            if (y < offsetY || y >= height - offsetY) continue;

            let hits = 0;
            let count = 0;

            for (let x = offsetX; x < width - offsetX; x += 2) {
                const c = data[(y * width + x) * channels];
                const t = data[((y - offsetY) * width + x) * channels];
                const b = data[((y + offsetY) * width + x) * channels];
                if (Math.abs((t + b) * 0.5 - c) >= ridgeThreshold) {
                    hits++;
                }
                count++;
            }

            const fraction = count > 0 ? hits / count : 0;
            if (fraction > bestFraction) bestFraction = fraction;
        }

        if (bestFraction >= minLineFraction) horizontalLines++;
    }

    return {
        visible: verticalLines >= 6 && horizontalLines >= 6,
        verticalLines,
        horizontalLines,
        contrast
    };
}

function isRectSizeCompatible(
    rect,
    referenceRect,
    { minSizeRatio = 0.72, maxSizeRatio = 1.35 } = {}
) {
    if (!isValidRect(rect) || !isValidRect(referenceRect)) return true;
    const wRatio = rect.width / referenceRect.width;
    const hRatio = rect.height / referenceRect.height;
    return (
        wRatio >= minSizeRatio &&
        wRatio <= maxSizeRatio &&
        hRatio >= minSizeRatio &&
        hRatio <= maxSizeRatio
    );
}

function findOuterBorderEdge(
    data,
    width,
    height,
    channels,
    {
        axis,
        innerPos,
        outerLimit,
        step,
        spanStart,
        spanEnd,
        minDarkFrac = 0.7,
        outerLimitIsImageEdge = false
    }
) {
    let enteredBand = false;
    let exitedBand = false;
    let outermost = null;

    for (let pos = innerPos; step > 0 ? pos <= outerLimit : pos >= outerLimit; pos += step) {
        const frac = measureBorderLineDarkFrac(
            data, width, height, channels, axis, pos, spanStart, spanEnd
        );

        if (frac >= minDarkFrac) {
            enteredBand = true;
            outermost = pos;
        } else if (enteredBand) {
            exitedBand = true;
            break;
        }
    }

    // Refuse to expand into a solid dark background/window that never exits before the scan limit
    if (enteredBand && !exitedBand && !outerLimitIsImageEdge) {
        return null;
    }

    return outermost;
}

async function snapBoardRectToOuterBorder(
    screenBuffer,
    candidateRect,
    { maxExpandPx = 12, innerInsetPx = null, spanMarginPx = 8, minDarkFrac = 0.7 } = {}
) {
    const effectiveInsetPx =
        Number.isFinite(innerInsetPx) && innerInsetPx >= 0
            ? innerInsetPx
            : Math.max(
                  6,
                  Math.min(
                      10,
                      Math.round(Math.min(candidateRect.width, candidateRect.height) * 0.02)
                  )
              );

    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const searchRect = clampRect(
        {
            left: candidateRect.left - maxExpandPx,
            top: candidateRect.top - maxExpandPx,
            width: candidateRect.width + maxExpandPx * 2,
            height: candidateRect.height + maxExpandPx * 2
        },
        imgW,
        imgH
    );

    const { data, info, rect } = await extractRawRegion(screenBuffer, searchRect);
    const { width, height, channels } = info;

    const localLeft = candidateRect.left - rect.left;
    const localTop = candidateRect.top - rect.top;
    const localRight = localLeft + candidateRect.width; // exclusive
    const localBottom = localTop + candidateRect.height; // exclusive

    const spanXStart = Math.max(0, Math.round(localLeft + spanMarginPx));
    const spanXEnd = Math.min(width - 1, Math.round(localRight - 1 - spanMarginPx));
    const spanYStart = Math.max(0, Math.round(localTop + spanMarginPx));
    const spanYEnd = Math.min(height - 1, Math.round(localBottom - 1 - spanMarginPx));

    if (spanXEnd <= spanXStart || spanYEnd <= spanYStart) {
        return normalizeRect(candidateRect);
    }

    const leftOuterLimit = Math.max(0, Math.round(localLeft - maxExpandPx));
    const rightOuterLimit = Math.min(width - 1, Math.round(localRight - 1 + maxExpandPx));
    const topOuterLimit = Math.max(0, Math.round(localTop - maxExpandPx));
    const bottomOuterLimit = Math.min(height - 1, Math.round(localBottom - 1 + maxExpandPx));

    const snappedLeftLocal = findOuterBorderEdge(data, width, height, channels, {
        axis: "x",
        innerPos: Math.min(width - 1, Math.max(0, Math.round(localLeft + effectiveInsetPx))),
        outerLimit: leftOuterLimit,
        step: -1,
        spanStart: spanYStart,
        spanEnd: spanYEnd,
        minDarkFrac,
        outerLimitIsImageEdge: rect.left === 0 && leftOuterLimit === 0
    });

    const snappedRightLastLocal = findOuterBorderEdge(data, width, height, channels, {
        axis: "x",
        innerPos: Math.max(0, Math.min(width - 1, Math.round(localRight - 1 - effectiveInsetPx))),
        outerLimit: rightOuterLimit,
        step: 1,
        spanStart: spanYStart,
        spanEnd: spanYEnd,
        minDarkFrac,
        outerLimitIsImageEdge: rect.left + width >= imgW && rightOuterLimit === width - 1
    });

    const snappedTopLocal = findOuterBorderEdge(data, width, height, channels, {
        axis: "y",
        innerPos: Math.min(height - 1, Math.max(0, Math.round(localTop + effectiveInsetPx))),
        outerLimit: topOuterLimit,
        step: -1,
        spanStart: spanXStart,
        spanEnd: spanXEnd,
        minDarkFrac,
        outerLimitIsImageEdge: rect.top === 0 && topOuterLimit === 0
    });

    const snappedBottomLastLocal = findOuterBorderEdge(data, width, height, channels, {
        axis: "y",
        innerPos: Math.max(0, Math.min(height - 1, Math.round(localBottom - 1 - effectiveInsetPx))),
        outerLimit: bottomOuterLimit,
        step: 1,
        spanStart: spanXStart,
        spanEnd: spanXEnd,
        minDarkFrac,
        outerLimitIsImageEdge: rect.top + height >= imgH && bottomOuterLimit === height - 1
    });

    const left = snappedLeftLocal !== null ? rect.left + snappedLeftLocal : candidateRect.left;
    const right = snappedRightLastLocal !== null
        ? rect.left + snappedRightLastLocal + 1
        : candidateRect.left + candidateRect.width;
    const top = snappedTopLocal !== null ? rect.top + snappedTopLocal : candidateRect.top;
    const bottom = snappedBottomLastLocal !== null
        ? rect.top + snappedBottomLastLocal + 1
        : candidateRect.top + candidateRect.height;

    return normalizeRect({
        left,
        top,
        width: right - left,
        height: bottom - top
    });
}

async function detectBoardRectInScreen(screenBuffer, searchRegion = null, options = {}) {
    const {
        referenceRect = null,
        minSizeRatio = 0.85,
        maxSizeRatio = 1.15,
        minInternalLines = null,
        maxPosErr = null
    } = options || {};

    const hasRef = isValidRect(referenceRect);
    const effectiveMinInternal =
        Number.isFinite(minInternalLines) ? minInternalLines : hasRef ? 7 : 6;
    const effectiveMaxPosErr =
        Number.isFinite(maxPosErr) ? maxPosErr : hasRef ? 2.5 : Infinity;

    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const region = isValidRect(searchRegion)
        ? clampRect(searchRegion, imgW, imgH)
        : { left: 0, top: 0, width: imgW, height: imgH };

    const { data, info, rect: origin } = await extractRawRegion(screenBuffer, region, {
        greyscale: true
    });
    const { width, height, channels } = info;
    const baseMaxSpan = Math.round(Math.min(width, height) * 0.99);
    const maxSpan = hasRef
        ? Math.min(
              baseMaxSpan,
              Math.round(Math.max(referenceRect.width, referenceRect.height) * maxSizeRatio) + 12
          )
        : baseMaxSpan;

    const passes = [
        { ridgeMin: 10, minLen: 220, maxGap: 22, minDensity: 0.45 },
        { ridgeMin: 8, minLen: 200, maxGap: 32, minDensity: 0.35 }
    ];

    for (const pass of passes) {
        const passMinSpan = hasRef
            ? Math.max(
                  pass.minLen,
                  Math.round(Math.min(referenceRect.width, referenceRect.height) * minSizeRatio) - 12
              )
            : pass.minLen;
        if (passMinSpan > maxSpan) continue;

        const { vMap, hMap } = buildGridRidgeMaps(data, width, height, channels, pass.ridgeMin);
        const hLines = findLineSegments(hMap, width, height, {
            horizontal: true,
            minLen: passMinSpan,
            maxGap: pass.maxGap,
            minDensity: pass.minDensity
        });
        const vLines = findLineSegments(vMap, width, height, {
            horizontal: false,
            minLen: passMinSpan,
            maxGap: pass.maxGap,
            minDensity: pass.minDensity
        });

        const rawCandidates = collectRawGridCandidates(
            hLines,
            vLines,
            width,
            height,
            passMinSpan,
            maxSpan
        );
        if (!rawCandidates.length) continue;

        const scored = [];
        const dedupe = new Set();
        for (const raw of rawCandidates) {
            const res = scoreGridCandidate(vMap, hMap, width, height, raw);
            if (!res) continue;

            if (res.internalV < effectiveMinInternal || res.internalH < effectiveMinInternal) {
                continue;
            }
            if (hasRef && (res.outerV < 1 || res.outerH < 1)) {
                continue;
            }
            if (res.posErr > effectiveMaxPosErr) {
                continue;
            }

            const key =
                `${Math.round(res.rect.left / 12)},${Math.round(res.rect.top / 12)},` +
                `${Math.round(res.rect.width / 12)},${Math.round(res.rect.height / 12)}`;
            if (dedupe.has(key)) continue;
            dedupe.add(key);
            scored.push(res);
        }

        scored.sort((a, b) => b.score - a.score);

        for (const candidate of scored.slice(0, 8)) {
            const rawGlobalRect = clampRect(
                {
                    left: origin.left + candidate.rect.left,
                    top: origin.top + candidate.rect.top,
                    width: candidate.rect.width,
                    height: candidate.rect.height
                },
                imgW,
                imgH
            );
            const globalRect = clampRect(
                await snapBoardRectToOuterBorder(screenBuffer, rawGlobalRect),
                imgW,
                imgH
            );

            if (hasRef && !isRectSizeCompatible(globalRect, referenceRect, { minSizeRatio, maxSizeRatio })) {
                continue;
            }

            const visuals = await validateDetectedBoardVisuals(screenBuffer, globalRect);
            if (!visuals.valid) {
                continue;
            }

            const visibility = await isBoardVisible(screenBuffer, globalRect);
            if (visibility.visible) {
                return {
                    ...globalRect,
                    visibility,
                    visuals,
                    metrics: {
                        internalV: candidate.internalV,
                        internalH: candidate.internalH,
                        outerV: candidate.outerV,
                        outerH: candidate.outerH,
                        avgLineFrac: Number(candidate.avgLineFrac.toFixed(3)),
                        posErr: Number(candidate.posErr.toFixed(2))
                    }
                };
            }
        }
    }

    return null;
}

function applyBoardRectUpdate(
    activeCal,
    activeRect,
    newRect,
    visibility,
    {
        imgW,
        imgH,
        persist = true,
        persistSkipReason = null,
        label = "board",
        logAction = "Auto-detected moved Sudoku board",
        posTol = 2,
        sizeTol = 2
    } = {}
) {
    const cleanNew = normalizeRect(newRect);
    const shifted = hasBoardRectChanged(activeRect, cleanNew, { posTol, sizeTol });

    if (!shifted) {
        return {
            found: true,
            shifted: false,
            persisted: false,
            boardRect: activeRect,
            calibration: activeCal,
            visibility,
            delta: { dx: 0, dy: 0, dw: 0, dh: 0 },
            reason: null
        };
    }

    const delta = {
        dx: cleanNew.left - activeRect.left,
        dy: cleanNew.top - activeRect.top,
        dw: cleanNew.width - activeRect.width,
        dh: cleanNew.height - activeRect.height
    };

    let nextCal = activeCal;
    let persisted = false;

    if (activeCal) {
        nextCal = shiftCalibrationForBoard(activeCal, cleanNew, imgW, imgH);

        if (persist && fs.existsSync(CALIBRATION_FILE)) {
            saveCalibration(nextCal);
            persisted = true;
        }
    }

    const tailNote = persisted
        ? " — updated calibration.json."
        : persistSkipReason
            ? ` — using in memory only (${persistSkipReason}).`
            : " — using in memory for this run.";

    console.log(
        `${logAction} (${label}): ` +
        `(${activeRect.left}, ${activeRect.top}, ${activeRect.width}x${activeRect.height}) -> ` +
        `(${cleanNew.left}, ${cleanNew.top}, ${cleanNew.width}x${cleanNew.height}) ` +
        `[dx=${delta.dx}, dy=${delta.dy}, dw=${delta.dw}, dh=${delta.dh}]${tailNote}`
    );

    if (Math.abs(delta.dw) > 10 || Math.abs(delta.dh) > 10) {
        console.warn(
            "Note: board dimensions changed noticeably (e.g., ads toggled). " +
            "Run `node calibrate.js` if completion buttons fail to match."
        );
    }

    return {
        found: true,
        shifted: true,
        persisted,
        boardRect: cleanNew,
        calibration: nextCal,
        visibility,
        delta,
        reason: null
    };
}

async function ensureActiveBoardRect(
    screenBuffer,
    calibration = null,
    currentBoardRect = null,
    options = {}
) {
    const {
        persist = true,
        allowFullScan = true,
        label = "board",
        minSizeRatio = 0.85,
        maxSizeRatio = 1.15
    } = options || {};

    const activeCal = calibration || loadCalibration({ required: false });
    const activeRect = isValidRect(currentBoardRect)
        ? normalizeRect(currentBoardRect)
        : resolveBoardRect(activeCal);

    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const visibility = await isBoardVisible(screenBuffer, activeRect);

    if (visibility.visible) {
        const snappedRect = clampRect(
            await snapBoardRectToOuterBorder(screenBuffer, activeRect),
            imgW,
            imgH
        );

        if (
            isRectSizeCompatible(snappedRect, activeRect, { minSizeRatio: 0.92, maxSizeRatio: 1.08 }) &&
            hasBoardRectChanged(activeRect, snappedRect, { posTol: 1, sizeTol: 1 })
        ) {
            const visuals = await validateDetectedBoardVisuals(screenBuffer, snappedRect);
            if (visuals.valid) {
                const snappedVis = await isBoardVisible(screenBuffer, snappedRect);
                if (snappedVis.visible) {
                    return applyBoardRectUpdate(
                        activeCal,
                        activeRect,
                        snappedRect,
                        snappedVis,
                        {
                            imgW,
                            imgH,
                            persist,
                            label,
                            logAction: "Auto-snapped Sudoku boardRect to outer border",
                            posTol: 1,
                            sizeTol: 1
                        }
                    );
                }
            }
        }

        return {
            found: true,
            shifted: false,
            persisted: false,
            boardRect: activeRect,
            calibration: activeCal,
            visibility,
            delta: { dx: 0, dy: 0, dw: 0, dh: 0 },
            reason: null
        };
    }

    if (!allowFullScan) {
        return {
            found: false,
            shifted: false,
            persisted: false,
            boardRect: activeRect,
            calibration: activeCal,
            visibility,
            delta: null,
            reason: "Board not visible at configured coordinates."
        };
    }

    const detected = await detectBoardRectInScreen(screenBuffer, null, {
        referenceRect: activeRect,
        minSizeRatio,
        maxSizeRatio
    });
    if (!detected) {
        return {
            found: false,
            shifted: false,
            persisted: false,
            boardRect: activeRect,
            calibration: activeCal,
            visibility,
            delta: null,
            reason: "No verified Sudoku board matching calibrated scale detected on screen."
        };
    }

    return applyBoardRectUpdate(
        activeCal,
        activeRect,
        detected,
        detected.visibility,
        {
            imgW,
            imgH,
            persist,
            label,
            logAction: "Auto-detected moved Sudoku board",
            posTol: 2,
            sizeTol: 2
        }
    );
}

function saveCalibration(data) {
    fs.writeFileSync(
        CALIBRATION_FILE,
        JSON.stringify(data, null, 2),
        "utf8"
    );
}

async function captureScreenBuffer() {
    return screenshot({ format: "png" });
}

async function saveDebugScreenshot(screenBuffer, filePath) {
    fs.writeFileSync(filePath, screenBuffer);
    console.log("Saved debug screenshot:", filePath);
}

async function getImageSize(screenBuffer) {
    const meta = await sharp(screenBuffer).metadata();
    return { width: meta.width, height: meta.height };
}

function clampRect(rect, imgWidth, imgHeight) {
    const left = Math.max(0, Math.min(imgWidth - 1, Math.round(rect.left)));
    const top = Math.max(0, Math.min(imgHeight - 1, Math.round(rect.top)));
    const right = Math.max(
        left + 1,
        Math.min(imgWidth, Math.round(rect.left + rect.width))
    );
    const bottom = Math.max(
        top + 1,
        Math.min(imgHeight, Math.round(rect.top + rect.height))
    );

    return {
        left,
        top,
        width: right - left,
        height: bottom - top
    };
}

function padRect(rect, padX, padY, imgWidth, imgHeight) {
    return clampRect(
        {
            left: rect.left - padX,
            top: rect.top - padY,
            width: rect.width + padX * 2,
            height: rect.height + padY * 2
        },
        imgWidth,
        imgHeight
    );
}

async function extractRawRegion(screenBuffer, region, { greyscale = false } = {}) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const rect = clampRect(region, imgW, imgH);

    let pipeline = sharp(screenBuffer).extract(rect).removeAlpha();
    if (greyscale) {
        pipeline = pipeline.greyscale();
    }

    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data, info, rect, imgWidth: imgW, imgHeight: imgH };
}

function isOuterFramePixel(r, g, b) {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return r <= 85 && g <= 105 && b <= 155 && lum <= 105;
}

function measureBorderLineDarkFrac(data, width, height, channels, axis, pos, spanStart, spanEnd) {
    let total = 0;
    let dark = 0;

    if (axis === "x") {
        for (let y = spanStart; y <= spanEnd; y++) {
            const o = (y * width + pos) * channels;
            if (isOuterFramePixel(data[o], data[o + 1], data[o + 2])) dark++;
            total++;
        }
    } else {
        for (let x = spanStart; x <= spanEnd; x++) {
            const o = (pos * width + x) * channels;
            if (isOuterFramePixel(data[o], data[o + 1], data[o + 2])) dark++;
            total++;
        }
    }

    return total > 0 ? dark / total : 0;
}

function rgbLuminance(r, g, b) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

function measureBestOuterEdge(data, width, height, channels, { axis, side, depth, spanStart, spanEnd }) {
    const limit = axis === "x" ? width : height;
    let bestFrac = 0;
    let bestPos = side === "start" ? 0 : limit - 1;

    for (let d = 0; d < depth; d++) {
        const pos = side === "start" ? d : limit - 1 - d;
        if (pos < 0 || pos >= limit) continue;

        const frac = measureBorderLineDarkFrac(
            data, width, height, channels, axis, pos, spanStart, spanEnd
        );
        if (frac > bestFrac) {
            bestFrac = frac;
            bestPos = pos;
        }
    }

    return { frac: bestFrac, pos: bestPos };
}

function sampleEdgeLuminance(data, width, height, channels, axis, pos, spanStart, spanEnd, hist) {
    let count = 0;

    for (let s = spanStart; s <= spanEnd; s += 2) {
        const o = axis === "x"
            ? (s * width + pos) * channels
            : (pos * width + s) * channels;
        const r = data[o];
        const g = data[o + 1];
        const b = data[o + 2];
        if (!isOuterFramePixel(r, g, b)) continue;

        const lum = Math.min(255, Math.max(0, Math.round(rgbLuminance(r, g, b))));
        hist[lum]++;
        count++;
    }

    return count;
}

function measureInteriorLuminanceStats(
    data,
    width,
    height,
    channels,
    inset,
    { brightLumThreshold = 140, veryDarkLumThreshold = 55 } = {}
) {
    const minDim = Math.min(width, height);
    const step = Math.max(2, Math.floor(minDim / 140));
    const hist = new Uint32Array(256);
    let total = 0;
    let brightCount = 0;
    let veryDarkCount = 0;

    for (let y = inset; y < height - inset; y += step) {
        for (let x = inset; x < width - inset; x += step) {
            const o = (y * width + x) * channels;
            const lum = Math.min(
                255,
                Math.max(0, Math.round(rgbLuminance(data[o], data[o + 1], data[o + 2])))
            );
            hist[lum]++;
            total++;
            if (lum >= brightLumThreshold) brightCount++;
            if (lum <= veryDarkLumThreshold) veryDarkCount++;
        }
    }

    if (total === 0) {
        return null;
    }

    return {
        total,
        medianLum: medianFromHistogram(hist, total),
        brightFrac: brightCount / total,
        veryDarkFrac: veryDarkCount / total
    };
}

async function validateDetectedBoardVisuals(
    screenBuffer,
    rect,
    {
        minAspect = 0.95,
        maxAspect = 1.05,
        minEdgeDarkFrac = 0.7,
        spanMarginPx = 8,
        minInteriorMedianLum = 145,
        minBrightFrac = 0.5,
        brightLumThreshold = 140,
        maxVeryDarkFrac = 0.35,
        veryDarkLumThreshold = 55,
        minBorderContrast = 65
    } = {}
) {
    if (!isValidRect(rect)) {
        return { valid: false, reason: "invalid_rect" };
    }

    const aspect = rect.width / rect.height;
    if (aspect < minAspect || aspect > maxAspect) {
        return {
            valid: false,
            reason: `aspect_out_of_range (${aspect.toFixed(3)})`
        };
    }

    const { data, info } = await extractRawRegion(screenBuffer, rect);
    const { width, height, channels } = info;
    const minDim = Math.min(width, height);
    const edgeBandDepth = Math.max(4, Math.min(8, Math.round(minDim * 0.01)));
    const maxBorderThickness = Math.max(9, Math.min(18, Math.round(minDim * 0.022)));
    const margin = Math.min(spanMarginPx, Math.floor(minDim * 0.1));
    const spanXStart = margin;
    const spanXEnd = width - 1 - margin;
    const spanYStart = margin;
    const spanYEnd = height - 1 - margin;

    if (spanXEnd <= spanXStart || spanYEnd <= spanYStart) {
        return { valid: false, reason: "degenerate_span" };
    }

    const leftEdge = measureBestOuterEdge(data, width, height, channels, {
        axis: "x",
        side: "start",
        depth: edgeBandDepth,
        spanStart: spanYStart,
        spanEnd: spanYEnd
    });
    const rightEdge = measureBestOuterEdge(data, width, height, channels, {
        axis: "x",
        side: "end",
        depth: edgeBandDepth,
        spanStart: spanYStart,
        spanEnd: spanYEnd
    });
    const topEdge = measureBestOuterEdge(data, width, height, channels, {
        axis: "y",
        side: "start",
        depth: edgeBandDepth,
        spanStart: spanXStart,
        spanEnd: spanXEnd
    });
    const bottomEdge = measureBestOuterEdge(data, width, height, channels, {
        axis: "y",
        side: "end",
        depth: edgeBandDepth,
        spanStart: spanXStart,
        spanEnd: spanXEnd
    });

    const minFoundEdge = Math.min(
        leftEdge.frac,
        rightEdge.frac,
        topEdge.frac,
        bottomEdge.frac
    );
    if (minFoundEdge < minEdgeDarkFrac) {
        return {
            valid: false,
            reason:
                `weak_outer_border (L=${leftEdge.frac.toFixed(2)}, R=${rightEdge.frac.toFixed(2)}, ` +
                `T=${topEdge.frac.toFixed(2)}, B=${bottomEdge.frac.toFixed(2)})`
        };
    }

    // Reject solid dark windows (e.g., cmd.exe): outer border must clear within maxBorderThickness px
    const innerDarkMax = Math.max(
        measureBorderLineDarkFrac(
            data, width, height, channels, "x",
            Math.min(width - 1, leftEdge.pos + maxBorderThickness),
            spanYStart, spanYEnd
        ),
        measureBorderLineDarkFrac(
            data, width, height, channels, "x",
            Math.max(0, rightEdge.pos - maxBorderThickness),
            spanYStart, spanYEnd
        ),
        measureBorderLineDarkFrac(
            data, width, height, channels, "y",
            Math.min(height - 1, topEdge.pos + maxBorderThickness),
            spanXStart, spanXEnd
        ),
        measureBorderLineDarkFrac(
            data, width, height, channels, "y",
            Math.max(0, bottomEdge.pos - maxBorderThickness),
            spanXStart, spanXEnd
        )
    );
    if (innerDarkMax >= 0.7) {
        return {
            valid: false,
            reason: `thick_dark_edge (${innerDarkMax.toFixed(2)})`
        };
    }

    const borderHist = new Uint32Array(256);
    const borderTotal =
        sampleEdgeLuminance(data, width, height, channels, "x", leftEdge.pos, spanYStart, spanYEnd, borderHist) +
        sampleEdgeLuminance(data, width, height, channels, "x", rightEdge.pos, spanYStart, spanYEnd, borderHist) +
        sampleEdgeLuminance(data, width, height, channels, "y", topEdge.pos, spanXStart, spanXEnd, borderHist) +
        sampleEdgeLuminance(data, width, height, channels, "y", bottomEdge.pos, spanXStart, spanXEnd, borderHist);
    const borderMedianLum = borderTotal > 0 ? medianFromHistogram(borderHist, borderTotal) : 255;

    const inset = Math.max(maxBorderThickness + 2, Math.round(minDim * 0.04));
    const interior = measureInteriorLuminanceStats(data, width, height, channels, inset, {
        brightLumThreshold,
        veryDarkLumThreshold
    });
    if (!interior) {
        return { valid: false, reason: "no_interior_samples" };
    }

    const borderContrast = interior.medianLum - borderMedianLum;

    if (interior.medianLum < minInteriorMedianLum) {
        return { valid: false, reason: `interior_too_dark (medianLum=${interior.medianLum})` };
    }
    if (interior.brightFrac < minBrightFrac) {
        return { valid: false, reason: `low_bright_fraction (${(interior.brightFrac * 100).toFixed(1)}%)` };
    }
    if (interior.veryDarkFrac > maxVeryDarkFrac) {
        return { valid: false, reason: `too_much_dark_interior (${(interior.veryDarkFrac * 100).toFixed(1)}%)` };
    }
    if (borderContrast < minBorderContrast) {
        return { valid: false, reason: `low_border_contrast (${borderContrast})` };
    }

    return {
        valid: true,
        aspect: Number(aspect.toFixed(3)),
        edgeFracs: {
            left: Number(leftEdge.frac.toFixed(3)),
            right: Number(rightEdge.frac.toFixed(3)),
            top: Number(topEdge.frac.toFixed(3)),
            bottom: Number(bottomEdge.frac.toFixed(3))
        },
        borderMedianLum,
        interiorMedianLum: interior.medianLum,
        brightFrac: Number(interior.brightFrac.toFixed(3)),
        veryDarkFrac: Number(interior.veryDarkFrac.toFixed(3)),
        borderContrast
    };
}

// ---------- WINDOW / PROCESS CHECK ----------

function isGameWindowOpen(windowTitle = DEFAULT_WINDOW_TITLE) {
    return new Promise(resolve => {
        if (process.platform !== "win32") {
            resolve({ open: true, skipped: true });
            return;
        }

        execFile(
            "tasklist",
            ["/V", "/FI", `WINDOWTITLE eq ${windowTitle}`, "/FO", "CSV", "/NH"],
            { timeout: 3000, windowsHide: true },
            (error, stdout) => {
                if (error) {
                    // Fall back to visual checks if tasklist itself cannot run
                    resolve({ open: true, warning: error.message });
                    return;
                }

                const text = String(stdout || "").trim();
                if (!text || /^INFO:/i.test(text) || /no tasks are running/i.test(text)) {
                    resolve({
                        open: false,
                        reason: `No open window titled "${windowTitle}" was found.`
                    });
                    return;
                }

                resolve({
                    open: text.includes('","'),
                    raw: text
                });
            }
        );
    });
}

async function assertGameWindowOpen(calibration) {
    if (calibration && calibration.windowCheckEnabled === false) return;

    const title = calibration?.windowTitle || DEFAULT_WINDOW_TITLE;
    const status = await isGameWindowOpen(title);

    if (!status.open) {
        throw new Error(
            status.reason ||
            `Game window "${title}" appears to be closed. Stopping safely.`
        );
    }
}

// ---------- COLOR PREDICATES (COMPLETION SCREEN) ----------

function isBannerBlue(r, g, b) {
    return (
        r <= 115 &&
        g >= 25 &&
        g <= 170 &&
        b >= 110 &&
        b - r >= 65 &&
        b - g >= 20
    );
}

function isPlayAgainOrange(r, g, b) {
    return (
        r >= 195 &&
        g >= 80 &&
        g <= 225 &&
        b <= 95 &&
        r - b >= 110 &&
        r - g >= 20
    );
}

function isDoneBlue(r, g, b) {
    return (
        b >= 160 &&
        g >= 95 &&
        r <= 140 &&
        b - r >= 65 &&
        b >= g - 15
    );
}

function findComponents(data, width, height, channels, offsetLeft, offsetTop, predicate, filter) {
    const total = width * height;
    const mask = new Uint8Array(total);

    for (let i = 0; i < total; i++) {
        const o = i * channels;
        if (predicate(data[o], data[o + 1], data[o + 2])) {
            mask[i] = 1;
        }
    }

    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    const results = [];

    for (let start = 0; start < total; start++) {
        if (!mask[start] || visited[start]) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;

        let minX = width;
        let maxX = 0;
        let minY = height;
        let maxY = 0;

        while (head < tail) {
            const idx = queue[head++];
            const x = idx % width;
            const y = Math.floor(idx / width);

            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;

            if (x > 0 && mask[idx - 1] && !visited[idx - 1]) {
                visited[idx - 1] = 1;
                queue[tail++] = idx - 1;
            }
            if (x + 1 < width && mask[idx + 1] && !visited[idx + 1]) {
                visited[idx + 1] = 1;
                queue[tail++] = idx + 1;
            }
            if (y > 0 && mask[idx - width] && !visited[idx - width]) {
                visited[idx - width] = 1;
                queue[tail++] = idx - width;
            }
            if (y + 1 < height && mask[idx + width] && !visited[idx + width]) {
                visited[idx + width] = 1;
                queue[tail++] = idx + width;
            }
        }

        const boxW = maxX - minX + 1;
        const boxH = maxY - minY + 1;
        const area = tail;
        const fillRatio = area / (boxW * boxH);
        const aspect = boxW / boxH;

        const comp = {
            left: offsetLeft + minX,
            top: offsetTop + minY,
            width: boxW,
            height: boxH,
            right: offsetLeft + maxX + 1,
            bottom: offsetTop + maxY + 1,
            centerX: Math.round(offsetLeft + (minX + maxX) / 2),
            centerY: Math.round(offsetTop + (minY + maxY) / 2),
            area,
            fillRatio,
            aspect
        };

        if (!filter || filter(comp)) {
            results.push(comp);
        }
    }

    results.sort((a, b) => b.area - a.area);
    return results;
}

function mergeHorizontalFragments(components, { maxGapX = 50, maxCenterYDiff = 18 } = {}) {
    if (!components.length) return [];

    const sorted = [...components].sort((a, b) => a.left - b.left || a.top - b.top);
    const merged = [];

    for (const comp of sorted) {
        let joined = false;

        for (let i = 0; i < merged.length; i++) {
            const cur = merged[i];
            const horizontalGap = Math.max(0, comp.left - cur.right, cur.left - comp.right);
            const verticalOverlap =
                Math.min(cur.bottom, comp.bottom) - Math.max(cur.top, comp.top);
            const centerYDiff = Math.abs(cur.centerY - comp.centerY);

            if (
                horizontalGap <= maxGapX &&
                centerYDiff <= maxCenterYDiff &&
                verticalOverlap >= 0
            ) {
                const left = Math.min(cur.left, comp.left);
                const top = Math.min(cur.top, comp.top);
                const right = Math.max(cur.right, comp.right);
                const bottom = Math.max(cur.bottom, comp.bottom);
                const width = right - left;
                const height = bottom - top;
                const area = cur.area + comp.area;

                merged[i] = {
                    left,
                    top,
                    width,
                    height,
                    right,
                    bottom,
                    centerX: Math.round((left + right) / 2),
                    centerY: Math.round((top + bottom) / 2),
                    area,
                    fillRatio: area / (width * height),
                    aspect: width / height
                };
                joined = true;
                break;
            }
        }

        if (!joined) {
            merged.push({ ...comp });
        }
    }

    // Second pass in case a middle fragment bridged two earlier pieces
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 0; i < merged.length && !changed; i++) {
            for (let j = i + 1; j < merged.length; j++) {
                const a = merged[i];
                const b = merged[j];
                const horizontalGap = Math.max(0, b.left - a.right, a.left - b.right);
                const verticalOverlap =
                    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                const centerYDiff = Math.abs(a.centerY - b.centerY);

                if (
                    horizontalGap <= maxGapX &&
                    centerYDiff <= maxCenterYDiff &&
                    verticalOverlap >= 0
                ) {
                    const left = Math.min(a.left, b.left);
                    const top = Math.min(a.top, b.top);
                    const right = Math.max(a.right, b.right);
                    const bottom = Math.max(a.bottom, b.bottom);
                    const width = right - left;
                    const height = bottom - top;
                    const area = a.area + b.area;

                    merged[i] = {
                        left,
                        top,
                        width,
                        height,
                        right,
                        bottom,
                        centerX: Math.round((left + right) / 2),
                        centerY: Math.round((top + bottom) / 2),
                        area,
                        fillRatio: area / (width * height),
                        aspect: width / height
                    };
                    merged.splice(j, 1);
                    changed = true;
                    break;
                }
            }
        }
    }

    merged.sort((a, b) => b.area - a.area);
    return merged;
}

async function measureBoxMatch(
    screenBuffer,
    targetRect,
    predicate,
    { insetFraction = 0.06, bands = 4 } = {}
) {
    const { data, info } = await extractRawRegion(screenBuffer, targetRect);
    const { width, height, channels } = info;

    const xStart = Math.floor(width * insetFraction);
    const xEnd = Math.max(xStart + 1, Math.ceil(width * (1 - insetFraction)));
    const yStart = Math.floor(height * insetFraction);
    const yEnd = Math.max(yStart + 1, Math.ceil(height * (1 - insetFraction)));

    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);
    const bandHits = new Uint32Array(bands);
    const bandTotals = new Uint32Array(bands);
    const spanW = xEnd - xStart;

    let total = 0;
    let hits = 0;

    for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
            const o = (y * width + x) * channels;
            const r = data[o];
            const g = data[o + 1];
            const b = data[o + 2];

            histR[r]++;
            histG[g]++;
            histB[b]++;
            total++;

            const band = Math.min(bands - 1, Math.floor(((x - xStart) / spanW) * bands));
            bandTotals[band]++;

            if (predicate(r, g, b)) {
                hits++;
                bandHits[band]++;
            }
        }
    }

    const medR = total > 0 ? medianFromHistogram(histR, total) : 0;
    const medG = total > 0 ? medianFromHistogram(histG, total) : 0;
    const medB = total > 0 ? medianFromHistogram(histB, total) : 0;

    let coveredBands = 0;
    for (let b = 0; b < bands; b++) {
        if (bandTotals[b] > 0 && bandHits[b] / bandTotals[b] >= 0.12) {
            coveredBands++;
        }
    }

    return {
        coverage: total > 0 ? hits / total : 0,
        coveredBands,
        bands,
        medRGB: `${medR},${medG},${medB}`
    };
}

function makeBoxComponent(rect) {
    return {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        centerX: Math.round(rect.left + rect.width / 2),
        centerY: Math.round(rect.top + rect.height / 2),
        fromBoxFallback: true
    };
}

async function findCompletionElementsInScreen(
    screenBuffer,
    searchRegion,
    calibration = null
) {
    const { data, info, rect } = await extractRawRegion(screenBuffer, searchRegion);
    const { width, height, channels } = info;

    const minBannerW = calibration?.banner?.width
        ? Math.max(90, Math.round(calibration.banner.width * 0.45))
        : Math.max(110, Math.round(width * 0.15));
    const bannerGapX = Math.min(
        85,
        Math.max(45, Math.round((calibration?.banner?.width || minBannerW) * 0.25))
    );

    const rawBanners = findComponents(
        data,
        width,
        height,
        channels,
        rect.left,
        rect.top,
        isBannerBlue,
        c => c.area >= 40 && c.height >= 8
    );
    const banners = mergeHorizontalFragments(rawBanners, {
        maxGapX: bannerGapX,
        maxCenterYDiff: 22
    }).filter(
        c =>
            c.width >= minBannerW &&
            c.height >= 12 &&
            c.aspect >= 2.5 &&
            c.fillRatio >= 0.22
    );

    const rawOrange = findComponents(
        data,
        width,
        height,
        channels,
        rect.left,
        rect.top,
        isPlayAgainOrange,
        c => c.area >= 35 && c.height >= 8
    );
    const orangeButtons = mergeHorizontalFragments(rawOrange, {
        maxGapX: 45,
        maxCenterYDiff: 18
    }).filter(
        c =>
            c.width >= 45 &&
            c.height >= 14 &&
            c.aspect >= 1.3 &&
            c.aspect <= 6.8 &&
            c.fillRatio >= 0.22
    );

    const rawBlue = findComponents(
        data,
        width,
        height,
        channels,
        rect.left,
        rect.top,
        isDoneBlue,
        c => c.area >= 35 && c.height >= 8
    );
    const blueButtons = mergeHorizontalFragments(rawBlue, {
        maxGapX: 45,
        maxCenterYDiff: 18
    }).filter(
        c =>
            c.width >= 45 &&
            c.height >= 14 &&
            c.aspect >= 1.3 &&
            c.aspect <= 6.8 &&
            c.fillRatio >= 0.22
    );

    let best = null;
    let bestScore = -1;

    for (const playAgain of orangeButtons) {
        const matchingDone = blueButtons.find(
            done =>
                done.centerX < playAgain.centerX &&
                done.right <= playAgain.left + 35 &&
                playAgain.left - done.right <= Math.max(60, playAgain.width * 0.75) &&
                Math.abs(done.centerY - playAgain.centerY) <=
                    Math.max(24, playAgain.height * 0.85)
        ) || null;

        for (const banner of banners) {
            const verticalGap = playAgain.top - banner.bottom;
            if (
                verticalGap < Math.max(10, banner.height * 0.5) ||
                verticalGap > banner.height * 16
            ) {
                continue;
            }

            if (playAgain.width > banner.width * 0.85) continue;

            const cardCenterX = matchingDone
                ? (matchingDone.centerX + playAgain.centerX) / 2
                : playAgain.centerX - playAgain.width * 0.55;

            if (Math.abs(banner.centerX - cardCenterX) > banner.width * 0.45) {
                continue;
            }

            const score =
                banner.area +
                playAgain.area +
                (matchingDone ? matchingDone.area * 2 : 0);

            if (score > bestScore) {
                bestScore = score;
                best = {
                    banner,
                    done: matchingDone,
                    playAgain,
                    searchRect: rect
                };
            }
        }
    }

    return best;
}

async function detectCompletionScreen(screenBuffer, calibration) {
    if (!calibration?.banner || !calibration?.playAgain) {
        return { visible: false, reason: "Missing completion calibration." };
    }

    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const padX = 80;
    const padY = 140;

    let failReason = null;
    let usedBoxFallback = false;

    // 1. Play Again button (fragment-merged, then box-coverage fallback)
    const playSearch = padRect(calibration.playAgain, padX, padY, imgW, imgH);
    const playRaw = await extractRawRegion(screenBuffer, playSearch);
    const rawPlayFrags = findComponents(
        playRaw.data,
        playRaw.info.width,
        playRaw.info.height,
        playRaw.info.channels,
        playRaw.rect.left,
        playRaw.rect.top,
        isPlayAgainOrange,
        c => c.area >= 35 && c.height >= 8
    );
    const playCandidates = mergeHorizontalFragments(rawPlayFrags, {
        maxGapX: Math.max(40, Math.round(calibration.playAgain.width * 0.4)),
        maxCenterYDiff: Math.max(16, Math.round(calibration.playAgain.height * 0.6))
    }).filter(
        c =>
            c.width >= calibration.playAgain.width * 0.42 &&
            c.height >= calibration.playAgain.height * 0.35 &&
            c.aspect >= 1.2 &&
            c.aspect <= 7.0 &&
            c.fillRatio >= 0.22
    );

    let playAgain = playCandidates[0] || null;
    if (!playAgain) {
        const playBox = await measureBoxMatch(
            screenBuffer,
            calibration.playAgain,
            isPlayAgainOrange
        );
        if (playBox.coverage >= 0.22 && playBox.coveredBands >= 2) {
            playAgain = makeBoxComponent(calibration.playAgain);
            usedBoxFallback = true;
        } else {
            failReason =
                "Play Again button not detected " +
                `(boxOrange=${(playBox.coverage * 100).toFixed(1)}%, ` +
                `bands=${playBox.coveredBands}/${playBox.bands}, ` +
                `medRGB=${playBox.medRGB}).`;
        }
    }

    // 2. Congratulations! banner (filter strictly above Play Again BEFORE merging)
    let banner = null;
    if (!failReason) {
        const bannerSearch = padRect(calibration.banner, padX, padY, imgW, imgH);
        const bannerRaw = await extractRawRegion(screenBuffer, bannerSearch);
        const minBannerFill = Math.max(
            0.18,
            (calibration.baselines?.bannerFillRatio || 0.7) * 0.3
        );
        const bannerMergeOpts = {
            maxGapX: Math.min(85, Math.max(45, Math.round(calibration.banner.width * 0.25))),
            maxCenterYDiff: Math.max(18, Math.round(calibration.banner.height * 0.6))
        };

        const allRawBannerFrags = findComponents(
            bannerRaw.data,
            bannerRaw.info.width,
            bannerRaw.info.height,
            bannerRaw.info.channels,
            bannerRaw.rect.left,
            bannerRaw.rect.top,
            isBannerBlue,
            c => c.area >= 40 && c.height >= 8
        );
        const abovePlayBannerFrags = allRawBannerFrags.filter(
            c => c.centerY < playAgain.top - 8
        );
        const mergedBanners = mergeHorizontalFragments(abovePlayBannerFrags, bannerMergeOpts);
        const bannerCandidates = mergedBanners.filter(
            c =>
                c.width >= calibration.banner.width * 0.42 &&
                c.height >= calibration.banner.height * 0.35 &&
                c.aspect >= 2.2 &&
                c.fillRatio >= minBannerFill
        );

        banner = bannerCandidates[0] || null;
        if (!banner) {
            const bannerBox = await measureBoxMatch(
                screenBuffer,
                calibration.banner,
                isBannerBlue
            );
            if (bannerBox.coverage >= 0.18 && bannerBox.coveredBands >= 2) {
                banner = makeBoxComponent(calibration.banner);
                usedBoxFallback = true;
            } else {
                const allMergedBanners = mergeHorizontalFragments(
                    allRawBannerFrags,
                    bannerMergeOpts
                );
                const bestRejected = mergedBanners[0] || allMergedBanners[0] || null;
                const rejectedNote = bestRejected
                    ? `best=${bestRejected.width}x${bestRejected.height} ` +
                      `aspect=${bestRejected.aspect.toFixed(1)} ` +
                      `fill=${bestRejected.fillRatio.toFixed(2)} ` +
                      `cy=${bestRejected.centerY} vs playTop=${playAgain.top}`
                    : "best=none";

                failReason =
                    "Completion banner not detected " +
                    `(boxBlue=${(bannerBox.coverage * 100).toFixed(1)}%, ` +
                    `bands=${bannerBox.coveredBands}/${bannerBox.bands}, ` +
                    `medRGB=${bannerBox.medRGB}, ` +
                    `frags=${allRawBannerFrags.length}, ${rejectedNote}).`;
            }
        }
    }

    // 3. Done button directly left of Play Again
    let done = null;
    if (!failReason && calibration.done) {
        const doneSearch = padRect(calibration.done, padX, padY, imgW, imgH);
        const doneRaw = await extractRawRegion(screenBuffer, doneSearch);
        const maxDoneYDiff = Math.max(28, playAgain.height * 0.85);
        const rawDoneFrags = findComponents(
            doneRaw.data,
            doneRaw.info.width,
            doneRaw.info.height,
            doneRaw.info.channels,
            doneRaw.rect.left,
            doneRaw.rect.top,
            isDoneBlue,
            c =>
                c.area >= 35 &&
                c.height >= 8 &&
                c.centerX < playAgain.centerX &&
                Math.abs(c.centerY - playAgain.centerY) <= maxDoneYDiff
        );
        const doneCandidates = mergeHorizontalFragments(rawDoneFrags, {
            maxGapX: Math.max(40, Math.round(calibration.done.width * 0.4)),
            maxCenterYDiff: Math.max(16, Math.round(calibration.done.height * 0.6))
        }).filter(
            c =>
                c.width >= calibration.done.width * 0.42 &&
                c.height >= calibration.done.height * 0.35 &&
                c.aspect >= 1.2 &&
                c.aspect <= 7.0 &&
                c.fillRatio >= 0.2
        );

        done = doneCandidates[0] || null;
        if (!done) {
            const doneBox = await measureBoxMatch(
                screenBuffer,
                calibration.done,
                isDoneBlue
            );
            if (doneBox.coverage >= 0.22 && doneBox.coveredBands >= 2) {
                done = makeBoxComponent(calibration.done);
                usedBoxFallback = true;
            } else {
                failReason =
                    "Done button not detected " +
                    `(boxBlue=${(doneBox.coverage * 100).toFixed(1)}%, ` +
                    `bands=${doneBox.coveredBands}/${doneBox.bands}, ` +
                    `medRGB=${doneBox.medRGB}).`;
            }
        }
    }

    if (!failReason) {
        return {
            visible: true,
            banner,
            done,
            playAgain,
            usedFallback: false,
            usedBoxFallback
        };
    }

    // 4. Structural fallback across the calibrated game window
    const fallbackRegion = calibration.windowRect
        ? padRect(calibration.windowRect, 40, 80, imgW, imgH)
        : { left: 0, top: 0, width: imgW, height: imgH };
    const fallback = await findCompletionElementsInScreen(
        screenBuffer,
        fallbackRegion,
        calibration
    );
    const needsDone = Boolean(calibration.done);

    if (fallback && (!needsDone || fallback.done)) {
        return {
            visible: true,
            banner: fallback.banner,
            done: fallback.done,
            playAgain: fallback.playAgain,
            usedFallback: true,
            usedBoxFallback: false
        };
    }

    return {
        visible: false,
        reason: `${failReason} (window fallback also found no match)`
    };
}

// ---------- ACTIVE BOARD DETECTION & FINGERPRINT ----------

async function isBoardVisible(screenBuffer, boardRect = null) {
    const activeRect = isValidRect(boardRect) ? boardRect : resolveBoardRect();
    const { data, info } = await extractRawRegion(screenBuffer, activeRect, {
        greyscale: true
    });
    return measureBoardLinesFromGrey(data, info.width, info.height, info.channels);
}

async function computeBoardFingerprint(screenBuffer, boardRect = BOARD) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const rect = clampRect(boardRect, imgW, imgH);

    const { data } = await sharp(screenBuffer)
        .extract(rect)
        .resize(27, 27, { fit: "fill" })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    return data;
}

function boardDifference(fpA, fpB) {
    if (!fpA || !fpB || fpA.length !== fpB.length) return Infinity;
    let sum = 0;
    for (let i = 0; i < fpA.length; i++) {
        sum += Math.abs(fpA[i] - fpB[i]);
    }
    return sum / fpA.length;
}

async function classifyScreen(screenBuffer, calibration, boardRect = BOARD) {
    const completion = calibration?.banner && calibration?.playAgain
        ? await detectCompletionScreen(screenBuffer, calibration)
        : { visible: false };

    if (completion.visible) {
        return { state: "completion", completion, board: null };
    }

    const board = await isBoardVisible(screenBuffer, boardRect);
    if (board.visible) {
        return { state: "board", completion, board };
    }

    return { state: "unknown", completion, board };
}

// ---------- CALIBRATION VISUAL OVERLAY ----------

async function renderCalibrationOverlay(screenBuffer, cropRect, boxes, outputFile) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const rect = clampRect(cropRect, imgW, imgH);

    const rectElements = boxes
        .filter(b => b && b.rect)
        .map(({ rect: r, color }) => {
            const x = Math.round(r.left - rect.left);
            const y = Math.round(r.top - rect.top);
            const w = Math.round(r.width);
            const h = Math.round(r.height);
            return (
                `<rect x="${x}" y="${y}" width="${w}" height="${h}" ` +
                `fill="none" stroke="${color}" stroke-width="3" />`
            );
        })
        .join("");

    const svg = Buffer.from(
        `<svg width="${rect.width}" height="${rect.height}" ` +
        `xmlns="http://www.w3.org/2000/svg">${rectElements}</svg>`
    );

    fs.mkdirSync(path.dirname(outputFile), { recursive: true });

    await sharp(screenBuffer)
        .extract(rect)
        .composite([{ input: svg, top: 0, left: 0 }])
        .png()
        .toFile(outputFile);
}

// ---------- MISSING CELL DETECTION ----------

const EMPTY_CELL_INSET_FRACTION = CELL_DETECTION.emptyInsetFraction;
const EMPTY_CELL_RGB_DIFF_THRESHOLD = CELL_DETECTION.emptyRgbDiffThreshold; // |dR|+|dG|+|dB| from cell median
const EMPTY_CELL_MAX_INK_FRACTION = CELL_DETECTION.emptyMaxInkFraction; // < 1.8% ink pixels (~15 px) => empty

function medianFromHistogram(hist, total) {
    const target = Math.floor(total / 2);
    let acc = 0;

    for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc > target) return v;
    }

    return 0;
}

const MISTAKE_MIN_R = CELL_DETECTION.mistakeMinR;
const MISTAKE_MIN_R_MINUS_G = CELL_DETECTION.mistakeMinRMinusG;
const MISTAKE_MIN_R_MINUS_B = CELL_DETECTION.mistakeMinRMinusB;
const MISTAKE_MIN_PIXEL_FRACTION = CELL_DETECTION.mistakeMinPixelFraction;

function isMistakeTint(r, g, b) {
    return (
        r >= MISTAKE_MIN_R &&
        r - g >= MISTAKE_MIN_R_MINUS_G &&
        r - b >= MISTAKE_MIN_R_MINUS_B
    );
}

function normalizeCellIndex(candidate) {
    if (typeof candidate === "number") {
        return Number.isInteger(candidate) && candidate >= 0 && candidate < 81
            ? candidate
            : null;
    }

    if (candidate && typeof candidate === "object") {
        if (
            Number.isInteger(candidate.index) &&
            candidate.index >= 0 &&
            candidate.index < 81
        ) {
            return candidate.index;
        }
        if (
            Number.isInteger(candidate.row) &&
            Number.isInteger(candidate.col) &&
            candidate.row >= 0 &&
            candidate.row < 9 &&
            candidate.col >= 0 &&
            candidate.col < 9
        ) {
            return candidate.row * 9 + candidate.col;
        }
    }

    return null;
}

function measureCellMetrics({
    data,
    width,
    height,
    channels,
    cellW,
    cellH,
    row,
    col,
    insetFraction,
    rgbDiffThreshold,
    maxInkFraction,
    mistakeMinFraction,
    histR,
    histG,
    histB
}) {
    const xStart = Math.max(0, Math.floor(col * cellW + cellW * insetFraction));
    const xEnd = Math.min(width, Math.ceil((col + 1) * cellW - cellW * insetFraction));
    const yStart = Math.max(0, Math.floor(row * cellH + cellH * insetFraction));
    const yEnd = Math.min(height, Math.ceil((row + 1) * cellH - cellH * insetFraction));

    if (xEnd <= xStart || yEnd <= yStart) return null;

    histR.fill(0);
    histG.fill(0);
    histB.fill(0);

    let total = 0;
    let mistakePixels = 0;

    for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
            const o = (y * width + x) * channels;
            const r = data[o];
            const g = data[o + 1];
            const b = data[o + 2];

            histR[r]++;
            histG[g]++;
            histB[b]++;
            total++;

            if (isMistakeTint(r, g, b)) {
                mistakePixels++;
            }
        }
    }

    if (total === 0) return null;

    const medR = medianFromHistogram(histR, total);
    const medG = medianFromHistogram(histG, total);
    const medB = medianFromHistogram(histB, total);

    let ink = 0;
    for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
            const o = (y * width + x) * channels;
            const diff =
                Math.abs(data[o] - medR) +
                Math.abs(data[o + 1] - medG) +
                Math.abs(data[o + 2] - medB);

            if (diff >= rgbDiffThreshold) {
                ink++;
            }
        }
    }

    const inkFraction = ink / total;
    const mistakeFraction = mistakePixels / total;
    const isMistake =
        isMistakeTint(medR, medG, medB) &&
        mistakeFraction >= mistakeMinFraction;
    const isEmpty = !isMistake && inkFraction < maxInkFraction;

    return {
        inkFraction,
        mistakeFraction,
        medRGB: `${medR},${medG},${medB}`,
        isMistake,
        isEmpty
    };
}

async function inspectCells(screenBuffer, boardRect, candidateIndices, options = {}) {
    const {
        insetFraction = EMPTY_CELL_INSET_FRACTION,
        rgbDiffThreshold = EMPTY_CELL_RGB_DIFF_THRESHOLD,
        maxInkFraction = EMPTY_CELL_MAX_INK_FRACTION,
        mistakeMinFraction = MISTAKE_MIN_PIXEL_FRACTION
    } = options;

    const { data, info } = await extractRawRegion(screenBuffer, boardRect);
    const { width, height, channels } = info;
    const cellW = width / 9;
    const cellH = height / 9;

    const cells = [];
    const empty = [];
    const filled = [];
    const mistakes = [];
    const seen = new Set();
    let checkedCount = 0;
    let invalidCount = 0;

    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);

    for (const candidate of candidateIndices || []) {
        const index = normalizeCellIndex(candidate);
        if (index === null) {
            invalidCount++;
            continue;
        }
        if (seen.has(index)) continue;
        seen.add(index);

        const row = Math.floor(index / 9);
        const col = index % 9;
        const metrics = measureCellMetrics({
            data,
            width,
            height,
            channels,
            cellW,
            cellH,
            row,
            col,
            insetFraction,
            rgbDiffThreshold,
            maxInkFraction,
            mistakeMinFraction,
            histR,
            histG,
            histB
        });

        if (!metrics) {
            invalidCount++;
            continue;
        }

        checkedCount++;
        const entry = { index, row, col, ...metrics };
        cells.push(entry);

        if (entry.isMistake) {
            mistakes.push(entry);
        } else if (entry.isEmpty) {
            empty.push(entry);
        } else {
            filled.push(entry);
        }
    }

    filled.sort((a, b) => a.inkFraction - b.inkFraction);

    return {
        cells,
        empty,
        mistakes,
        lowestFilled: filled.slice(0, 3),
        checkedCount,
        invalidCount
    };
}

async function findEmptyCells(screenBuffer, boardRect, candidateIndices, options = {}) {
    const result = await inspectCells(screenBuffer, boardRect, candidateIndices, options);
    return {
        empty: result.empty,
        lowestFilled: result.lowestFilled,
        checkedCount: result.checkedCount,
        invalidCount: result.invalidCount
    };
}

module.exports = {
    DEFAULT_WINDOW_TITLE,
    DEFAULT_TIMING,
    SAME_BOARD_MAX_DIFF,
    loadCalibration,
    saveCalibration,
    captureScreenBuffer,
    saveDebugScreenshot,
    getImageSize,
    clampRect,
    extractRawRegion,
    isGameWindowOpen,
    assertGameWindowOpen,
    findCompletionElementsInScreen,
    detectCompletionScreen,
    isBoardVisible,
    computeBoardFingerprint,
    boardDifference,
    classifyScreen,
    renderCalibrationOverlay,
    findEmptyCells,
    inspectCells,
    isValidRect,
    resolveBoardRect,
    hasBoardRectChanged,
    snapBoardRectToOuterBorder,
    validateDetectedBoardVisuals,
    detectBoardRectInScreen,
    shiftCalibrationForBoard,
    ensureActiveBoardRect
};